/**
 * The model-proofing layers: constrained decoding, the syntax gate, rollback on a repeated failure,
 * mutation testing of the tests, the slot-filling clarification fork and the fresh-context scout.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { dropAsks } from "../extensions/pi-micro.ts";
import { askProblem, decisionLines, openSlots, renderBrief } from "../extensions/lib/brief.ts";
import { summarize } from "../extensions/lib/check.ts";
import { failureSignature, mustAct, requireToolCall } from "../extensions/lib/flow.ts";
import { changedLines, mutantBlock, mutantsOf, pickMutants, survivors } from "../extensions/lib/mutate.ts";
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

// ------------------------------------------------------------------ web research

test("web: only https on the default port to public addresses; deny list; html to text", async () => {
	const { privateAddress, toText, urlProblem } = await import("../extensions/lib/web.ts");
	for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.18", "100.64.100.83", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1", "0.0.0.0"]) {
		assert.ok(privateAddress(ip), ip);
	}
	for (const ip of ["8.8.8.8", "151.101.1.69", "2606:4700::1111"]) assert.ok(!privateAddress(ip), ip);
	assert.equal(urlProblem("https://docs.python.org/3/library/decimal.html"), null);
	assert.match(urlProblem("http://docs.python.org/") ?? "", /only https/);
	assert.match(urlProblem("https://127.0.0.1/admin") ?? "", /private/);
	assert.match(urlProblem("https://batcomputer.tail1234.ts.net/") ?? "", /local name/);
	assert.match(urlProblem("https://user:pw@example.com/") ?? "", /credentials/);
	assert.match(urlProblem("https://example.com:8443/") ?? "", /default port/);
	assert.match(urlProblem("https://github.com/apache/iceberg-python/pull/4704", ["github.com/apache/iceberg-python"]) ?? "", /blocked for this run/);
	assert.equal(toText("<html><script>x()</script><p>Hello&nbsp;<b>world</b> &amp; &#169;</p></html>"), "Hello world & ©");
});

test("research: search, a fresh-context answer with sources; denied results never shown; off headless unless allowed", async (t) => {
	const { createServer } = await import("node:http");
	const queries: string[] = [];
	const server = createServer((req, res) => {
		queries.push(new URL(req.url ?? "", "http://x").searchParams.get("q") ?? "");
		res.setHeader("content-type", "application/json");
		res.end(
			JSON.stringify({
				results: [
					{ title: "decimal docs", url: "https://docs.invalid/decimal", content: "Decimal exponents may be positive" },
					{ title: "the fix", url: "https://github.com/apache/iceberg-python/pull/4285", content: "the answer" },
				],
			}),
		);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	t.after(() => server.close());
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const { session, faux, events } = await harness(t, { env: { PI_MICRO_SEARCH_URL: base, PI_MICRO_WEB: "1", PI_MICRO_WEB_DENY: "github.com/apache/iceberg-python" } });
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("research", { question: "What does a negative scale mean for a Python Decimal?", query: "python decimal negative exponent scale" })),
		step(() => say("A negative scale means trailing zeros: Decimal('1E+2') (https://docs.invalid/decimal).")),
		step(() => say("Noted.")),
	]);
	await session.prompt("How do negative-scale decimals work in this codebase?");
	await session.agent.waitForIdle();
	assert.deepEqual(queries, ["python decimal negative exponent scale"]);
	assert.match(views[1], /untrusted web text[\s\S]*QUESTION: What does a negative scale mean[\s\S]*docs\.invalid\/decimal/);
	assert.doesNotMatch(views[1], /iceberg-python\/pull/, "a denied result never reaches the model");
	assert.match(views[2], /Decimal\('1E\+2'\)[\s\S]*Sources:\n- decimal docs https:\/\/docs\.invalid\/decimal\n\(research: answered in a fresh context from 0 page\(s\)/);
	const ev = events().find((e) => e.event === "research");
	assert.deepEqual(ev.results, ["https://docs.invalid/decimal"], "every URL shown is logged");
	assert.equal(ev.failed.length, 1, "the page that failed to load is logged too");
});

test("research is off in a headless run unless PI_MICRO_WEB=1", async (t) => {
	const { session, faux } = await harness(t, { env: { PI_MICRO_SEARCH_URL: "http://127.0.0.1:9" } });
	const { views, step } = recorder();
	faux.setResponses([step(() => call("research", { question: "How do Python decimals handle exponents?", query: "python decimal exponent" })), step(() => say("ok"))]);
	await session.prompt("How do decimals work in this codebase?");
	await session.agent.waitForIdle();
	assert.match(views[1], /Web research is off in this run/);
});

// ------------------------------------------------------------------ claims (anti-hallucination)

test("claims: names a change introduces are imported in the sandbox; missing ones come back with close matches; old problems are not blamed", async (t) => {
	const { session, faux, cwd, events } = await harness(t, { env: { PI_MICRO_OFF: "gates" } });
	writeFileSync(join(cwd, "old.py"), "import nosuchmodule_xyz\n\ndef f():\n    return 1\n");
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("write", { path: "new.py", content: "import os\nfrom json import dumpz\n\ndef g(p):\n    return os.path.joinx(p, 'a')\n" })),
		step(() => call("read", { path: "old.py" })),
		step(() => call("edit", { path: "old.py", edits: [{ oldText: "return 1", newText: "return 2" }] })),
		step(() => say("done")),
	]);
	await session.prompt("Write new.py and adjust old.py please");
	await session.agent.waitForIdle();
	assert.match(views[1], /\[pi-micro claims\] new\.py uses names that do not exist/);
	assert.match(views[1], /line 2: from json import dumpz: json has no dumpz \(did you mean dump or dumps\?\)/);
	assert.match(views[1], /line 5: os\.path\.joinx: posixpath has no joinx \(did you mean join\?\)/);
	assert.doesNotMatch(views[3], /pi-micro claims/, "the module that was already missing is not blamed on this edit");
	assert.equal(events().filter((e) => e.event === "claims_refs").length, 1);
});

test("claims: a test written first may name project code that is not written yet; library names still count", async () => {
	const { missingRefs } = await import("../extensions/lib/claims.ts");
	const { spawnSync } = await import("node:child_process");
	const exec = async (argv: string[], cwd: string) => {
		const r = spawnSync(argv[0], argv.slice(1), { cwd });
		return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
	};
	const ws = mkdtempSync(join(tmpdir(), "pim-tdd-"));
	writeFileSync(join(ws, "shop.py"), "def add(item):\n    return [item]\n");
	const test = "import json\nfrom shop import add, remove\nimport shopsync\n\ndef test_remove():\n    assert remove(add('a'), 'a') == []\n    json.dumpz({})\n";
	writeFileSync(join(ws, "test_shop.py"), test);
	writeFileSync(join(ws, "app.py"), test.replace("json.dumpz({})", "pass"));
	const inTest = await missingRefs(exec as never, ws, join(ws, "test_shop.py"), "", true);
	assert.deepEqual(inTest, ["line 7: json.dumpz: json has no dumpz (did you mean dump or dumps?)"]);
	const inCode = await missingRefs(exec as never, ws, join(ws, "app.py"), "", false);
	assert.deepEqual(inCode, ["line 2: from shop import remove: shop has no remove", "line 3: import shopsync: no module named shopsync"]);
});

test("claims: citations that do not exist are found; URLs outside the sources are found", async () => {
	const { badCitations, unsourcedUrls } = await import("../extensions/lib/claims.ts");
	const ws = mkdtempSync(join(tmpdir(), "pim-cite-"));
	mkdirSync(join(ws, "tests"));
	writeFileSync(join(ws, "calc.py"), "def add(a, b):\n    return a + b\n");
	writeFileSync(join(ws, "tests", "test_calc.py"), "def test_add():\n    assert True\n");
	assert.deepEqual(badCitations(ws, "C1: calc.py:2, proven by tests/test_calc.py::test_add and test_add."), []);
	assert.deepEqual(badCitations(ws, "C1: calc.py:40; tests/test_calc.py::test_sub; src/nothing.py; test_negative_numbers"), [
		"calc.py:40 is past the end of the file (3 lines)",
		"tests/test_calc.py has no test_sub",
		"src/nothing.py does not exist",
		"no test file contains test_sub",
		"no test file contains test_negative_numbers",
	]);
	assert.deepEqual(badCitations(ws, "```\nmade_up.py:9 test_fake_thing\n```"), [], "code blocks are not claims");
	assert.deepEqual(unsourcedUrls("see https://a.dev/x. and https://b.dev/y", ["https://a.dev/x"]), ["https://b.dev/y"]);
});

test("claims (headless): a REVIEW answer that cites a missing test or line is sent back once", async (t) => {
	const { session, faux, cwd } = await harness(t, {
		check: async (_c, dir) => (readFileSync(join(dir, "calc.py"), "utf8").includes("a + b") ? summarize(0, "1 passed", 1) : summarize(1, "assert add(1, 2) == 3\n1 failed", 1)),
	});
	mkdirSync(join(cwd, "tests"));
	writeFileSync(join(cwd, "tests", "test_calc.py"), "from calc import add\ndef test_add(): assert add(1, 2) == 3\n");
	writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a - b\n");
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["fix add"] })),
		step(() => call("read", { path: "calc.py" })),
		step(() => call("edit", { path: "calc.py", edits: [{ oldText: "a - b", newText: "a + b" }] })),
		step(() => say("C1: calc.py:12, proven by test_add_negative.")),
		step(() => say("C1: calc.py:2, proven by tests/test_calc.py::test_add.")),
	]);
	await session.prompt("The test in tests/test_calc.py fails. Fix calc.py");
	await session.agent.waitForIdle();
	assert.match(views[5], /\[pi-micro claims\] Your answer cites what does not exist[\s\S]*calc\.py:12 is past the end[\s\S]*no test file contains test_add_negative/);
	assert.equal(faux.getPendingResponseCount(), 0);
});

test("claims: output an answer shows is replayed on a copy; invented output is named, the user's files are untouched", async () => {
	const { shownRuns, wrongOutputs } = await import("../extensions/lib/claims.ts");
	const { hostExec } = await import("./helpers.ts");
	const ws = mkdtempSync(join(tmpdir(), "pim-shown-"));
	writeFileSync(join(ws, "split.py"), "import sys\nt, n, p = float(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3])\nprint(f'Each pays {t * (1 + p / 100) / n:.2f}')\n");
	writeFileSync(join(ws, "shop.py"), "import sys\nopen('list.txt', 'a').write(sys.argv[2] + '\\n') if sys.argv[1] == 'add' else print(open('list.txt').read().strip())\n");
	const reply = [
		"Try it:",
		"```bash\n$ python3 split.py 120 4 15\nEach pays 30.00\n$ python3 split.py 100 4 20\nEach pays 30.00\n```",
		"```\n$ python3 shop.py add milk\n$ python3 shop.py list\nmilk\n$ cat list.txt | wc -l\n1\n```",
	].join("\n");
	const runs = shownRuns(reply);
	assert.deepEqual(runs.map((r) => r.cmd), ["python3 split.py 120 4 15", "python3 split.py 100 4 20", "python3 shop.py add milk", "python3 shop.py list"], "pipes are not replayed");
	assert.deepEqual(await wrongOutputs(hostExec(), ws, runs), ["`python3 split.py 120 4 15` prints «Each pays 34.50», not «Each pays 30.00»"]);
	assert.ok(!existsSync(join(ws, "list.txt")), "replayed on a copy: the shown `add milk` did not touch the workspace");
	assert.deepEqual(await wrongOutputs(hostExec(), ws, shownRuns("No commands here.")), []);
});

test("claims (headless): a REVIEW answer showing output the program does not print is sent back", async (t) => {
	const { session, faux, cwd } = await harness(t, {
		check: async (_c, dir) => (readFileSync(join(dir, "calc.py"), "utf8").includes("a + b") ? summarize(0, "1 passed", 1) : summarize(1, "assert add(1, 2) == 3\n1 failed", 1)),
	});
	mkdirSync(join(cwd, "tests"));
	writeFileSync(join(cwd, "tests", "test_calc.py"), "from calc import add\ndef test_add(): assert add(1, 2) == 3\n");
	writeFileSync(join(cwd, "calc.py"), "import sys\ndef add(a, b):\n    return a - b\nif __name__ == '__main__': print(add(int(sys.argv[1]), int(sys.argv[2])))\n");
	const { views, step } = recorder();
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["fix add"] })),
		step(() => call("read", { path: "calc.py" })),
		step(() => call("edit", { path: "calc.py", edits: [{ oldText: "a - b", newText: "a + b" }] })),
		step(() => say("Fixed. C1: calc.py:3, proven by tests/test_calc.py::test_add.\n```\n$ python3 calc.py 2 2\n5\n```")),
		step(() => say("Fixed. C1: calc.py:3, proven by tests/test_calc.py::test_add.\n```\n$ python3 calc.py 2 2\n4\n```")),
	]);
	await session.prompt("The test in tests/test_calc.py fails. Fix calc.py");
	await session.agent.waitForIdle();
	assert.match(views[5], /\[pi-micro claims\] Your answer shows output the program does not print[\s\S]*`python3 calc\.py 2 2` prints «4», not «5»/);
	assert.equal(faux.getPendingResponseCount(), 0);
});

test("rollback: a failure the environment causes (a warning made an error, in unchanged code) never rolls the code back (seen live: iceberg-4355)", async (t) => {
	const warned = summarize(1, ["E           UserWarning: Falling back to pure Python Avro decoder, missing Cython implementation", "", "pyiceberg/avro/decoder.py:181: UserWarning", "1 failed in 0.01s"].join("\n"), 1);
	const { session, faux, cwd, events } = await harness(t, { check: async () => warned });
	writeFileSync(join(cwd, "pyproject.toml"), '[tool.pytest.ini_options]\nfilterwarnings = ["error"]\n');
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
		swap("a / b", "a ** b"),
		swap("a ** b", "a % b"),
		swap("a % b", "a + b"),
		step(() => call("agenda", { op: "block", note: "the environment warns" })),
		step(() => say("NOT DONE: the check fails on an environment warning.")),
	]);
	await session.prompt("The test in tests/test_calc.py fails. Fix calc.py");
	await session.agent.waitForIdle();
	assert.equal(events().filter((e) => e.event === "rollback").length, 0, "no rollback for the environment's failure");
	assert.match(views[4], /This failure is a warning, not a bug in your code: «UserWarning: Falling back to pure Python Avro decoder[^»]*» \(raised at pyiceberg\/avro\/decoder\.py:181[\s\S]*@pytest\.mark\.filterwarnings\("ignore:Falling back to pure Python Avro decoder, missing/);
	assert.ok(readFileSync(join(cwd, "calc.py"), "utf8").includes("a + b"), "the last change stays");
});

test("rollback: a check that cannot import the project's own code never rolls the code back (seen live: iceberg-4748)", async (t) => {
	const noOwn = summarize(1, ["Traceback (most recent call last):", '  File "tests/test_calc.py", line 1, in <module>', "    from calc import add", "ModuleNotFoundError: No module named 'calc'"].join("\n"), 1);
	const { session, faux, cwd, events } = await harness(t, { check: async () => noOwn });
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
		swap("a / b", "a ** b"),
		swap("a ** b", "a % b"),
		swap("a % b", "a + b"),
		step(() => call("agenda", { op: "block", note: "the check cannot import calc" })),
		step(() => say("NOT DONE: the check cannot import calc.")),
	]);
	await session.prompt("The test in tests/test_calc.py fails. Fix calc.py");
	await session.agent.waitForIdle();
	assert.equal(events().filter((e) => e.event === "rollback").length, 0, "no rollback: the code is not what fails");
	assert.match(views[4], /This failure comes from how the check runs, not from your code: Python cannot import «calc», which is this project's own code \(calc\.py\)/);
	assert.ok(readFileSync(join(cwd, "calc.py"), "utf8").includes("a + b"), "the last change stays");
});

test("research: the address check answers the way Node asked, one address or all of them (seen live: every fetch failed)", async () => {
	const { safeLookup } = await import("../extensions/lib/web.ts");
	const ask = (host: string, all: boolean) => new Promise<unknown[]>((done) => safeLookup(host, { all }, (err, a, f) => done([err?.message ?? null, a, f])));
	assert.deepEqual(await ask("8.8.8.8", true), [null, [{ address: "8.8.8.8", family: 4 }], undefined]);
	assert.deepEqual(await ask("8.8.8.8", false), [null, "8.8.8.8", 4]);
	assert.match(String((await ask("127.0.0.1", true))[0]), /private address/);
	assert.match(String((await ask("localhost", false))[0]), /private address/);
});

test("mutants: only the lines the work changed get planted bugs (code review)", async () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-mut-"));
	writeFileSync(join(ws, "grade.py"), "def grade(n):\n    if n >= 50:\n        return True\n    return n < 0\n");
	const tried: string[] = [];
	const run = async (_c: string, dir: string) => (tried.push(readFileSync(join(dir, "grade.py"), "utf8")), summarize(1, "1 failed", 1));
	const diff = "diff --git a/grade.py b/grade.py\n--- a/grade.py\n+++ b/grade.py\n@@ -4 +4 @@ def grade(n):\n-    return False\n+    return n < 0\n";
	assert.deepEqual([...(changedLines(diff).get("grade.py") ?? [])], [4]);
	assert.deepEqual([...(changedLines("+++ b/a.py\n@@ -3,0 +4,2 @@\n+x\n+y\n@@ -9 +10,0 @@\n-z\n").get("a.py") ?? [])], [4, 5], "added lines; a deletion adds none");
	const r = await survivors(run, ws, "pytest", [join(ws, "grade.py")], 5, 1000, changedLines(diff));
	assert.equal(r.tried, 1);
	assert.match(tried[0], /return n <= 0/, "the one mutant is on the changed line");
});
