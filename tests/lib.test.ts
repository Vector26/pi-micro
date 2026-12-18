import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activePath, AgendaError, applyOp, MAX_PLAN_ITEMS, emptyState, openItems, renderAgenda, restoreState, setGoal } from "../extensions/lib/agenda.ts";
import { agedCount, ageToolResults, appendToTail, applyCut, baseTokens, boundaryAt, buildSummary, contextTokens, cutForBudget, cutValid, makeCut, measureRoom } from "../extensions/lib/compact.ts";
import { loadConfig } from "../extensions/lib/config.ts";
import { checkLine, checkTimeout, MAX_CHECK_MS, summarize } from "../extensions/lib/check.ts";
import { asksForChange, assertionFailure, filterTools, hasTestFiles, isTestPath, nativeToolCall, phaseLine, phaseOf, planSteps, textToolCall, writeTargets } from "../extensions/lib/flow.ts";
import { repairArgs } from "../extensions/lib/args.ts";
import { withoutHeredocBodies } from "../extensions/lib/danger.ts";
import { syntaxError } from "../extensions/lib/syntax.ts";
import { writesFiles } from "../extensions/lib/brief.ts";
import { hostExec } from "./helpers.ts";
import { GateTracker } from "../extensions/lib/gates.ts";

function planned() {
	let s = setGoal(emptyState(), "Add a --json flag to the report CLI");
	s = applyOp(s, { op: "plan", items: ["parse flag", "emit json", "docs"] }).state;
	s = applyOp(s, { op: "plan", parent: "2", items: ["write failing test", "implement", "run tests"] }).state;
	return s;
}

test("agenda: plan auto-starts the first item and done advances", () => {
	let s = planned();
	assert.equal(activePath(s).task?.id, "1");
	const r = applyOp(s, { op: "done", id: "1", note: "flag parsed" });
	s = r.state;
	assert.equal(r.milestoneDone, true);
	assert.equal(activePath(s).task?.id, "2.1");
	assert.equal(activePath(s).milestone?.status, "doing");
	assert.match(r.message, /NOW: 2\.1/);
});

test("agenda: finishing the last task closes the milestone", () => {
	let s = applyOp(planned(), { op: "done", id: "1" }).state;
	s = applyOp(s, { op: "done", id: "2.1" }).state;
	s = applyOp(s, { op: "block", id: "2.2", note: "api missing" }).state;
	const r = applyOp(s, { op: "done", id: "2.3", note: "tests green" });
	assert.equal(r.milestoneDone, true);
	assert.equal(r.state.agenda[1].status, "done");
	assert.equal(activePath(r.state).task?.id, "3");
	assert.deepEqual(
		openItems(r.state).map((i) => i.id),
		["3"],
	);
});

test("agenda: helpful errors for weak tool calls", () => {
	const s = planned();
	assert.throws(() => applyOp(s, { op: "done", id: "2" }), /still has open tasks: 2\.1, 2\.2, 2\.3/);
	assert.throws(() => applyOp(s, { op: "block", id: "3" }), /needs a note/);
	assert.throws(() => applyOp(s, { op: "done", id: "9" }), AgendaError);
	assert.throws(() => applyOp(s, { op: "plan" }), /needs items/);
	// ids as numbers or prose, items as a newline string
	assert.equal(applyOp(s, { op: "start", id: "task 3" }).state.agenda[2].status, "doing");
	const p = applyOp(emptyState(), { op: "plan", items: "- one\n- two" as unknown as string[] }).state;
	assert.deepEqual(
		p.agenda.map((i) => i.text),
		["one", "two"],
	);
});

test("agenda: compact view collapses finished milestones, expands the active one", () => {
	const s = applyOp(planned(), { op: "done", id: "1", note: "flag parsed" }).state;
	const view = renderAgenda(s, "compact");
	assert.match(view, /\[x\] 1 parse flag — flag parsed/);
	assert.match(view, /\[>\] 2\.1 write failing test {3}<- NOW/);
	let done2 = s;
	for (const id of ["2.1", "2.2", "2.3"]) done2 = applyOp(done2, { op: "done", id }).state;
	const v2 = renderAgenda(done2, "compact");
	assert.match(v2, /\[x\] 2 emit json — all tasks done/);
	assert.doesNotMatch(v2, /2\.1/, "finished milestone collapses to one line");
	assert.deepEqual(restoreState(JSON.parse(JSON.stringify(s))), s);
	assert.equal(restoreState(undefined).goal, "");
});

test("compact: aging moves in steps of keep and clips only long old results", () => {
	assert.deepEqual(
		[5, 6, 11, 12, 17, 18].map((n) => agedCount(n, 6)),
		[0, 0, 0, 6, 6, 12],
	);
	const long = "x".repeat(2000);
	const msgs = Array.from({ length: 12 }, (_, i) => ({ role: "toolResult", content: [{ type: "text", text: i === 0 ? long : "short" }] }));
	const { aged } = ageToolResults(msgs, 6);
	assert.equal(aged, 1);
	const first = (msgs[0].content[0] as { text: string }).text;
	assert.ok(first.length < 700 && first.includes("old tool result hidden"));
});

test("compact: tail append keeps role order", () => {
	const a = appendToTail([{ role: "toolResult", content: [{ type: "text", text: "ok" }] }], "PIN");
	assert.equal(a.length, 1);
	assert.match(JSON.stringify(a), /PIN/);
	const b = appendToTail([{ role: "user", content: "hi" }], "PIN");
	assert.equal(b[0].content, "hi\n\nPIN");
	const c = appendToTail([{ role: "assistant", content: [] }], "PIN");
	assert.equal(c[1].role, "custom");
});

test("compact: virtual cut at a milestone boundary and by budget", () => {
	const msgs = [
		{ role: "user", content: "goal", timestamp: 1 },
		{ role: "assistant", content: [], timestamp: 2 },
		{ role: "toolResult", toolCallId: "a", content: [], timestamp: 3 },
		{ role: "toolResult", toolCallId: "b", content: [], timestamp: 3 },
		{ role: "assistant", content: [], timestamp: 4 },
		{ role: "toolResult", toolCallId: "c", content: [], timestamp: 5 },
		{ role: "user", content: "more", timestamp: 6 },
	];
	assert.equal(boundaryAt(msgs, "c"), 4, "cut at the assistant message that closed the milestone");
	assert.equal(boundaryAt(msgs, "zz"), -1);
	assert.equal(cutForBudget(msgs, () => 10, 25), 4, "never cuts at a tool result");
	const cut = applyCut(msgs, makeCut(msgs, 4, "CHECKPOINT"));
	assert.equal(cut.length, 4);
	assert.equal(cut[0].role, "custom");
	assert.equal(cut[1].timestamp, 4);
	const merged = applyCut(msgs, makeCut(msgs, 6, "CHECKPOINT"));
	assert.equal(merged.length, 1, "checkpoint merges into a leading user message");
	assert.match(JSON.stringify(merged[0].content), /CHECKPOINT[\s\S]*more/);
	const replaced = [msgs[0], { role: "assistant", content: [], timestamp: 99 }, ...msgs.slice(2)];
	assert.equal(cutValid(replaced, makeCut(msgs, 1, "C")), false, "a replaced message voids the cut");
	assert.equal(applyCut(replaced, makeCut(msgs, 1, "C")), replaced);
});

test("compact: summary is agenda-structured with verbatim goal", () => {
	const s = { ...applyOp(planned(), { op: "done", id: "1", note: "flag parsed" }).state, instructions: ["keep output stable"] };
	const out = buildSummary(s, { read: new Set(["a.py", "b.py"]), written: new Set(), edited: new Set(["b.py"]) }, "- run with -v");
	assert.match(out, /## GOAL \(verbatim\)\nAdd a --json flag to the report CLI/);
	assert.match(out, /- keep output stable/);
	assert.match(out, /\[x\] 1 parse flag — flag parsed/);
	assert.match(out, /modified: b\.py\nread: a\.py/);
	assert.match(out, /## WORKING NOTES[\s\S]*-v/);
	assert.match(out, /Continue task 2\.1/);
});

test("gates: an unseen edit comes back with the file's text; writes need no read", () => {
	const dir = mkdtempSync(join(tmpdir(), "pim-"));
	writeFileSync(join(dir, "a.py"), "x = 1\n");
	const g = new GateTracker(dir);
	const r = g.check("edit", { path: "a.py" }) ?? "";
	assert.match(r, /Your edit was not applied: you have not seen the current text of a\.py[\s\S]*\nx = 1\n/);
	assert.equal(g.check("edit", { path: join(dir, "a.py") }), null, "the block counted as the read");
	assert.equal(g.check("write", { path: "a.py", content: "y = 2\n" }), null, "a whole-file write matches nothing");
	assert.equal(g.check("write", { path: "new.py" }), null);
	assert.equal(g.check("edit", { path: "missing.py" }), null, "the edit tool reports a missing file itself");
});

test("gates: third identical call blocked until state changes", () => {
	const g = new GateTracker(mkdtempSync(join(tmpdir(), "pim-")));
	const call = { command: "pytest  -x" };
	for (let i = 0; i < 2; i++) {
		assert.equal(g.check("bash", call), null);
		g.recordCall("bash", call);
	}
	assert.match(g.check("bash", { command: "pytest -x" }) ?? "", /already ran 2 times/);
	g.onResult("write", { path: "new.py" }, false, "");
	assert.equal(g.check("bash", call), null, "an edit makes re-running legitimate");
});

test("gates: a bash command that is only comments is refused (seen live: sent 120 times while edit was not offered)", () => {
	const g = new GateTracker(mkdtempSync(join(tmpdir(), "pim-")));
	for (const c of ["# I'll use the edit tool.\n", "# a\n\n  # b", "", "   "]) assert.match(g.check("bash", { command: c }) ?? "", /only comments, so it ran nothing/, JSON.stringify(c));
	assert.equal(g.check("bash", { command: "# list files\nls" }), null);
	assert.equal(g.check("bash", { command: "echo '#'" }), null);
});

test("gates: a read whose earlier result aging clipped may run again; one still on screen may not (seen on iceberg-4284)", () => {
	const g = new GateTracker(mkdtempSync(join(tmpdir(), "pim-")));
	g.clipAfter = 4;
	const read = { path: "a.py" };
	for (let i = 0; i < 2; i++) {
		assert.equal(g.check("read", read), null);
		g.recordCall("read", read);
	}
	assert.match(g.check("read", read) ?? "", /already ran 2 times/, "the last read is still on screen");
	for (let i = 0; i < 4; i++) {
		assert.equal(g.check("bash", { command: `ls ${i}` }), null);
		g.recordCall("bash", { command: `ls ${i}` });
	}
	assert.equal(g.check("read", read), null, "clipped by now: reading again is not a repeat");
	g.recordCall("read", read);
	assert.match(g.check("read", read) ?? "", /already ran/, "and once read again it is on screen again");
	const plain = new GateTracker(mkdtempSync(join(tmpdir(), "pim-")));
	for (let i = 0; i < 2; i++) plain.recordCall("read", read);
	for (let i = 0; i < 6; i++) plain.recordCall("bash", { command: `ls ${i}` });
	assert.match(plain.check("read", read) ?? "", /already ran/, "aging off: nothing is clipped");
});

test("gates: error streak counts failing actions only", () => {
	const g = new GateTracker(mkdtempSync(join(tmpdir(), "pim-")));
	g.onResult("bash", { command: "make" }, false, "boom\n\nCommand exited with code 2");
	g.onResult("read", { path: "x" }, false, "ok");
	g.onResult("bash", { command: "make" }, true, "boom");
	assert.equal(g.errorStreak, 2);
	g.onResult("bash", { command: "ls" }, false, "ok");
	assert.equal(g.errorStreak, 0);
});

test("config: env parsing and layer switches", () => {
	const c = loadConfig({ PI_MICRO_OFF: "anchor, gates,bogus", PI_MICRO_COMPACT_NOTES: "0" });
	assert.deepEqual([...c.off], ["anchor", "gates"]);
	assert.equal(c.compactNotes, false);
	assert.equal(loadConfig({}).agingKeep, 4);
});

test("context size: server usage beats chars/4, failed requests are skipped", () => {
	const est = (m: { content?: unknown }) => String(m.content ?? "").length / 4;
	const msgs = [
		{ role: "user", content: "x".repeat(400) },
		{ role: "assistant", content: "ok", usage: { input: 900, output: 100, cacheRead: 8000, cacheWrite: 0 } },
		{ role: "toolResult", content: "y".repeat(800) },
		{ role: "assistant", content: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
		{ role: "toolResult", content: "z".repeat(400) },
	];
	assert.equal(contextTokens(msgs, est), 9000 + 200 + 0 + 100, "last real usage + estimate of what followed");
	assert.equal(contextTokens([{ role: "user", content: "x".repeat(40) }], est), 10, "no usage yet: estimate");
});

test("room: the fixed prompt is measured once and left out of cut decisions", () => {
	const est = (m: { content?: unknown }) => String(m.content ?? "").length / 4;
	const msgs = [
		{ role: "user", content: "x".repeat(400) }, // ~100 est tokens
		{ role: "assistant", content: "a", usage: { input: 4530, output: 70, cacheRead: 0, cacheWrite: 0 } },
		{ role: "toolResult", content: "y".repeat(4000) }, // 1000 est
		{ role: "assistant", content: "b", usage: { input: 1000, output: 100, cacheRead: 5000, cacheWrite: 0 } },
	];
	assert.equal(baseTokens(msgs, est), 4530 - 130, "first prompt minus 1.3 x the messages before it");
	assert.equal(baseTokens([{ role: "user", content: "hi" }], est), null);
	const room = measureRoom(msgs, est, 12000, 4400);
	assert.equal(Math.round(room.fill * 100), 51, "6100 of 12000");
	assert.equal(Math.round(room.work * 100), 22, "1700 of the 7600 a cut can change");
	assert.equal(room.area, 7600);
	assert.ok(room.scale > 1 && room.scale <= 4);
});

test("gates: changes mark the check stale, KISS plans", () => {
	const g = new GateTracker(mkdtempSync(join(tmpdir(), "pim-eng-")));
	g.onResult("bash", { command: "python3 -m pytest -q" }, false, "1 failed");
	// only real changes make the harness re-run the check
	assert.equal(g.dirty, false, "running tests changes nothing");
	g.onResult("write", { path: "a.py" }, false, "");
	assert.equal(g.dirty, true);
	g.dirty = false;
	g.onResult("bash", { command: "cat > b.py << 'EOF'\nx = 1\nEOF" }, false, "");
	assert.equal(g.dirty, true, "a shell write is a change too");
	g.dirty = false;
	g.onResult("write", { path: "c.py" }, true, "failed");
	assert.equal(g.dirty, false, "a failed write changed nothing");
	// KISS plans
	const s = emptyState();
	setGoal(s, "build it");
	const many = Array.from({ length: MAX_PLAN_ITEMS + 1 }, (_, i) => `step ${i}`);
	assert.throws(() => applyOp(s, { op: "plan", items: many }), /KISS: at most 6 steps/);
});

test("check: the harness result is summarised for the model; done defaults to the NOW item", () => {
	const r = summarize(1, `${"noise\n".repeat(40)}FAILED test_a.py::test_x\n1 failed, 2 passed`, 900);
	assert.equal(r.ok, false);
	assert.match(r.tail, /1 failed, 2 passed$/);
	assert.ok(r.tail.split("\n").length <= 15);
	assert.match(summarize(null, "", 0).tail, /no result after 120 s, so something waits forever[\s\S]*faulthandler_timeout/);
	assert.match(summarize(null, "", 0, 35_000).tail, /no result after 35 s/);
	assert.equal(checkLine("pytest -q", undefined), "CHECK `pytest -q`: not run yet");
	assert.equal(checkLine("pytest -q", summarize(0, "3 passed", 1)), "CHECK `pytest -q`: passing");
	assert.match(checkLine("pytest -q", r), /FAILING \(exit 1\) — 1 failed, 2 passed/);
	let s = applyOp(setGoal(emptyState(), "g"), { op: "plan", items: ["one", "two"] }).state;
	s = applyOp(s, { op: "done", note: "ok" }).state;
	assert.match(renderAgenda(s, "full"), /\[x\] 1 one[\s\S]*\[>\] 2 two/);
	assert.throws(() => applyOp(setGoal(emptyState(), "g"), { op: "done" }), /No item is NOW/);
});

test("brief: kept on resume, cleared by a new goal, carried in the checkpoint", () => {
	let s = setGoal(emptyState(), "Build a todo CLI");
	s = { ...s, brief: { summary: "A todo CLI.", criteria: ["add works", "ids never reused"], assumptions: [], check: "python3 -m pytest -q", by: "user" } };
	const back = restoreState(JSON.parse(JSON.stringify(s)));
	assert.deepEqual(back.brief?.criteria, ["add works", "ids never reused"]);
	assert.equal(back.brief?.check, "python3 -m pytest -q");
	assert.match(buildSummary(back, { read: new Set(), written: new Set(), edited: new Set() }, ""), /## BRIEF[\s\S]*C2\. ids never reused/);
	assert.equal(setGoal(back, "Something else entirely").brief, undefined);
	assert.equal(restoreState({ goal: "x", brief: { summary: 3 } }).brief, undefined);
});

test("gates: a failed edit gets the fresh text; a write that deletes most of a big file is stopped once", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pim-shrink-"));
	const big = Array.from({ length: 60 }, (_, i) => `line_${i} = ${i}`).join("\n");
	writeFileSync(join(cwd, "core.py"), big);
	const g = new GateTracker(cwd);
	g.onResult("read", { path: "core.py" }, false, big);
	g.onResult("edit", { path: "core.py" }, true, "Could not find the exact text in core.py");
	assert.match(g.check("edit", { path: "core.py" }) ?? "", /edit was not applied[\s\S]*line_0 = 0\nline_1 = 1/);
	const part = "class Parser:\n    pass\n";
	assert.match(g.check("write", { path: "core.py", content: part }) ?? "", /replaces core\.py \(60 lines\) with 3 lines and deletes 60/);
	assert.equal(g.check("write", { path: "core.py", content: part }), null, "the same write again is deliberate");
	assert.equal(g.check("write", { path: "core.py", content: `${big}\nextra = 1` }, {}), null, "a growing rewrite passes");
});

test("flow: the phase follows from measured facts only", () => {
	const f = { stepTests: false, hasTests: false, reviewed: false, redStreak: 0 };
	const red = { ok: false, code: 1, tail: "E   ModuleNotFoundError: No module named 'tool'\n1 error", ms: 1 };
	const green = { ok: true, code: 0, tail: "3 passed", ms: 1 };
	let s = emptyState();
	assert.equal(phaseOf(s, f), null, "no goal: plain chat");
	s = setGoal(s, "Create tool.py with tests");
	assert.equal(phaseOf(s, f), "understand");
	s = { ...s, brief: { summary: "x", criteria: ["a", "b"], assumptions: [], check: "python3 -m pytest -q", by: "headless" } };
	assert.equal(phaseOf(s, f), "plan");
	s = applyOp(s, { op: "plan", items: ["MVP", "flag"] }).state;
	assert.equal(phaseOf(s, { ...f, check: red }), "test", "red with no test file yet means 'no tests', not a failing test");
	assert.equal(phaseOf(s, { ...f, check: red, stepTests: true }), "build", "the step's own test fails");
	assert.equal(phaseOf(s, { ...f, check: red, hasTests: true }), "build", "an existing test fails (a bug fix)");
	assert.equal(phaseOf(s, { ...f, check: green, hasTests: true }), "test");
	assert.match(phaseLine("build", s, { ...f, check: red, redStreak: 3 }, false), /^STEP 1\/2 «MVP» · BUILD: .*CHECK FAILING — 1 error\. 3 changes and the check still fails: stop editing/);
	// Seen live on Redis: the model's own test expected the wrong LPUSH count, and it went back and forth for 20 minutes.
	assert.match(phaseLine("build", s, { ...f, check: red, redStreak: 3 }, false), /make it show: call the failing code directly in a few lines and print the full error\. A test can be wrong too: if what it expects contradicts the goal's words, fix the test\.$/);
	assert.match(phaseLine("build", s, { ...f, check: { ...red, code: 127 } }, false), /check command itself is not found/);
	assert.match(phaseLine("understand", s, f, true), /Call ask: one question with 2-4 short options/);
	assert.match(phaseLine("understand", s, f, false), /nobody can answer questions/);
	s = applyOp(applyOp(s, { op: "done" }).state, { op: "done" }).state;
	assert.equal(phaseOf(s, { ...f, check: green }), "review");
	assert.equal(phaseOf(s, { ...f, check: green, reviewed: true }), "done");
});

test("flow: tools per phase, test paths, shell write targets, test discovery", () => {
	const payload = { model: "m", tools: ["read", "bash", "edit", "write", "agenda", "brief"].map((name) => ({ type: "function", function: { name } })) };
	const names = (p: unknown) => (p as { tools: Array<{ function: { name: string } }> }).tools.map((t) => t.function.name);
	assert.deepEqual(names(filterTools(payload, "understand")), ["read", "bash", "brief"]);
	assert.deepEqual(names(filterTools(payload, "plan")), ["read", "bash", "agenda", "brief"]);
	assert.equal(filterTools(payload, "build"), undefined, "build sees every tool");
	assert.equal(filterTools(payload, null), undefined);
	for (const p of ["tests/test_cli.py", "test_todo.py", "pkg/cart_test.go", "src/a.test.ts", "spec/x.rb", "conftest.py"]) assert.ok(isTestPath(p), p);
	for (const p of ["todo.py", "calc/parser.py", "testing.py", "latest.py"]) assert.ok(!isTestPath(p), p);
	assert.ok(isTestPath("check.py", "python3 check.py"), "the brief's check names its own test file");
	assert.deepEqual(writeTargets("cat > tool.py << 'EOF'\nprint(1) > x\nEOF"), ["tool.py"]);
	assert.deepEqual(writeTargets("python3 tool.py > out.txt 2>&1 && tee -a log.txt < x"), ["out.txt", "log.txt"]);
	assert.deepEqual(writeTargets("sed -i 's/a/b/' calc.py; cp a.py b.py; touch tests/__init__.py"), ["calc.py", "b.py", "tests/__init__.py"]);
	assert.deepEqual(writeTargets("python3 -m pytest -q 2>/dev/null"), []);
	const dir = mkdtempSync(join(tmpdir(), "pim-flow-"));
	assert.equal(hasTestFiles(dir), false);
	writeFileSync(join(dir, "tool.py"), "");
	assert.equal(hasTestFiles(dir), false);
	mkdirSync(join(dir, "tests"));
	writeFileSync(join(dir, "tests", "test_tool.py"), "");
	assert.equal(hasTestFiles(dir), true);
});

test("flow: a tool call written as text is recognised; prose is not", () => {
	assert.equal(textToolCall('I will call brief.\n```python\nbrief(\n    summary="Fix roman.py",\n    check="python3 -m pytest"\n)\n```'), "brief");
	assert.equal(textToolCall('{"name": "agenda", "arguments": {"op": "plan"}}'), "agenda");
	assert.equal(textToolCall("<tool_call>write"), "write");
	// Seen live (iceberg-4382): the fix as an edit's JSON in a ```json block, then the run ended unfixed.
	assert.equal(textToolCall('```json\n{\n  "edits": [\n    {\n      "oldText": "x = 1",\n      "newText": "x = 2"'), "edit");
	assert.equal(textToolCall("I will read (carefully) the file and then edit it."), null);
	assert.equal(textToolCall("Run `python3 -m pytest -q` to check."), null);
	// Gemma 4's own markup, seen live inside the reasoning of a reply that then stopped.
	const live = 'Actually, I\'ll use `grep`.<|tool_call>call:bash{command:<|"|>grep -n "_cmd_hexexists" miniredis/server.py<|"|>}<tool_call|>';
	assert.deepEqual(nativeToolCall(live), { name: "bash", call: 'bash {command:"grep -n "_cmd_hexexists" miniredis/server.py"}' });
	assert.deepEqual(nativeToolCall("<|tool_call>call:read{path:<|\"|>a.py<|\"|>}"), { name: "read", call: 'read {path:"a.py"}' }, "cut off before its end marker");
	assert.equal(nativeToolCall("I will call bash with grep next."), null);
});

test("check timeout: 5x the slowest finished run, between 30 s and 120 s; no history = 120 s", () => {
	assert.equal(checkTimeout(0), MAX_CHECK_MS);
	assert.equal(checkTimeout(900), 30_000, "a 1 s suite gets 30 s, not 4.5 s");
	assert.equal(checkTimeout(6_900), 34_500, "seen live: suites of 5-7 s, hangs of 120 s");
	assert.equal(checkTimeout(60_000), MAX_CHECK_MS);
});

test("args: glued tool arguments are split before validation (seen live: 329 reads read from line 1)", () => {
	assert.deepEqual(repairArgs({ "limit=100,offset": 1570, path: "a.py" }).args, { path: "a.py", limit: 100, offset: 1570 });
	assert.deepEqual(repairArgs({ "limit=100,path": "pkg/x.py" }).args, { limit: 100, path: "pkg/x.py" });
	assert.deepEqual(repairArgs({ "offset: 20, limit": 30, path: "a.py" }).args, { path: "a.py", offset: 20, limit: 30 });
	assert.deepEqual(repairArgs({ "limit=100,offset": 5, path: "a.py", offset: 9 }).args, { path: "a.py", offset: 9, limit: 100 }, "an explicit key wins");
	const fine = { path: "a.py", offset: 3 };
	assert.equal(repairArgs(fine).args, fine, "nothing glued: the same object");
	assert.deepEqual(repairArgs({ command: "ls", "a b": 1 }).repaired, [], "a key with a space only is not a glued pair");
});

test("gates: a heredoc whose redirect follows the marker writes the file (seen live: iceberg-4096 wrote tests while nothing could change)", () => {
	for (const c of ["cat <<EOF >> tests/t.py\ndef f():\n    pass\nEOF", "cat <<'EOF' > a.py\nx = 1\nEOF\necho done", "cat >> t.py <<EOF\nx\nEOF"]) assert.ok(writesFiles(c), c);
	assert.deepEqual(writeTargets("cat <<EOF >> tests/t.py\nprint('> not a redirect')\nEOF"), ["tests/t.py"]);
	assert.equal(writesFiles("python3 - <<EOF\nprint(1 > 0)\nEOF"), false, "a > inside the body is data");
	assert.equal(writesFiles("grep -c x <<< 'a > b'"), false, "a here-string is not a heredoc");
	assert.deepEqual(withoutHeredocBodies("cat <<A >> f\nbody\nA\nls"), "cat <<A >> f\nls");
});

test("flow: a change request is told apart from a question; a call written as a tag is a text call (seen live: iceberg-4748 ended in 77 s)", () => {
	assert.ok(asksForChange("You are working in a checkout of https://github.com/apache/iceberg-python (Apache). Fix the following issue, and add or update tests for it."));
	assert.ok(asksForChange("Create tool.py that prints the number one"));
	assert.ok(asksForChange("The tests in test_roman.py fail. Fix roman.py"));
	assert.ok(asksForChange("can you add a --verbose flag"));
	assert.equal(asksForChange("Where does the truncate upper bound get computed?"), false);
	assert.equal(asksForChange("How do I fix this error?"), false);
	assert.equal(asksForChange("I want a small program to keep my shopping list"), false, "not imperative: left to what the model attempts");
	assert.equal(textToolCall("I'll start with the `brief`.\n\n<brief>\n**Summary**: Implement ancestor checks\n</brief>"), "brief");
});

test("flow: write targets are read quote-aware (seen live: iceberg-4748, a multi-line sed changed code past the test-first gate)", () => {
	assert.deepEqual(writeTargets("sed -i '/self._transaction = transaction/a \\\n    def f(self):\\n        pass' pkg/schema.py"), ["pkg/schema.py"]);
	assert.deepEqual(writeTargets("sed -i '1ifrom __future__ import annotations\\n' pkg/schema.py"), ["pkg/schema.py"]);
	assert.deepEqual(writeTargets('echo "a > b; c" && python3 x.py < in.txt 2>&1'), [], "quoted > and ; are text, < is input");
	assert.deepEqual(writeTargets("python3 x.py >out.txt 2>err.log"), ["out.txt"]);
});

test("gates: a redirect glued to a word, and << inside quotes, arithmetic or a comment, are read as the shell reads them (code review)", () => {
	assert.deepEqual(writeTargets("cat gen.py>src/mod.py"), ["src/mod.py"]);
	assert.deepEqual(writeTargets("python3 gen.py>>out.py 2>err.log"), ["out.py"]);
	assert.deepEqual(writeTargets("echo ok >| a.py; make &> build.log"), ["a.py", "build.log"]);
	assert.deepEqual(writeTargets("x1>o.py"), ["o.py"], "only a word of digits is a descriptor");
	assert.deepEqual(writeTargets("diff <(sort a) <(sort b) >d.txt"), ["d.txt"]);
	assert.deepEqual(writeTargets("(( n > 3 )) && echo big; [[ a > b ]] && echo after; echo $((1 > 2))"), []);
	assert.deepEqual(writeTargets("pytest -q 2>&1 >/dev/null; python3 x.py >&2"), []);
	for (const c of ['echo "a << b"\ncat x>y.py', "echo $((1 << 3))\ncat x>y.py", "# x << y\ncat x>y.py", 'python3 -c "\nprint(1 << 3)\n"\ncat x>y.py']) {
		assert.ok(writesFiles(c), c);
		assert.deepEqual(writeTargets(c), ["y.py"], c);
	}
	assert.equal(withoutHeredocBodies("cat <<-END\n\tbody\n\tEND\nls"), "cat <<-END\nls");
	assert.equal(withoutHeredocBodies("cat <<\\EOF\nbody\nEOF\nls"), "cat <<\\EOF\nls");
	assert.equal(withoutHeredocBodies("grep -c x <<< 'a'\nls"), "grep -c x <<< 'a'\nls");
});

test("syntax gate: the project's own Python decides what parses; one that cannot start is passed over (code review)", async () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-syn-"));
	const file = join(ws, "m.py");
	writeFileSync(file, "def f(:\n");
	const exec = hostExec();
	assert.match((await syntaxError(exec, ws, file)) ?? "", /m\.py:1:\d+: /, "no project Python: the system's");
	mkdirSync(join(ws, ".venv/bin"), { recursive: true });
	const py = join(ws, ".venv/bin/python");
	writeFileSync(py, `#!/bin/sh\necho "$5:1:7: parsed by the project's own Python"\nexit 1\n`);
	chmodSync(py, 0o755);
	assert.match((await syntaxError(exec, ws, file)) ?? "", /parsed by the project's own Python/);
	writeFileSync(py, "#!/bin/sh\necho 'Fatal Python error: init_fs_encoding'\nexit 1\n");
	assert.match((await syntaxError(exec, ws, file)) ?? "", /m\.py:1:\d+: /, "a project Python that cannot start: the system's");
	rmSync(py);
	writeFileSync(file, "x = 1\n");
	assert.equal(await syntaxError(exec, ws, file), null);
});

test("planSteps: activities are part of every step, not steps; a plan of activities becomes the goal (seen live: iceberg-4701 dev)", () => {
	const live = [
		"Create a reproduction script `reproduce_issue.py` that fails.",
		"Locate the rebinding logic in `pyiceberg/expressions/visitors.py`.",
		"Implement the fix to handle integer-to-long promotion during rebinding.",
		"Verify the fix with the reproduction script.",
	];
	assert.deepEqual(planSteps(live, "x"), { steps: [live[2]], dropped: [live[0], live[1], live[3]] });
	for (const step of [
		"Reproduce the bug",
		"1. First, investigate how dates are parsed",
		"Find where the total is computed",
		"Identify the root cause of the crash",
		"Run the tests to make sure nothing broke",
		"Then confirm the change works",
		"Write a minimal repro for the crash",
	]) {
		assert.equal(planSteps([step, "Add --json output"], "").dropped[0], step, step);
	}
	for (const step of [
		"Validate email input before saving",
		"Check permissions before deleting a file",
		"Find the user by email",
		"Read the config file at startup",
		"Add tests for parse()",
		"Test that parse() rejects empty input",
		"Implement the CLI with add and list",
	]) {
		assert.deepEqual(planSteps([step], "").dropped, [], step);
	}
	assert.deepEqual(planSteps(["Reproduce the issue", "Verify the fix"], "Fix NULL rows in filtered scans"), {
		steps: ["Fix NULL rows in filtered scans"],
		dropped: ["Reproduce the issue", "Verify the fix"],
	});
});

test("agenda: a second plan replaces the steps not started yet; begun and finished ones stay, no duplicates (seen live: iceberg-4701 dev)", () => {
	let s = applyOp(setGoal(emptyState(), "fix it"), { op: "plan", items: ["Repro", "Locate", "Fix", "Verify"] }).state;
	assert.equal(activePath(s).task?.text, "Repro");
	s = applyOp(s, { op: "plan", items: ["Repro", "Locate", "Fix it", "Verify"] }).state;
	assert.deepEqual(
		s.agenda.map((i) => [i.id, i.text, i.status]),
		[
			["1", "Repro", "doing"],
			["2", "Locate", "todo"],
			["3", "Fix it", "todo"],
			["4", "Verify", "todo"],
		],
	);
	s = applyOp(s, { op: "done" }).state;
	s = applyOp(s, { op: "add", text: "Docs" }).state;
	assert.equal(s.agenda.length, 5, "add still appends");
	s = applyOp(s, { op: "plan", items: ["Fix it."] }).state;
	assert.deepEqual(
		s.agenda.map((i) => [i.id, i.text, i.status]),
		[
			["1", "Repro", "done"],
			["2", "Locate", "doing"],
			["3", "Fix it.", "todo"],
		],
	);	let r = applyOp(setGoal(emptyState(), "g"), { op: "plan", items: ["a", "b", "c"] }).state;
	r = applyOp(r, { op: "start", id: "3" }).state;
	r = applyOp(r, { op: "plan", items: ["d"] }).state;
	assert.deepEqual(
		r.agenda.map((i) => [i.id, i.text, i.status]),
		[
			["1", "c", "doing"],
			["2", "d", "todo"],
		],
		"steps not started are replaced, the rest renumbered",
	);
});

test("assertionFailure: the test ran and the code did something else, in each runner's words; a broken test or build is not one", () => {
	for (const tail of [
		"FAILURE: Expected [1, 3], but got [4, 3, 2, 1]",
		"E       assert -1 == 5\nFAILED tests/test_calc.py::test_add - assert -1 == 5",
		"AssertionError: totals differ",
		"    calc_test.go:9: got -1, want 5\n--- FAIL: TestAdd (0.00s)\nFAIL\tex/calc\t0.002s",
		"org.opentest4j.AssertionFailedError: expected: <5> but was: <-1>",
		"Expected: 5\n    Received: -1",
		"thread 'tests::add' panicked at src/lib.rs:9:5:\nassertion `left == right` failed",
		"Failure/Error: expect(add(2, 3)).to eq(5)",
	]) {
		assert.equal(assertionFailure(tail), true, tail);
	}
	for (const tail of [
		"ImportError: cannot import name 'SqliteCatalog' from 'pyiceberg.catalog.sql'",
		"ERROR collecting tests/test_calc.py\nE   ModuleNotFoundError: No module named 'calc'",
		"# ex/calc\n./calc.go:3:2: undefined: x\nFAIL\tex/calc [build failed]",
		"TypeError: add() missing 1 required positional argument: 'b'",
		"TypeError: expected str, got int",
		"no tests ran in 0.01s",
	]) {
		assert.equal(assertionFailure(tail), false, tail);
	}
});
