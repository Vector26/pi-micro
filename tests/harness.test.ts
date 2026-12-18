/**
 * End-to-end: a real pi AgentSession, pi's faux model playing a small model, pi-micro loaded.
 * Each faux step sees the exact context the model would see, so the tests assert on what
 * the harness injects, blocks and compacts. No GPU, no network; the check runs as a stub.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Context, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@mariozechner/pi-ai";
import { serverCapsThinking, withThinkingCap } from "../extensions/pi-micro.ts";
import { type CheckRunner, summarize } from "../extensions/lib/check.ts";
import { allSeen, call, fakeUI, harness, say, seen, until } from "./helpers.ts";

const BRIEF = { summary: "Add what the user asked for, as described in the request.", criteria: ["it works as asked", "a check passes"], check: "python3 -m pytest -q" };

/** Records what the model saw at each step. */
function recorder() {
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	return { views, step };
}

test("a step an earlier step already made work closes by naming the test that covers it (seen live: 30 minutes on a forced extra test)", async (t) => {
	const check: CheckRunner = async (_c, dir) => {
		const has = (f: string) => existsSync(join(dir, f));
		if (!has("tests/test_tool.py")) return summarize(5, "no tests ran in 0.01s", 1);
		if (!has("tool.py")) return summarize(1, "FAILED tests/test_tool.py::test_prints_twice\n1 failed", 1);
		return summarize(0, "1 passed", 1);
	};
	const { session, faux, events } = await harness(t, { check, env: { PI_MICRO_OFF: "mutants" } });
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["tool.py prints 1", "tool.py prints it twice"] })),
		step(() => call("write", { path: "tests/test_tool.py", content: "def test_prints_twice():\n    assert True\n" })),
		step(() => call("write", { path: "tool.py", content: "print(1)\nprint(1)\n" })),
		step(() => call("agenda", { op: "done", note: "covered by test_made_up" })),
		step(() => call("agenda", { op: "done", note: "covered by test_prints_twice" })),
		step(() => say("C1: tool.py prints 1 twice; test_prints_twice passes.")),
	]);
	await session.prompt("Create tool.py that prints 1 twice, with tests");
	await session.agent.waitForIdle();

	assert.match(views[4], /Step 1 «tool\.py prints 1» is done \(closed by the harness\)[\s\S]*NEXT: STEP 2\/2 «tool\.py prints it twice» · TEST/);
	assert.match(views[5], /Not closed: TEST comes first[\s\S]*name the test that covers it[\s\S]*no test file changed in this work defines the test your note names/);
	assert.match(views[6], /REVIEW/, "named, existing, passing: the step closes");
	assert.deepEqual(events().filter((e) => e.event === "step_covered").map((e) => e.tests), [["test_prints_twice"]]);
});

test("a step an earlier step made work also closes by naming the test file this work changed (seen live: refused 3 times, run ended)", async (t) => {
	const check: CheckRunner = async (_c, dir) => {
		const has = (f: string) => existsSync(join(dir, f));
		if (!has("tests/test_tool.py")) return summarize(5, "no tests ran in 0.01s", 1);
		if (!has("tool.py")) return summarize(1, "FAILED tests/test_tool.py::test_prints_twice\n1 failed", 1);
		return summarize(0, "1 passed", 1);
	};
	const { session, faux, events } = await harness(t, { check, env: { PI_MICRO_OFF: "mutants" } });
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["tool.py prints 1", "tool.py prints it twice"] })),
		step(() => call("write", { path: "tests/test_tool.py", content: "def test_prints_twice():\n    assert True\n" })),
		step(() => call("write", { path: "tool.py", content: "print(1)\nprint(1)\n" })),
		step(() => call("agenda", { op: "done", note: "covered by tests/other_test.py" })),
		step(() => call("agenda", { op: "done", note: "covered by tests/test_tool.py and repro.py" })),
		step(() => say("C1: tool.py prints 1 twice; its test passes.")),
	]);
	await session.prompt("Create tool.py that prints 1 twice, with tests");
	await session.agent.waitForIdle();

	assert.match(views[5], /Not closed: TEST comes first[\s\S]*or its test file, changed in this work/, "a test file this work did not change does not count");
	assert.match(views[6], /REVIEW/, "the changed test file is named and the check passes: the step closes");
	assert.deepEqual(events().filter((e) => e.event === "step_covered").map((e) => e.tests), [["tests/test_tool.py"]]);
});

test("full path (headless): understand, plan, test first, build, the harness closes steps, review", async (t) => {
	const check: CheckRunner = async (_c, dir) => {
		const has = (f: string) => existsSync(join(dir, f));
		const src = has("tool.py") ? readFileSync(join(dir, "tool.py"), "utf8") : "";
		if (!has("tests/test_tool.py")) return summarize(5, "no tests ran in 0.01s", 1);
		if (!src.includes("print(1)")) return summarize(1, "FAILED tests/test_tool.py::test_prints_one\n1 failed", 1);
		if (has("tests/test_twice.py") && !src.includes("twice")) return summarize(1, "FAILED tests/test_twice.py::test_twice\n1 failed, 1 passed", 1);
		return summarize(0, "2 passed", 1);
	};
	const { session, faux, cwd, events, checks } = await harness(t, { check });
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("write", { path: "tool.py", content: "print(1)\n" })),
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: [{ id: 1, text: "MVP: tool.py prints 1" }, "add --twice"] })),
		step(() => call("write", { path: "tool.py", content: "print(1)\n" })),
		step(() => call("write", { path: "tests/test_tool.py", content: "def test_prints_one(): ...\n" })),
		step(() => call("write", { path: "tool.py", content: "print(1)\n" })),
		step(() => call("agenda", { op: "done", note: "twice works" })),
		step(() => call("write", { path: "tests/test_twice.py", content: "def test_twice(): ...\n" })),
		step(() => call("edit", { path: "tool.py", edits: [{ oldText: "print(1)", newText: "print(1)  # twice" }] })),
		step(() => say("C1: tool.py prints 1 (tests/test_tool.py). C2: the check passes (2 passed).")),
	]);
	await session.prompt("Create tool.py that prints 1, then add a --twice flag, with tests");
	await session.agent.waitForIdle();

	assert.match(views[0], /GOAL: «Create tool\.py.*» · UNDERSTAND: nobody can answer questions in this run/);
	assert.match(views[1], /\[pi-micro gate\] Nothing can change yet\. UNDERSTAND/);
	assert.match(views[2], /Brief recorded[\s\S]*CHECK now: FAILING \(exit 5\)\nno tests ran in 0.01s\nGit baseline [0-9a-f]{7,} saved \(a new git repository holds them\)\.[\s\S]*NEXT: PLAN: call agenda op=plan/);
	assert.match(views[3], /NEXT: STEP 1\/2 «MVP: tool\.py prints 1» · TEST: write a test that fails until this step works/, "object plan items are accepted");
	assert.match(views[4], /\[pi-micro gate\] Not changed: tool\.py is code, and this step has no failing test yet/);
	assert.match(views[5], /\[pi-micro\] CHECK FAILING \(exit 1\):\nFAILED tests\/test_tool\.py[\s\S]*NEXT: STEP 1\/2 .* · BUILD: make the check pass/);
	assert.match(
		views[6],
		/CHECK passing\. Step 1 «MVP: tool\.py prints 1» is done \(closed by the harness\)\. Git checkpoint [0-9a-f]{7,} saved\.\nNEXT: STEP 2\/2 «add --twice» · TEST/,
	);
	assert.match(views[7], /Not closed: TEST comes first/);
	assert.match(views[8], /CHECK FAILING \(exit 1\)[\s\S]*1 failed, 1 passed[\s\S]*BUILD/);
	assert.match(views[9], /Step 2 «add --twice» is done[\s\S]*\[pi-micro REVIEW\] Goal \(verbatim\): «Create tool\.py[\s\S]*C1\. it works as asked\nC2\. a check passes/);
	assert.match(views[9], /· REVIEW: every step passes/);
	assert.equal(faux.getPendingResponseCount(), 0, "no follow-up after the review answer");
	assert.equal(checks.length, 5, "once at the brief, then once per change");
	// Each green step is a commit on refs/pi-micro/checkpoints; the user's HEAD and index are untouched.
	const log = spawnSync("git", ["log", "--format=%s", "refs/pi-micro/checkpoints"], { cwd, encoding: "utf8" }).stdout.trim().split("\n");
	assert.equal(log.length, 3, "the baseline, then one per green step");
	assert.match(log[0], /^pi-micro: step 2 «add --twice», check passing/);
	assert.match(log[2], /^pi-micro: baseline, before any change/);
	assert.notEqual(spawnSync("git", ["rev-parse", "-q", "--verify", "HEAD"], { cwd }).status, 0, "no commit on the user's branch");
	assert.match(views[9], /LESSON: <it>/, "the review asks for a lesson for later sessions");
	assert.ok(readFileSync(join(cwd, "tool.py"), "utf8").includes("twice"));
	const kinds = events().map((e) => e.event);
	assert.equal(kinds.filter((k) => k === "step_done").length, 2);
	assert.ok(kinds.includes("goal") && kinds.includes("gate_block") && kinds.includes("check"));
	assert.ok(!kinds.includes("skills") && !kinds.includes("steer"), "no prompt injections beyond the phase line");
	const persisted = session.sessionManager.getEntries().filter((e) => e.type === "custom" && e.customType === "pi-micro-state");
	assert.ok(persisted.length >= 2, "agenda state persisted to the session");
});

test("bug fix (headless): a failing test makes step 1 a BUILD step; three failed changes bring the debug instruction", async (t) => {
	const { session, faux, cwd } = await harness(t, {
		check: async (_c, dir) => (readFileSync(join(dir, "calc.py"), "utf8").includes("a + b") ? summarize(0, "1 passed", 1) : summarize(1, "assert add(1, 2) == 3\n1 failed", 1)),
	});
	mkdirSync(join(cwd, "tests"));
	writeFileSync(join(cwd, "tests", "test_calc.py"), "from calc import add\ndef test_add(): assert add(1, 2) == 3\n");
	writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a - b\n");
	const { views, step } = recorder();
	const swap = (from: string, to: string) => step(() => call("edit", { path: "calc.py", edits: [{ oldText: from, newText: to }] }));
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["fix add"] })),
		step(() => call("read", { path: "calc.py" })),
		swap("a - b", "a * b"),
		swap("a * b", "a / b"),
		swap("a / b", "b - a"),
		swap("b - a", "a + b"),
		step(() => say("C1 and C2: add returns the sum; tests/test_calc.py passes.")),
	]);
	await session.prompt("The test in tests/test_calc.py fails. Fix calc.py");
	await session.agent.waitForIdle();
	assert.match(views[1], /CHECK now: FAILING \(exit 1\)\nassert add\(1, 2\) == 3/, "the failure is reproduced by the harness before any change");
	assert.match(views[2], /NEXT: STEP 1\/1 «fix add» · BUILD: make the check pass/, "an existing failing test: no new test needed");
	assert.doesNotMatch(views[5], /still fails: stop editing/);
	assert.match(views[6], /BUILD: .*3 changes and the check still fails: stop editing, read the failure, name its cause in one line/);
	assert.match(views[7], /CHECK passing\. Step 1 «fix add» is done/);
	assert.equal(faux.getPendingResponseCount(), 0);
});

test("headless stops: a build request that stops early is sent back, at most twice; a question is a finished request", async (t) => {
	const { session, faux, events } = await harness(t);
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("write", { path: "tool.py", content: "print(1)\n" })),
		step(() => say("Should I use argparse or sys.argv?")),
		step(() => say("I will start soon.")),
		step(() => say("Still thinking.")),
	]);
	await session.prompt("Create tool.py that prints the number one");
	await session.agent.waitForIdle();
	assert.match(views[2], /\[pi-micro\] Not finished\. Nobody can answer questions in this run: decide, note it, continue\. UNDERSTAND/);
	assert.match(views[3], /\[pi-micro\] Not finished\. UNDERSTAND/);
	assert.equal(faux.getPendingResponseCount(), 0);
	assert.equal(events().filter((e) => e.event === "gate_followup").length, 2, "capped at two per request");
});

test("a tool call written as text is sent back: it never ran (seen live on the bug-fix project)", async (t) => {
	const { session, faux } = await harness(t);
	const { views, step } = recorder();
	faux.setResponses([
		step(() => say('I will call brief first.\n```python\nbrief(\n    summary="Fix roman.py",\n    check="python3 -m pytest -q"\n)\n```')),
		step(() => call("brief", BRIEF)),
		step(() => say("Brief done.")),
		step(() => call("agenda", { op: "plan", items: ["fix it"] })),
		step(() => call("agenda", { op: "block", note: "test stops here" })),
		step(() => say("C1, C2: blocked on purpose in this test.")),
	]);
	await session.prompt("The tests in test_roman.py fail. Fix roman.py");
	await session.agent.waitForIdle();
	assert.match(views[1], /\[pi-micro\] Your reply contains a brief call written as text\. Text does not run: make the brief tool call itself\./);
	assert.match(views[3], /\[pi-micro\] Not finished\. PLAN/, "a brief exists, so stopping before the plan is sent back");
	assert.equal(faux.getPendingResponseCount(), 0);
});

test("a reply cut off at the output limit is explained once", async (t) => {
	const { session, faux } = await harness(t);
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["write the tool"] })),
		step(() => fauxAssistantMessage(fauxToolCall("write", { content: "print(1)\n" }), { stopReason: "length" })),
		step(() => call("write", { path: "tests/test_tool.py", content: "def test_x(): ...\n" })),
		step(() => call("agenda", { op: "block", note: "stopping the test here" })),
		step(() => say("Stopped.")),
	]);
	await session.prompt("Create tool.py that prints the number one, with a test");
	await session.agent.waitForIdle();
	assert.match(views[3], /\[pi-micro watchdog\] Your last reply hit the output limit/);
	assert.doesNotMatch(views[4], /hit the output limit/, "said once per cut-off reply");
});

test("understand first (UI): questions are capped at 3, the user corrects the brief, the plan comes before any change", async (t) => {
	const answers = ["No, let me correct it", "Yes, that's what I want: start"];
	const titles: string[] = [];
	const ui = fakeUI({
		select: (title: unknown) => (titles.push(String(title)), answers.shift()),
		input: () => "ids must never be reused",
	});
	const { session, faux, events } = await harness(t, { ui });
	const { views, step } = recorder();
	const draft = { summary: "A todo CLI in todo.py that adds, lists and removes tasks stored in tasks.json.", criteria: ["add prints the new id", "list shows all tasks"], check: "python3 -m pytest -q" };
	faux.setResponses([
		step(() => call("bash", { command: "cat > todo.py << 'EOF'\nprint(1)\nEOF" })),
		step(() => call("bash", { command: "ls -la" })),
		step(() => say("1. Where are tasks stored? 2. Reuse ids? 3. Priorities? 4. Colors?")),
		step(() => say("1. Where are tasks stored? 2. Should ids be reused after removal?")),
		step(() => call("brief", draft)),
		step(() => call("brief", { ...draft, criteria: [...draft.criteria, "ids are never reused"] })),
		step(() => call("write", { path: "todo.py", content: "print(1)\n" })),
		step(() => say("Brief agreed.")),
		step(() => call("agenda", { op: "plan", items: ["MVP: add and list"] })),
		step(() => say("Next: the test for add and list.")),
	]);
	await session.prompt("Build a small todo CLI please");
	await session.agent.waitForIdle();
	await session.prompt("tasks.json in the current folder; you decide the rest");
	await until(() => faux.getPendingResponseCount() === 0);
	await session.agent.waitForIdle();
	assert.match(views[1], /\[pi-micro gate\] Nothing can change yet\. UNDERSTAND: unclear what to build\? Call ask: one question with 2-4 short options/);
	assert.match(views[2], /total/, "read-only commands run before the brief");
	assert.match(views[3], /\[pi-micro\] At most 3 questions/);
	assert.match(views[5], /did not confirm the brief\. Their correction: «ids must never be reused»/);
	assert.match(titles[1], /C3\. ids are never reused/);
	assert.match(views[6], /Brief confirmed by the user[\s\S]*NEXT: PLAN/);
	assert.match(views[7], /\[pi-micro gate\] Nothing can change yet\. PLAN/);
	assert.match(views[8], /\[pi-micro\] Not finished\. PLAN/, "a status report without a question is not a stop");
	assert.match(views[9], /NEXT: STEP 1\/1 «MVP: add and list» · TEST/);
	assert.deepEqual(events().filter((e) => e.event === "brief").map((e) => e.confirmed), [false, true]);
});

for (const mode of ["ui", "runner", "bare"] as const) {
	const label = { ui: "UI: abort + resume", runner: "headless runner: abort + resume", bare: "bare pi -p: steer in-run" }[mode];
	test(`watchdog (${label}): runaway thinking is cut short`, async (t) => {
		const { session, faux, events } = await harness(t, { ui: mode === "ui", runner: mode !== "bare", env: { PI_MICRO_THINK_BUDGET: "600" } });
		let resumed = "";
		faux.setResponses([
			fauxAssistantMessage([fauxThinking("Let me consider the options carefully. ".repeat(80)), fauxText("Maybe src/.")]),
			((ctx: Context) => {
				resumed = allSeen(ctx);
				return say("Short answer: the layout is src/ and tests/.");
			}) as never,
		]);
		await session.prompt("Explain the layout of this repository briefly please");
		if (mode === "ui") await until(() => faux.getPendingResponseCount() === 0);
		// Headless must finish inside the prompt() call, or the process would exit first.
		assert.equal(faux.getPendingResponseCount(), 0);
		await session.agent.waitForIdle();
		const hard = mode !== "bare";
		assert.match(resumed, hard ? /\[pi-micro watchdog\] Your previous reply was stopped: thinking passed 600 chars/ : /\[pi-micro watchdog\] Your last reasoning ran too long/);
		assert.equal(session.thinkingLevel, "low", "thinking stepped down one level for the retry");
		const w = events().find((e) => e.event === "watchdog");
		assert.equal(w?.mode, hard ? "abort" : "steer");
		const last = session.state.messages.at(-1) as { role: string; content: Array<{ text?: string }> };
		assert.match(last.content.map((c) => c.text ?? "").join(""), /Short answer/);
	});
}

test("watchdog (headless runner): the stopped reasoning is handed back, and the budget grows until an action (seen live: 19 stops in a row on Redis)", async (t) => {
	const { session, faux, events } = await harness(t, { streamed: true, env: { PI_MICRO_THINK_BUDGET: "600" } });
	const answer = "So my own test is wrong: LPUSH l b a returns 2, not 3. Fix the test.";
	const thought = (n: number) => fauxThinking("Checking the list code. ".repeat(n));
	let resumed = "";
	faux.setResponses([
		fauxAssistantMessage([fauxThinking(`${"Checking the list code. ".repeat(20)}${answer} ${"Double-checking RPUSH. ".repeat(40)}`), fauxText("…")]),
		((ctx: Context) => {
			resumed = allSeen(ctx);
			// 900 chars: over the first budget (600), under the doubled one (1200).
			return fauxAssistantMessage([thought(38), fauxToolCall("read", { path: "README.md" })], { stopReason: "toolUse" });
		}) as never,
		// The read is an action, so the budget is back to 600 and the same 900 chars trip again.
		fauxAssistantMessage([thought(38), fauxText("…")]),
		say("Done."),
	]);
	await session.prompt("Explain the layout of this repository briefly please");
	assert.equal(faux.getPendingResponseCount(), 0);
	assert.match(resumed, /a stopped reply is not kept, so here is its end[\s\S]*LPUSH l b a returns 2, not 3[\s\S]*Do not start over/);
	const trips = events().filter((e) => e.event === "watchdog").map((e) => e.reason);
	assert.deepEqual(trips, ["thinking passed 600 chars", "thinking passed 600 chars"]);
	const replies = session.state.messages.filter((m) => m.role === "assistant").map((m) => (m as { stopReason: string }).stopReason);
	assert.deepEqual(replies, ["aborted", "toolUse", "aborted", "stop"], "the reply after a stop gets twice the budget; after an action, the base budget again");
});

test("watchdog (headless runner): a reply that turns into blank space is stopped at once, its reasoning handed back (seen live: 10k spaces)", async (t) => {
	const { session, faux, events } = await harness(t, { streamed: true });
	const answer = "So the test expects 3 but LPUSH l b a returns 2: the test is wrong, maybe it'";
	let resumed = "";
	faux.setResponses([
		fauxAssistantMessage([fauxThinking(`Looking at the list code.\n${answer}${" ".repeat(3000)}`), fauxText("…")]),
		((ctx: Context) => {
			resumed = allSeen(ctx);
			return say("Fixed the test.");
		}) as never,
	]);
	await session.prompt("Explain the layout of this repository briefly please");
	assert.equal(faux.getPendingResponseCount(), 0);
	const w = events().find((e) => e.event === "watchdog");
	assert.equal(w?.reason, "the reply turned into blank space");
	assert.ok((w?.chars as number) < 1000, `stopped near the start of the blank run, not at the budget (${w?.chars} chars)`);
	assert.match(resumed, /a stopped reply is not kept, so here is its end[\s\S]*the test is wrong, maybe it'»[\s\S]*Ignore the blank space\. Do not start over/);
});

test("watchdog: deep indentation in a reply is not blank space", async (t) => {
	const { session, faux, events } = await harness(t, { streamed: true });
	faux.setResponses([say(`The fix is one line:\n\`\`\`\n${" ".repeat(150)}return 1\n\`\`\``)]);
	await session.prompt("Explain the layout of this repository briefly please");
	assert.equal(events().filter((e) => e.event === "watchdog").length, 0);
});

test("watchdog: a function quoted twice is not a loop; the same passage three times is, and is not handed back (seen live: 9 false stops)", async (t) => {
	// A realistic handler (~900 chars): longer than the 240-char probe, so the second copy can match the first.
	const fn = [
		"def _cmd_hexists(self, client_sock, args):",
		"    if len(args) < 3:",
		"        self.send_resp(client_sock, 'error', b'ERR wrong number of arguments for HEXISTS')",
		"        return",
		"    key = args[1]",
		"    field = args[2]",
		"    with self.lock:",
		"        entry = self.data.get(key)",
		"        if entry is None:",
		"            self.send_resp(client_sock, 'integer', 0)",
		"            return",
		"        if entry[0] != 'hash':",
		"            self.send_resp(client_sock, 'error', b'WRONGTYPE Operation against a key holding the wrong kind of value')",
		"            return",
		"        exists = 1 if field in entry[1] else 0",
		"        self.send_resp(client_sock, 'integer', exists)",
		"",
		"def _cmd_hlen(self, client_sock, args):",
		"    key = args[1]",
		"    with self.lock:",
		"        entry = self.data.get(key)",
		"        self.send_resp(client_sock, 'integer', len(entry[1]) if entry and entry[0] == 'hash' else 0)",
		"",
	].join("\n");
	const quotedTwice = `The handler is:\n${fn}\nThe dispatcher calls it by name. Fixed, it would read:\n${fn}\nThat looks right, so the bug is elsewhere: check the dispatcher's spelling of the name. `;
	const loop = "Wait, I will check the dispatcher again to see which name it calls for HEXISTS and compare it with the handler. ";
	const { session, faux, events } = await harness(t, { streamed: true });
	let resumed = "";
	faux.setResponses([
		fauxAssistantMessage([fauxThinking(`${quotedTwice}${"Checking the next part of the server. ".repeat(10)}`), fauxText("The handler looks right.")]),
		fauxAssistantMessage([fauxThinking(loop.repeat(12)), fauxText("…")]),
		((ctx: Context) => {
			resumed = allSeen(ctx);
			return say("I will read the dispatcher.");
		}) as never,
	]);
	await session.prompt("Explain the layout of this repository briefly please");
	await session.prompt("And the dispatcher?");
	const trips = events().filter((e) => e.event === "watchdog");
	assert.deepEqual(trips.map((e) => e.reason), ["thinking is repeating itself"], "only the real loop");
	assert.ok((trips[0].chars as number) < 1500, `caught on its third pass, not at the budget (${trips[0].chars} chars)`);
	assert.doesNotMatch(resumed, /a stopped reply is not kept/, "the loop is not handed back");
	assert.match(resumed, /Do not restart the same deliberation/);
});

test("watchdog (headless runner): code typed as text is cut short and sent to files (seen live: 34k chars per reply on Redis)", async (t) => {
	const { session, faux, cwd, events } = await harness(t);
	const code = "```python\n" + "def handler(cmd):\n    return cmd.upper()\n\n".repeat(150) + "```";
	let resumed = "";
	faux.setResponses([
		call("brief", BRIEF),
		call("agenda", { op: "plan", items: ["write the tool"] }),
		say(`Here is the server:\n${code}`),
		((ctx: Context) => {
			resumed = allSeen(ctx);
			return call("write", { path: "tests/test_tool.py", content: "def test_x():\n    assert True\n" });
		}) as never,
		call("agenda", { op: "block", note: "stopping the test here" }),
		say("Stopped."),
	]);
	await session.prompt("Create tool.py that prints the number one, with a test");
	assert.equal(faux.getPendingResponseCount(), 0);
	const w = events().find((e) => e.event === "watchdog");
	assert.equal(w?.reason, "the reply was writing code as text");
	assert.equal(w?.mode, "abort");
	assert.ok((w?.chars as number) < 6000, `cut early, not at the output limit (${w?.chars} chars)`);
	assert.match(resumed, /the reply was writing code as text[\s\S]*Text does not run and is lost\. Put code in files with the write tool/);
	assert.ok(existsSync(join(cwd, "tests/test_tool.py")));
});

test("compaction: milestone boundary cut mid-run, then agenda-structured persisted summary", async (t) => {
	const { session, faux, cwd, events } = await harness(t, { contextWindow: 3000 });
	writeFileSync(join(cwd, "big.txt"), "line of data\n".repeat(500));
	let afterCut = "";
	faux.setResponses([
		call("agenda", { op: "plan", items: ["inspect data", "summarise"] }),
		call("read", { path: "big.txt" }),
		call("agenda", { op: "done", id: "1", note: "500 lines" }),
		((ctx: Context) => {
			afterCut = allSeen(ctx);
			return say("Summary: 500 identical lines.");
		}) as never,
	]);
	await session.prompt("Inspect big.txt and summarise what it contains");
	await session.agent.waitForIdle();
	assert.match(afterCut, /\[pi-micro checkpoint/);
	assert.match(afterCut, /\[x\] 1 inspect data — 500 lines/);
	assert.doesNotMatch(afterCut, /line of data\nline of data/, "the big read was cut from view");
	assert.ok(events().some((e) => e.event === "virtual_cut" && e.reason === "milestone"));

	// pi's own threshold compaction ran at agent_end, through pi-micro's summary builder.
	const result = session.sessionManager.getEntries().find((e) => e.type === "compaction") as { summary: string } | undefined;
	assert.ok(result, "pi auto-compacted at agent_end");
	assert.match(result.summary, /## GOAL \(verbatim\)\nInspect big\.txt and summarise what it contains/);
	assert.match(result.summary, /## AGENDA[\s\S]*\[x\] 1 inspect data — 500 lines[\s\S]*\[>\] 2 summarise/);
	assert.match(result.summary, /read: big\.txt/);
});

test("layers can be switched off for A/B runs", async (t) => {
	const { session, faux } = await harness(t, { env: { PI_MICRO_OFF: "anchor,gates" } });
	let view = "";
	faux.setResponses([
		((ctx: Context) => {
			view = allSeen(ctx);
			return call("edit", { path: "nope.py", edits: [{ oldText: "a", newText: "b" }] });
		}) as never,
		say("done"),
	]);
	await session.prompt("Add a feature to nope.py please");
	await session.agent.waitForIdle();
	assert.doesNotMatch(view, /pi-micro/);
	assert.equal(faux.getPendingResponseCount(), 0, "no follow-up from disabled gates");
});

for (const ui of [true, false]) {
	test(`replies are capped at 100 words (${ui ? "UI: stopped and resumed" : "headless: recorded only"})`, async (t) => {
		const { session, faux, events } = await harness(t, { ui });
		let resumed = "";
		faux.setResponses([
			say(`${"This explanation goes on and on. ".repeat(30)}\n\`\`\`py\n${"x = 1\n".repeat(200)}\`\`\``),
			((ctx: Context) => {
				resumed = allSeen(ctx);
				return say("src/ holds the code, tests/ the tests.");
			}) as never,
		]);
		await session.prompt("Explain the layout of this repository please");
		if (ui) await until(() => faux.getPendingResponseCount() === 0);
		await session.agent.waitForIdle();
		const long = events().find((e) => e.event === "long_reply");
		assert.equal(long?.mode, ui ? "abort" : "log");
		if (ui) assert.match(resumed, /Your reply passed 100 words and was stopped/);
		else assert.equal(faux.getPendingResponseCount(), 1, "headless: no extra turn");
	});
}

test("thinking is capped at the server for local reasoning models only", () => {
	const local = { api: "openai-completions", baseUrl: "http://127.0.0.1:8081/v1", reasoning: true };
	assert.deepEqual(withThinkingCap(local, { model: "g", messages: [] }), { model: "g", messages: [], thinking_budget_tokens: 4096 });
	assert.equal(withThinkingCap({ ...local, baseUrl: "https://openrouter.ai/api/v1" }, { model: "g" }), undefined, "remote APIs reject unknown fields");
	assert.equal(withThinkingCap({ ...local, reasoning: false }, { model: "g" }), undefined);
	assert.equal(withThinkingCap(local, { model: "g", thinking_budget_tokens: 99 }), undefined, "an explicit budget wins");
	// The server ends a capped reply's thinking and the reply keeps it: the watchdog then cuts loops, not length.
	assert.equal(serverCapsThinking(local), true);
	assert.equal(serverCapsThinking({ ...local, baseUrl: "https://openrouter.ai/api/v1" }), false, "remote: the watchdog still cuts by length");
	assert.equal(serverCapsThinking(undefined), false);
});

test("headless stops: the follow-up cap counts stops in a row without a file change (seen live: Redis quit at 35 of 60 min)", async (t) => {
	const check: CheckRunner = async () => summarize(1, "FAILED tests/test_tool.py::test_prints_one\n1 failed", 1);
	const { session, faux, events } = await harness(t, { check });
	faux.setResponses([
		call("brief", BRIEF),
		call("agenda", { op: "plan", items: ["write the tool"] }),
		call("write", { path: "tests/test_tool.py", content: "def test_prints_one(): assert False\n" }),
		say("Pausing."),
		call("write", { path: "tool.py", content: "print(0)\n" }),
		say("Pausing again."),
		call("write", { path: "tool.py", content: "print(2)\n" }),
		say("Paused."),
		say("Still paused."),
		say("Done waiting."),
	]);
	await session.prompt("Create tool.py that prints the number one, with a test");
	assert.equal(faux.getPendingResponseCount(), 0, "the run went on after every stop that followed a change");
	const sent = events().filter((e) => e.event === "gate_followup").length;
	assert.equal(sent, 4, "three after changes, then two in a row without one: the second of those ends the run");
});

test("headless: a tool call left in the reasoning as Gemma markup is sent back, and does not use up the stop cap (seen live on Redis)", async (t) => {
	const check: CheckRunner = async () => summarize(1, "FAILED tests/test_tool.py::test_prints_one\n1 failed", 1);
	const { session, faux, events } = await harness(t, { check });
	const markup = '<|tool_call>call:bash{command:<|"|>grep -n print tool.py<|"|>}<tool_call|>';
	let resumed = "";
	faux.setResponses([
		call("brief", BRIEF),
		call("agenda", { op: "plan", items: ["write the tool"] }),
		call("write", { path: "tests/test_tool.py", content: "def test_prints_one(): assert False\n" }),
		say("Pausing."),
		fauxAssistantMessage([fauxThinking(`I will look at the print call.${markup}`)]),
		((ctx: Context) => {
			resumed = allSeen(ctx);
			return say("Still pausing.");
		}) as never,
		call("bash", { command: "grep -n print tool.py || true" }),
		say("Done waiting."),
	]);
	await session.prompt("Create tool.py that prints the number one, with a test");
	assert.equal(faux.getPendingResponseCount(), 0, "the markup reply did not use up the stop cap: the run went on to the end");
	assert.match(resumed, /Your bash call is inside your reasoning as markup, so it did not run: bash \{command:"grep -n print tool\.py"\}\nMake it now as a real bash tool call\./);
	// After "Pausing.", for the markup, after "Still pausing."; "Done waiting." then meets the full stop cap.
	assert.equal(events().filter((e) => e.event === "gate_followup").length, 3);
});

test("a hung check is cut at 5x the slowest finished run (seen live: 120 s per change, 11 minutes on Redis)", async (t) => {
	const limits: Array<number | undefined> = [];
	const check: CheckRunner = async (_c, _d, timeoutMs) => {
		limits.push(timeoutMs);
		return limits.length === 1 ? summarize(1, "1 failed", 8_000) : summarize(null, "", timeoutMs ?? 0, timeoutMs);
	};
	const { session, faux } = await harness(t, { check });
	const { views, step } = recorder();
	faux.setResponses([
		call("brief", BRIEF),
		call("agenda", { op: "plan", items: ["write the tool"] }),
		step(() => call("write", { path: "tests/test_tool.py", content: "def test_x(): ...\n" })),
		step(() => call("agenda", { op: "block", note: "stopping the test here" })),
		say("Stopped."),
	]);
	await session.prompt("Create tool.py that prints the number one, with a test");
	assert.deepEqual(limits, [120_000, 40_000], "no history yet, then 5x the 8 s run");
	assert.match(views[1], /no result after 40 s, so something waits forever/);
});

test("headless (UNDERSTAND): a fix request never ends on a text reply before any change (seen live: iceberg-4748, 77 s)", async (t) => {
	const { session, faux } = await harness(t);
	const { views, step } = recorder();
	faux.setResponses([
		step(() => say("I have reproduced the issue and will refactor the ancestor check into a helper.")),
		step(() => say("<brief>\n**Summary**: refactor the check\n</brief>")),
		step(() => say("Stopping here.")),
	]);
	await session.prompt("Fix the following issue: update_column does not raise when an ancestor column is deleted.");
	await session.agent.waitForIdle();
	assert.match(views[1], /\[pi-micro\] Not finished\. UNDERSTAND/);
	assert.match(views[2], /brief call written as text/);
});

test("brief: a pytest file run as a plain script becomes a pytest run; the test-first gate shows the check's result (seen live: iceberg-4748)", async (t) => {
	const commands: string[] = [];
	const { session, faux, cwd, events } = await harness(t, {
		check: async (command) => {
			commands.push(command);
			return summarize(0, "1 passed in 0.01s", 1);
		},
	});
	writeFileSync(join(cwd, "conftest.py"), "");
	writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a - b\n");
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("brief", { ...BRIEF, check: "python3 tests/test_calc.py" })),
		step(() => call("agenda", { op: "plan", items: ["fix add"] })),
		step(() => call("write", { path: "tests/test_calc.py", content: "from calc import add\ndef test_add(): assert add(1, 2) == 3\n" })),
		step(() => call("edit", { path: "calc.py", edits: [{ oldText: "a - b", newText: "a + b" }] })),
		step(() => call("agenda", { op: "block", note: "test stops here" })),
		step(() => say("NOT DONE: stopped on purpose in this test.")),
	]);
	await session.prompt("The test in tests/test_calc.py fails. Fix calc.py");
	await session.agent.waitForIdle();
	assert.match(views[1], /Your check ran tests\/test_calc\.py as a plain script: that runs none of the tests in it, so it would pass even if they fail\. The check is now `python3 -m pytest -q tests\/test_calc\.py`/);
	assert.equal(commands[0], "python3 -m pytest -q tests/test_calc.py", "the harness runs the corrected check");
	assert.equal(events().filter((e) => e.event === "check_fixed").length, 1);
	assert.match(views[4], /this step has no failing test yet[\s\S]*The check `python3 -m pytest -q tests\/test_calc\.py` passes now; its last line: «1 passed in 0\.01s»\. If your test fails when you run it, the check does not run it/);
});

test("test-first gate: a multi-line sed on code is held like an edit (seen live: iceberg-4748)", async (t) => {
	const { session, faux, cwd } = await harness(t, { check: async () => summarize(0, "1 passed in 0.01s", 1) });
	writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a - b\n");
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["add sub"] })),
		step(() => call("bash", { command: "sed -i '/return a - b/a \\\ndef sub(a, b):\\n    return a - b' calc.py" })),
		step(() => call("agenda", { op: "block", note: "test stops here" })),
		step(() => say("NOT DONE: stopped on purpose in this test.")),
	]);
	await session.prompt("Add a sub function to calc.py");
	await session.agent.waitForIdle();
	assert.match(views[3], /\[pi-micro gate\] Not changed: calc\.py is code, and this step has no failing test yet/);
	assert.equal(readFileSync(join(cwd, "calc.py"), "utf8"), "def add(a, b):\n    return a - b\n", "nothing ran");
});

test("finish: a «still uses» line is closed by a test run, not a claim; it names when the line runs (seen live: iceberg-4525)", async (t) => {
	const fixed = (dir: string) => readFileSync(join(dir, "store.py"), "utf8").includes('{**props, "exists": "true"}');
	const { session, faux, cwd, events } = await harness(t, {
		check: async (_c, dir) => (fixed(dir) ? summarize(0, "1 passed in 0.01s", 1) : summarize(1, "assert create({}) == {'exists': 'true'}\n1 failed in 0.01s", 1)),
	});
	writeFileSync(
		join(cwd, "store.py"),
		'MARKER_PROPS = {"exists": "true"}\n\n\ndef create(props):\n    return props or MARKER_PROPS\n\n\ndef clear(props, removed):\n    if removed and not props:\n        # keeps the namespace visible\n        return dict(MARKER_PROPS)\n    return props\n',
	);
	mkdirSync(join(cwd, "tests"));
	writeFileSync(join(cwd, "tests", "test_store.py"), "from store import create\ndef test_create(): assert create({}) == {'exists': 'true'}\n");
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["create always writes the marker"] })),
		step(() => call("read", { path: "store.py" })),
		step(() => call("edit", { path: "store.py", edits: [{ oldText: "    return props or MARKER_PROPS\n", newText: '    return {**props, "exists": "true"}\n' }] })),
		step(() => say("C1, C2: create always writes the marker; the check passes.")),
		step(() => say("I have verified that store.py:11 correctly uses MARKER_PROPS.")),
		step(() => say("Stopped.")),
	]);
	await session.prompt("Make create in store.py always write the exists marker");
	await session.agent.waitForIdle();
	assert.match(views[5], /\[pi-micro FINISH\] Not 100% done[\s\S]*store\.py:11 still uses MARKER_PROPS, which your change stopped using in store\.py \(under `if removed and not props` at line 9, in clear\)/);
	assert.match(views[6], /\[pi-micro FINISH\] You answered without running anything since that list, so nothing was checked/);
	assert.equal(events().filter((e) => e.event === "finish_evidence").length, 1);
	assert.equal(faux.getPendingResponseCount(), 0, "asked once: then the answer stands");
});

test("gate: before the brief a blocked write is shown how to try the code without a file, and repeats are counted (seen live: iceberg-4701 dev, 39 blocks)", async (t) => {
	const { session, faux } = await harness(t);
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("bash", { command: "cat <<'EOF' > repro.py\nprint(1)\nEOF" })),
		step(() => call("bash", { command: "printf 'print(1)\\n' > repro.py" })),
		step(() => call("bash", { command: "echo 'print(1)' > repro.py" })),
		step(() => call("bash", { command: "python3 - <<'EOF'\nprint(40 + 2)\nEOF" })),
		step(() => say("The bug reproduces.")),
	]);
	await session.prompt("Fix the bug in calc.py where add subtracts");
	await session.agent.waitForIdle();
	assert.match(views[1], /Nothing can change yet\. UNDERSTAND[\s\S]*feed it to the interpreter instead of writing a file: `python3 - <<'EOF'` … `EOF`/);
	assert.doesNotMatch(views[2], /blocked \d+ times/);
	assert.match(views[3], /Nothing can change yet \(blocked 3 times now/);
	assert.match(views[4], /\b42\b/, "code fed to the interpreter runs before the brief");
	assert.equal(existsSync(join(session.sessionManager.getCwd(), "repro.py")), false);
});

test("flow: activities are not plan steps, and a step does not close on a test edited to expect what the code does (seen live: iceberg-4701 dev)", async (t) => {
	const check: CheckRunner = async (_c, dir) => {
		const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
		const test = read("tests/test_calc.py");
		if (!test) return summarize(5, "no tests ran in 0.01s", 1);
		const got = read("calc.py").includes("a + b") ? 5 : -1;
		const want = Number(/== (-?\d+)/.exec(test)?.[1]);
		return got === want ? summarize(0, "1 passed", 1) : summarize(1, `E       assert ${got} == ${want}\nFAILED tests/test_calc.py::test_add - assert ${got} == ${want}\n1 failed`, 1);
	};
	const { session, faux, cwd, events } = await harness(t, { check, env: { PI_MICRO_OFF: "plain,mutants" } });
	writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a - b\n");
	const { views, step } = recorder();
	const testFile = (want: number) => call("write", { path: "tests/test_calc.py", content: `from calc import add\n\ndef test_add():\n    assert add(2, 3) == ${want}\n` });
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["Create a reproduction script that fails", "add() returns the sum", "Verify the fix with the tests"] })),
		step(() => testFile(5)),
		step(() => testFile(-1)),
		step(() => testFile(5)),
		step(() => call("write", { path: "calc.py", content: "def add(a, b):\n    return a + b\n" })),
		step(() => say("C1: add(2, 3) == 5 (tests/test_calc.py).")),
	]);
	await session.prompt("Fix the bug in calc.py: add subtracts");
	await session.agent.waitForIdle();

	assert.match(views[2], /Not steps[\s\S]*«Create a reproduction script that fails», «Verify the fix with the tests»/);
	assert.match(views[2], /STEP 1\/1 «add\(\) returns the sum»/);
	assert.match(views[4], /CHECK passing, but the step stays open[\s\S]*only tests changed, no code/);
	assert.doesNotMatch(views[4], /closed by the harness/);
	assert.match(views[6], /Step 1 «add\(\) returns the sum» is done \(closed by the harness\)/, "code made the test pass: closed");
	assert.deepEqual(events().filter((e) => e.event === "step_held").length, 1);
});
