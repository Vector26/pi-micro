/**
 * The model-proofing layers: constrained decoding, the syntax gate, rollback on a repeated failure,
 * mutation testing of the tests, the slot-filling clarification fork and the fresh-context scout.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { dropAsks } from "../extensions/pi-micro.ts";
import { askProblem, decisionLines, openSlots, renderBrief } from "../extensions/lib/brief.ts";
import { summarize } from "../extensions/lib/check.ts";
import { failureSignature, mustAct, requireToolCall } from "../extensions/lib/flow.ts";
import { mutantBlock, mutantsOf, pickMutants, survivors } from "../extensions/lib/mutate.ts";
import { scoutProblem } from "../extensions/lib/scout.ts";
import { allSeen, call, fakeUI, harness, say, seen } from "./helpers.ts";

const BRIEF = { summary: "Fix add in calc.py so that the failing test passes again.", criteria: ["add returns the sum", "the check passes"], check: "python3 -m pytest -q" };

function recorder() {
	const views: string[] = [];
	const whole: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), whole.push(allSeen(ctx)), fn())) as never;
	return { views, whole, step };
}

// ------------------------------------------------------------------ constrained decoding

test("grammar: headless PLAN/TEST/BUILD requests must end in a tool call; UI, UNDERSTAND and REVIEW may answer in prose", () => {
	const model = { api: "openai-completions" };
	const payload = { messages: [], tools: [{ type: "function", function: { name: "read" } }] };
	assert.deepEqual(requireToolCall(model, payload, "build", false), { ...payload, tool_choice: "required" });
	assert.equal(requireToolCall(model, payload, "build", true), undefined, "a user may be asked a question");
	assert.equal(requireToolCall(model, payload, "understand", false), undefined, "a question about the code is answered in prose");
	assert.equal(requireToolCall(model, payload, "review", false), undefined);
	assert.equal(requireToolCall(model, { ...payload, tool_choice: "auto" }, "build", false), undefined, "an explicit choice is kept");
	assert.equal(requireToolCall(model, { messages: [] }, "build", false), undefined, "no tools: nothing to require");
	assert.equal(requireToolCall({ api: "anthropic-messages" }, payload, "build", false), undefined);
	assert.ok(mustAct("plan", false) && mustAct("test", false) && !mustAct("done", false));
});

test("failure signature: timings, addresses and pass counts do not make the same failure look new", () => {
	const a = "FAILED tests/test_x.py::test_a - assert 1 == 2\n1 failed, 3 passed in 0.12s\n<object at 0x7f00aa>";
	const b = "FAILED tests/test_x.py::test_a - assert 1 == 2\n1 failed, 4 passed in 0.31s\n<object at 0x7f11bb>";
	assert.equal(failureSignature(a), failureSignature(b));
	assert.notEqual(failureSignature(a), failureSignature("FAILED tests/test_x.py::test_b - assert 1 == 2"));
});

// ------------------------------------------------------------------ syntax gate

test("syntax gate: an edit that breaks a parsing file is undone; a write that does not parse is reported", async (t) => {
	// Gates off: no phases, so files may change without a brief; the syntax gate is its own layer.
	const { session, faux, cwd, events } = await harness(t, { env: { PI_MICRO_OFF: "gates" } });
	writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a + b\n");
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("read", { path: "calc.py" })),
		step(() => call("edit", { path: "calc.py", edits: [{ oldText: "return a + b", newText: "return (a + b" }] })),
		step(() => call("write", { path: "big.py", content: "def first_half(x):\n    if x:\n" })),
		step(() => say("stopped")),
	]);
	await session.prompt("Look at calc.py and say what it does");
	await session.agent.waitForIdle();
	assert.match(views[2], /\[pi-micro syntax\] Edit undone: it broke calc\.py, which parsed before[\s\S]*calc\.py:2/);
	assert.equal(readFileSync(join(cwd, "calc.py"), "utf8"), "def add(a, b):\n    return a + b\n", "the file is as it was");
	assert.match(views[3], /\[pi-micro syntax\] big\.py does not parse:[\s\S]*Writing it in pieces\? Add the rest next/);
	assert.ok(readFileSync(join(cwd, "big.py"), "utf8").startsWith("def first_half"), "a write is never undone");
	assert.deepEqual(
		events()
			.filter((e) => e.event.startsWith("syntax"))
			.map((e) => e.event),
		["syntax_undo", "syntax_error"],
	);
});

// ------------------------------------------------------------------ rollback

test("rollback: the same failure 4 times puts the code (not the tests) back to the checkpoint and restarts the view", async (t) => {
	const failing = summarize(1, "assert add(1, 2) == 3\n1 failed in 0.01s", 1);
	const { session, faux, cwd, events } = await harness(t, {
		check: async (_c, dir) => (readFileSync(join(dir, "calc.py"), "utf8").includes("a + b") ? summarize(0, "1 passed", 1) : failing),
	});
	mkdirSync(join(cwd, "tests"));
	writeFileSync(join(cwd, "tests", "test_calc.py"), "from calc import add\ndef test_add(): assert add(1, 2) == 3\n");
	writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a - b\n");
	const { views, whole, step } = recorder();
	const swap = (from: string, to: string) => step(() => call("edit", { path: "calc.py", edits: [{ oldText: from, newText: to }] }));
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["fix add"] })),
		step(() => call("read", { path: "calc.py" })),
		swap("a - b", "a * b"),
		swap("a * b", "a / b"),
		swap("a / b", "a ** b"),
		swap("a ** b", "a % b"),
		// The view after the rollback: the failed attempts are gone, the file is as at the baseline.
		step(() => call("read", { path: "calc.py" })),
		swap("a - b", "a + b"),
		step(() => say("C1 and C2: add returns the sum; the check passes.")),
	]);
	await session.prompt("The test in tests/test_calc.py fails. Fix calc.py");
	await session.agent.waitForIdle();
	assert.match(views[7], /\[pi-micro ROLLBACK\] the same failure 4 times in a row[\s\S]*put 1 code file\(s\) back to checkpoint [0-9a-f]{7,} \(your tests stay: calc\.py\)/);
	const attempts = (s: string) => (s.match(/\[pi-micro\] CHECK FAILING/g) ?? []).length;
	assert.equal(attempts(whole[6]), 3);
	assert.equal(attempts(whole[7]), 0, "the failed attempts left the view");
	assert.match(whole[7], /attempt rolled back/, "the failed approach is in the summary");
	assert.equal(readFileSync(join(cwd, "tests", "test_calc.py"), "utf8").includes("assert add(1, 2) == 3"), true, "tests are never rolled back");
	assert.match(views[9], /CHECK passing\. Step 1 «fix add» is done/);
	assert.ok(readFileSync(join(cwd, "calc.py"), "utf8").includes("a + b"));
	assert.equal(events().filter((e) => e.event === "rollback").length, 1);
	assert.equal(faux.getPendingResponseCount(), 0);
});

// ------------------------------------------------------------------ mutation testing

test("mutants: one per line, outside strings and comments, spread evenly", () => {
	const src = 'def ok(n):\n    if n >= 10 and n != 3:  # n == 1 here\n        return "a == b"\n    return n < 2\n';
	const all = mutantsOf("m.py", src);
	assert.deepEqual(
		all.map((m) => [m.line, m.from, m.to]),
		[
			[2, "!=", "=="],
			[4, "<", "<="],
		],
		"one mutant per line, the first operator in OPS order; the string and the comment are left alone",
	);
	assert.match(all[0].text, /if n >= 10 and n == 3:/);
	const many = Array.from({ length: 10 }, (_, i) => ({ ...all[0], line: i + 1 }));
	assert.deepEqual(
		pickMutants(many, 3).map((m) => m.line),
		[1, 4, 7],
	);
});

test("mutants: a bug the check does not notice survives; one it notices is caught; the project is never touched", async () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-mut-"));
	const src = "def grade(n):\n    if n >= 50:\n        return True\n    return False\n";
	writeFileSync(join(ws, "grade.py"), src);
	// A weak test suite: it only checks grade(80), so the boundary (>= vs >) is not pinned.
	const run = async (_c: string, dir: string) => {
		const text = readFileSync(join(dir, "grade.py"), "utf8");
		const ok = !/return False\n    return False|return True\n    return True/.test(text) && !text.includes("return False\n    return True");
		return summarize(ok ? 0 : 1, ok ? "1 passed" : "1 failed", 1);
	};
	const r = await survivors(run, ws, "pytest", [join(ws, "grade.py")], 5, 1000);
	assert.equal(r.tried, 3);
	assert.deepEqual(r.lines, ["grade.py:2: `>=` -> `>` and the check still passes"]);
	assert.equal(readFileSync(join(ws, "grade.py"), "utf8"), src);
	assert.match(mutantBlock(r.lines, r.tried), /planted 3 small bugs[\s\S]*1 went unnoticed/);
	assert.equal(mutantBlock([], 3), "");
});

// ------------------------------------------------------------------ clarification fork

test("ask: one question, 2-4 options, one per slot, at most 5", () => {
	assert.equal(askProblem("Where are the tasks stored?", ["tasks.json", "sqlite"], [], "interface"), null);
	assert.match(askProblem("Where? And how?", ["a", "b"], [], "interface") ?? "", /ONE question/);
	assert.match(askProblem("Where are tasks stored?", ["only one"], [], "interface") ?? "", /2-4/);
	assert.match(askProblem("Where are tasks stored?", ["a", "b"], [], "mood") ?? "", /slot must be one of/);
	const done = [{ slot: "interface" as const, question: "q?", answer: "CLI" }];
	assert.match(askProblem("Which interface should it have?", ["a", "b"], done, "interface") ?? "", /answered already/);
	assert.deepEqual(openSlots(done), ["behaviour", "errors", "constraints", "done_when"]);
	assert.match(renderBrief({ summary: "s", criteria: ["c"], assumptions: [], check: "x", by: "user", decisions: decisionLines(done) }), /DECIDED BY THE USER:\n- interface: q\? -> CLI/);
});

test("ask (UI): the user clicks answers, the brief carries them, and the question turns leave the view", async (t) => {
	const picks = ["tasks.json in the project folder", "Other (I'll type it)", "Yes, that's what I want: start"];
	const titles: string[] = [];
	const ui = fakeUI({ select: (title: unknown, options: unknown) => (titles.push(`${title} | ${(options as string[]).join(" / ")}`), picks.shift()), input: () => "exit code 2 and a message" });
	const { session, faux } = await harness(t, { ui });
	const { views, whole, step } = recorder();
	faux.setResponses([
		step(() => call("ask", { slot: "interface", question: "Where are the tasks stored?", options: ["tasks.json in the project folder", "sqlite"] })),
		step(() => call("ask", { slot: "interface", question: "Which file format do you want?", options: ["json", "csv"] })),
		step(() => call("ask", { slot: "errors", question: "What happens for an unknown task id?", options: ["print an error", "ignore it"] })),
		step(() => call("brief", { summary: "A todo CLI in todo.py storing tasks in tasks.json.", criteria: ["add prints the id", "an unknown id exits 2"], check: "python3 -m pytest -q" })),
		step(() => call("agenda", { op: "plan", items: ["MVP: add and list"] })),
		step(() => say("Shall I start with the test for add?")),
	]);
	await session.prompt("Build a small todo CLI please");
	await session.agent.waitForIdle();
	assert.match(titles[0], /Where are the tasks stored\? \| tasks\.json in the project folder \/ sqlite \/ You decide \/ Other/);
	assert.match(views[1], /Answer \(interface\): tasks\.json in the project folder\. Still open: behaviour/);
	assert.match(views[2], /Not asked: slot interface is answered already/);
	assert.match(views[3], /Answer \(errors\): exit code 2 and a message/);
	assert.match(views[4], /Brief confirmed by the user\.\nDECIDED BY THE USER:\n- interface: Where are the tasks stored\? -> tasks\.json in the project folder\n- errors: What happens for an unknown task id\? -> exit code 2 and a message/);
	assert.match(whole[3], /Answer \(interface\)/);
	assert.doesNotMatch(whole[4], /Answer \(interface\)|Where are the tasks stored\?"/, "the side conversation is gone once the brief holds its answers");
});

test("ask is refused headless, and dropAsks keeps a group that a user turn follows", async (t) => {
	const { session, faux } = await harness(t);
	const { views, step } = recorder();
	faux.setResponses([step(() => call("ask", { slot: "interface", question: "Which interface do you want?", options: ["cli", "lib"] })), step(() => say("ok"))]);
	await session.prompt("What does this project do, roughly?");
	await session.agent.waitForIdle();
	assert.match(views[1], /Nobody can answer in this run/);
	const ask = { role: "assistant", content: [{ type: "toolCall", id: "a1", name: "ask" }] };
	const res = { role: "toolResult", toolCallId: "a1", content: [] };
	const user = { role: "user", content: "hi" };
	const next = { role: "assistant", content: [{ type: "text", text: "x" }] };
	assert.deepEqual(dropAsks([user, ask, res, next] as never[]), [user, next]);
	assert.deepEqual(dropAsks([user, ask, res, user] as never[]), [user, ask, res, user], "two user turns in a row break chat templates");
});

// ------------------------------------------------------------------ scout

test("scout: the question is answered in a fresh context from the harness's own search; the main view gets only the answer", async (t) => {
	const { session, faux, cwd } = await harness(t);
	writeFileSync(join(cwd, "auth.py"), "def validate_token(t):\n    return t == 'ok'\n");
	writeFileSync(join(cwd, "app.py"), "from auth import validate_token\nvalidate_token('x')\n");
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("scout", { question: "Where is the token validated?", terms: ["validate_token"] })),
		step(() => say("validate_token is defined at auth.py:1 and called at app.py:2.")),
		step(() => say("It is validated in auth.py.")),
	]);
	await session.prompt("Where does this project validate tokens?");
	await session.agent.waitForIdle();
	assert.match(views[1], /SEARCH HITS[\s\S]*auth\.py:1:def validate_token/);
	assert.doesNotMatch(views[1], /pi-micro\] GOAL/, "the scout's context holds nothing from the main session");
	assert.match(views[2], /defined at auth\.py:1 and called at app\.py:2\.\n\(scout: answered in a fresh context from 3 search hits\)/);
	assert.doesNotMatch(views[2], /SEARCH HITS/);
	assert.equal(scoutProblem("where?", ["x"]) !== null, true);
	assert.equal(scoutProblem("Where is it validated?", ["a", "b", "c", "d", "e", "f"]) !== null, true);
});

// ------------------------------------------------------------------ result file

test("the run's outcome is written for pi-micro-best", async (t) => {
	const file = join(mkdtempSync(join(tmpdir(), "pim-res-")), "result.json");
	const { session, faux } = await harness(t, { env: { PI_MICRO_RESULT_FILE: file } });
	faux.setResponses([call("brief", BRIEF), say("done"), say("done"), say("done")]);
	await session.prompt("Fix add in calc.py please");
	await session.agent.waitForIdle();
	const r = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(r.brief.check, "python3 -m pytest -q");
	assert.equal(r.check.ok, true);
});
