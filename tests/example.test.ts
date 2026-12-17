/** Live findings: the user's concrete example is asked before the plan; a plain rewrite keeps the numbers' meaning. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { factsKept, JARGON_MAX, parseQuestion, parseText, plainBrief, plainMessage, usageOf } from "../extensions/lib/plain.ts";
import { call, fakeUI, harness, say, seen } from "./helpers.ts";
import { PLAIN_READER } from "../extensions/pi-micro.ts";
import { summarize } from "../extensions/lib/check.ts";

test("plain rewrite: numbers keep their meaning (a 20% tip never becomes $20)", () => {
	const src = "python3 split.py 100 4 20 splits a $100 bill for 4 people with a 20% tip: Each pays 30.00";
	assert.ok(factsKept(src, "So, a $100 meal for 4 friends with a 20% tip: each pays 30.00."));
	assert.ok(!factsKept(src, "So, a $100 meal for 4 friends with a $20 tip."));
	assert.ok(!factsKept(src, "So, each of 5 friends pays."));
});

test("brief (UI, plain words): one example, then unusual situations in the user's words, then the plain confirmation", async (t) => {
	const inputs: string[] = [];
	const ui = fakeUI({
		input: (title: unknown) => {
			inputs.push(String(title));
			return /Show me how/.test(String(title)) ? "I type: python3 shop.py add milk, then python3 shop.py list shows milk" : "It just says: not on the list";
		},
		select: (_t: unknown, options: unknown) => (options as string[])[0],
	});
	const { session, faux, events } = await harness(t, { ui, env: { PI_MICRO_OFF: "" } });
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	const brief = { summary: "A shopping list program that keeps items in a file.", criteria: ["add stores an item", "list shows the items"], check: "python3 -m pytest -q" };
	const matched = { ...brief, criteria: ["`python3 shop.py add milk` then `python3 shop.py list` prints milk", "list shows items in order"] };
	faux.setResponses([
		step(() => call("brief", brief)),
		say("DECISION: shop.py CLI: `python3 shop.py add milk` stores milk; `python3 shop.py list` prints milk\nOPEN: none"),
		step(() => call("brief", matched)),
		say("CASE: What should happen if you take off something that is not on your list?"),
		say("CASE: `python3 shop.py remove tea` when tea is not on the list prints \"not on the list\""),
		step(() => call("brief", { ...matched, criteria: [...matched.criteria, "remove of a missing item prints \"not on the list\""] })),
		say("So, you type the word add and a thing to buy, and later you can see your whole list."),
		step(() => say("ok")),
	]);
	await session.prompt("I want a small program to keep my shopping list");
	await session.agent.waitForIdle();
	assert.match(inputs[0], /Show me how you would use it: for each thing you want to do/);
	assert.match(views[1], /the user showed how they will use it, in their words: «I type: python3 shop\.py add milk[\s\S]*In technical terms: shop\.py CLI[\s\S]*call brief again/);
	assert.match(inputs[1], /^What should happen if you take off something that is not on your list\?\n\(If it should show a message, tell me the exact words/);
	assert.match(views[2], /the user settled unusual situations, in their words:\n- «What should happen if you take off something[^»]*» -> «It just says: not on the list»\nIn technical terms:\n- `python3 shop\.py remove tea`[^\n]*"not on the list"\nAdd one criterion for each/);
	assert.match(views[3], /Brief confirmed by the user\.\nDECIDED BY THE USER:\n- done_when: an example of use and its result -> shop\.py CLI[\s\S]*- errors: an unusual situation -> `python3 shop\.py remove tea`/);
	assert.equal(inputs.length, 2, "each asked once per goal");
	assert.ok(events().some((e) => e.event === "example" && e.translated === true));
	assert.ok(events().some((e) => e.event === "cases" && e.asked === 1 && e.answered === 1 && e.criteria === 1));
});

test("plain summary: the commands to type are copied from the reply, tests left out", () => {
	const reply = "Done.\n\n```bash\n# default tip\npython3 split.py 100 5\n$ python3 split.py 100 5 20\npython3 -m pytest -q\n```\nAlso `python3 split.py 100 5` and `split.py` and `node x.js`.";
	assert.deepEqual(usageOf(reply), ["python3 split.py 100 5", "python3 split.py 100 5 20", "node x.js"]);
	assert.deepEqual(usageOf("I finished it."), []);
});

test("plain summary: a rewrite that opens by repeating the user's request loses that opening", () => {
	const goal = "My age calculator says I am 31 but I am 30. Can you fix it?";
	assert.equal(parseText("My age calculator says I am 31 but I am 30. Can you fix it?\n\nI have fixed this! It now checks the day.", goal), "I have fixed this! It now checks the day.");
	assert.equal(parseText("I have fixed your age calculator.", goal), "I have fixed your age calculator.");
	assert.equal(parseText(goal, goal), null);
});

test("brief: a check that only runs the program is refused (it passes whatever the program prints)", async () => {
	const { briefProblem } = await import("../extensions/lib/brief.ts");
	const crit = ["a", "b"];
	const sum = "A tool that splits a restaurant bill between friends.";
	assert.match(briefProblem(sum, crit, "python3 split.py 100 4 20") ?? "", /runs the program, not tests/);
	assert.match(briefProblem(sum, crit, "python3 shop.py list") ?? "", /runs the program, not tests/);
	for (const ok of ["python3 -m pytest -q", "bash test_split.sh", "npm test", "node --test", "cargo test", "mvn -q verify", "make check", "go test ./...", "tox -q"]) {
		assert.equal(briefProblem(sum, crit, ok), null, ok);
	}
	assert.equal(briefProblem(sum, crit, "python3 split.py 100 4 20", { programCheckOk: true }), null, "refused once, then it stands");
});

test("brief: the check refusal names the request's own test command (seen live: the generic one did not run there)", async () => {
	const { briefProblem, requestTestCommand } = await import("../extensions/lib/brief.ts");
	const request =
		"Fix `TableMetadata.specs_struct()` after `update_spec().remove_field(...)`.\n" +
		"Run tests with `env -u PYTHONPATH .venv/bin/python -m pytest -q tests/<file>.py`; the whole suite is slow.";
	const cmd = requestTestCommand(request);
	assert.equal(cmd, "env -u PYTHONPATH .venv/bin/python -m pytest -q tests/<file>.py", "spec in a code name is not a test command");
	assert.equal(requestTestCommand("Run `mvn -q -o test -Dtest=FooTest` after `StringUtils.abbreviate`"), "mvn -q -o test -Dtest=FooTest");
	assert.equal(requestTestCommand("No command here, only `foo()`."), undefined);
	const why = briefProblem("Fix the spec struct lookup for dropped columns.", ["a", "b"], ".venv/bin/python repro.py", { testCommand: cmd });
	assert.match(why ?? "", /the request gives `env -u PYTHONPATH \.venv\/bin\/python -m pytest -q tests\/<file>\.py`/);
	assert.match(why ?? "", /send the same brief again: it is accepted then/);
});

test("brief (headless): a check that runs the program is refused once, then the same brief is accepted (seen live: 35 minutes stuck)", async (t) => {
	const { session, faux } = await harness(t);
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	const brief = { summary: "Make the spec lookup survive a dropped partition column.", criteria: ["inspect works after the drop", "old tests pass"], check: ".venv/bin/python repro.py" };
	faux.setResponses([step(() => call("brief", brief)), step(() => call("brief", brief)), step(() => say("ok"))]);
	await session.prompt("inspect fails after dropping an old partition column. Run tests with `.venv/bin/python -m pytest -q tests/test_x.py`.");
	await session.agent.waitForIdle();
	assert.match(views[1], /Brief not accepted: check `\.venv\/bin\/python repro\.py` runs the program[^\n]*the request gives `\.venv\/bin\/python -m pytest -q tests\/test_x\.py`/);
	assert.match(views[2], /Brief recorded/);
});

test("plain brief: when no rewrite is usable the person sees their own request, never the technical summary", async () => {
	const goal = "Make me something that splits a restaurant bill between friends, with a tip.";
	const brief = { summary: "A Python CLI script named `split.py` that takes total bill, number of people, and tip percentage as command-line arguments.", criteria: ["a", "b"] };
	const replies = ["", "(Wait, the prompt says draft 2)", "So, for 7 friends and a $100 meal."];
	const r = await plainBrief(async () => replies.shift() ?? "", brief, goal, false);
	assert.equal(r.text, `So, I will make what you asked for: «${goal}». You will see it work before I call it done.`);
	assert.deepEqual(r.tries, ["empty", "meta", "facts", "fallback"]);
	assert.ok(r.share <= JARGON_MAX);
});

test("brief: criteria typed as one string with literal \\n between them are split (seen live: refused 10 times)", async (t) => {
	const { session, faux } = await harness(t);
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("brief", { summary: "A shopping list program that keeps items in a file.", criteria: "- `python3 shop.py add milk` stores milk\\n- `python3 shop.py list` prints milk", check: "python3 -m pytest -q" })),
		step(() => say("ok")),
	]);
	await session.prompt("I want a small program to keep my shopping list");
	await session.agent.waitForIdle();
	assert.match(views[1], /Brief recorded/);
	assert.doesNotMatch(views[1], /Brief not accepted/);
});

test("brief (headless): a comment-only command is refused with the next move, and inline-numbered criteria are accepted (seen live: 19-minute stall)", async (t) => {
	const { session, faux, events } = await harness(t);
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("bash", { command: "# I'll use the edit tool.\n" })),
		step(() => call("brief", { summary: "Fix the upper bound so it never returns a lone surrogate.", criteria: "1. `f(\"a\\ud7ffb\", 2)` returns 'a\\ue000'. 2. All existing tests pass.", check: "python3 -m pytest -q" })),
		step(() => say("ok")),
	]);
	await session.prompt("truncate_upper_bound_text_string can return a lone surrogate");
	await session.agent.waitForIdle();
	assert.match(views[1], /only comments, so it ran nothing[^\n]*You cannot edit yet: edit and write are switched off until your brief is accepted: call brief now[^\n]*UNDERSTAND: nobody can answer questions in this run[^\n]*call brief/);
	assert.match(views[2], /Brief recorded/);
	assert.ok(events().some((e) => e.event === "brief" && e.criteria === 2), "two criteria read from one numbered line");
});

test("plain question: word counts and quotes a rewrite leaves are removed (seen live)", () => {
	const raw = 'Q: "If you try to grab a number that is not on your list, what should happen?" (16 words)\n1. "Just do nothing and stay quiet." (6 words)\n2. Show a note saying it did not work. (8 words)';
	assert.deepEqual(parseQuestion(raw, 2), {
		question: "If you try to grab a number that is not on your list, what should happen?",
		options: ["Just do nothing and stay quiet.", "Show a note saying it did not work."],
	});
	assert.equal(parseText("So, it keeps your list on paper. (7 words)"), "So, it keeps your list on paper.");
	assert.deepEqual(parseQuestion('Q: When you say "each thing," what would you like to see? (12 words) - OK.\n1. Totals for groups, like food. (8 words) - OK.\n2. Every purchase. (2 words) - OK', 2), {
		question: 'When you say "each thing," what would you like to see?',
		options: ["Totals for groups, like food.", "Every purchase."],
	});
});

test("done (UI, plain words): once the work is reviewed, every call tells the model its reader does not program", async (t) => {
	const ui = fakeUI({ input: () => "", select: (_t: unknown, options: unknown) => (options as string[])[0] });
	const { session, faux, cwd } = await harness(t, {
		ui,
		env: { PI_MICRO_OFF: "mutants" },
		check: async (_c, dir) => (readFileSync(join(dir, "calc.py"), "utf8").includes("a + b") ? summarize(0, "1 passed", 1) : summarize(1, "assert add(1, 2) == 3\n1 failed", 1)),
	});
	mkdirSync(join(cwd, "tests"));
	writeFileSync(join(cwd, "tests", "test_calc.py"), "from calc import add\ndef test_add(): assert add(1, 2) == 3\n");
	writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a - b\n");
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("brief", { summary: "Fix add in calc.py so that the failing test passes again.", criteria: ["add returns the sum", "the check passes"], check: "python3 -m pytest -q" })),
		say("NONE"),
		say("So, I will fix the adding so that one plus two makes three again."),
		step(() => call("agenda", { op: "plan", items: ["fix add"] })),
		step(() => call("read", { path: "calc.py" })),
		step(() => call("edit", { path: "calc.py", edits: [{ oldText: "a - b", newText: "a + b" }] })),
		step(() => say("It adds correctly now.")),
		step(() => say("Yes, you can use it now.")),
	]);
	await session.prompt("My calculator adds wrong. Fix it");
	await session.agent.waitForIdle();
	await session.prompt("Is it ready?");
	await session.agent.waitForIdle();
	assert.ok(!views[4].includes(PLAIN_READER), "not while working or reviewing");
	assert.ok(views[5].includes(PLAIN_READER), "after the review");
	assert.equal(faux.getPendingResponseCount(), 0);
});

test("plain summary: the measured test result is given to the rewrite, above the model's own words", async () => {
	const prompts: string[] = [];
	await plainMessage(async (p) => (prompts.push(p), "Everything is finished and works."), "C1. `split.py:24` (test_split.py:4)", "split a bill", [], ["Every test of the work passes: it does what was agreed."]);
	assert.match(prompts[0], /Measured by the computer, and true whatever the message seems to say:\n- Every test of the work passes/);
});

test("an environment problem the run got past (a check command not found, then a check that passes) is not reported as open", async (t) => {
	const result = join(mkdtempSync(join(tmpdir(), "pim-env-")), "result.json");
	const { session, faux, cwd } = await harness(t, {
		env: { PI_MICRO_RESULT_FILE: result },
		check: async (c, dir) =>
			c.startsWith("pytest")
				? summarize(127, "bash: line 1: pytest: command not found", 1)
				: readFileSync(join(dir, "calc.py"), "utf8").includes("a + b")
					? summarize(0, "1 passed", 1)
					: summarize(1, "assert add(1, 2) == 3\n1 failed", 1),
	});
	mkdirSync(join(cwd, "tests"));
	writeFileSync(join(cwd, "tests", "test_calc.py"), "from calc import add\ndef test_add(): assert add(1, 2) == 3\n");
	writeFileSync(join(cwd, "calc.py"), "def add(a, b):\n    return a - b\n");
	const brief = { summary: "Fix add in calc.py so that the failing test passes again.", criteria: ["add returns the sum", "the check passes"] };
	faux.setResponses([
		call("brief", { ...brief, check: "pytest -q" }),
		call("brief", { ...brief, check: "python3 -m pytest -q" }),
		call("agenda", { op: "plan", items: ["fix add"] }),
		call("read", { path: "calc.py" }),
		call("edit", { path: "calc.py", edits: [{ oldText: "a - b", newText: "a + b" }] }),
		say("C1: calc.py:2, proven by tests/test_calc.py::test_add."),
	]);
	await session.prompt("The test in tests/test_calc.py fails. Fix calc.py");
	await session.agent.waitForIdle();
	const open: string[] = JSON.parse(readFileSync(result, "utf8")).open;
	assert.deepEqual(open.filter((o) => o.startsWith("environment")), []);
});

test("understand (headless): an edit written as text before the brief is not the end; the model is told how to unlock edit (seen live: iceberg-4382)", async (t) => {
	const { session, faux } = await harness(t);
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => say('```json\n{"edits": [{"oldText": "    return x", "newText": "    return y", "path": "a.py"}]}\n```')),
		step(() => call("brief", { summary: "Fix the conversion so a fractional string raises.", criteria: "- converting '1.5' to int raises ValueError", check: "python3 -m pytest -q" })),
		step(() => say("ok")),
	]);
	await session.prompt("Converting the string 1.5 to an integer type should raise, but it truncates");
	await session.agent.waitForIdle();
	assert.ok(views.length >= 2, "the run went on after the text edit");
	assert.match(views[1], /edit call written as text[^\n]*You cannot edit yet[^\n]*call brief now/);
});
