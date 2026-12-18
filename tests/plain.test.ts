/** Plain words for the user (jargon meter, side chat), the finish audit, and where failures are. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { cannotIn, guardOf, hedgeIn, rewordedErrors, ripples, unfinished } from "../extensions/lib/finish.ts";
import { JARGON_MAX, jargonShare, jargonWords, sideChat, swapJargon, TEACH } from "../extensions/lib/plain.ts";
import { envProblem, frames, importProblem, warningAsError, whereBlock } from "../extensions/lib/trace.ts";
import { call, fakeUI, harness, say, seen } from "./helpers.ts";

test("jargon meter: code-shaped and technical words count; everyday words, numbers and money do not", () => {
	assert.deepEqual(jargonWords("So, when you type a date it doesn't know, it shows a friendly message instead of stopping. e.g. $5, 3.5 kg, and/or, NOT now."), []);
	assert.deepEqual(jargonWords("Call parse_date() in utils.py via the REST API; pass --strict and a JSON payload to fetchData."), [
		"parse_date(",
		"utils.py",
		"REST",
		"API",
		"--strict",
		"JSON",
		"payload",
		"fetchData",
	]);
	assert.ok(jargonShare("So, your list is kept in a simple file next to the program.") <= JARGON_MAX);
	assert.equal(swapJargon("The API returns JSON with a timeout"), "The connection returns data file with a time limit");
});

function scripted(replies: { question?: string[]; translate?: string[]; teach?: string[] }) {
	const prompts: string[] = [];
	const llm = async (p: string) => {
		prompts.push(p);
		const kind = /DECISION:/.test(p) ? "translate" : /Start with "So,"/.test(p) ? "teach" : "question";
		return replies[kind]?.shift() ?? "";
	};
	return { llm, prompts };
}

test("side chat: a plain question whose options map one to one to the technical ones; a pick needs no translation", async () => {
	const { llm, prompts } = scripted({ question: ["Q: Where should your to-do list be kept?\n1: In a simple file next to the program\n2: In a small database"] });
	const shown: string[] = [];
	const ui = { select: async (title: string, options: string[]) => (shown.push(`${title} | ${options.join(" / ")}`), options[1]), input: async () => "" };
	const out = await sideChat(llm, ui, { question: "Persist tasks to tasks.json or sqlite?", options: ["tasks.json in the cwd", "sqlite via the sqlite3 module"] }, "a todo app");
	assert.equal(out.decision, "sqlite via the sqlite3 module");
	assert.equal(out.confirmed, true);
	assert.equal(prompts.length, 1);
	assert.equal(shown[0], "Where should your to-do list be kept? | In a simple file next to the program / In a small database / I'm not sure: you choose / Something else: I'll explain / I don't understand the question");
	assert.ok(out.share <= JARGON_MAX);
});

test("side chat: a rewrite that is still technical is redone, naming the words to avoid", async () => {
	const { llm, prompts } = scripted({
		question: ["Q: Should the CLI write JSON to stdout?\n1: Yes, JSON\n2: No, plain text", "Q: Should the program show its results as plain sentences or as a data file?\n1: As a data file\n2: As plain sentences"],
	});
	const out = await sideChat(llm, { select: async (_t, o) => o[0], input: async () => "" }, { question: "Emit JSON on stdout?", options: ["json", "plain text"] }, "a report tool");
	assert.equal(prompts.length, 2);
	assert.match(prompts[1], /do not use them: CLI, JSON, stdout/);
	assert.equal(out.decision, "json");
	assert.ok(out.share <= JARGON_MAX);
});

test("side chat: own words are translated, what is still open is asked, and the teach-back is written from the decision alone", async () => {
	const { llm, prompts } = scripted({
		question: ["Q: What should happen to finished tasks?\n1: Delete them\n2: Keep them, marked as done", "Q: Should finished tasks stay forever?"],
		translate: [
			"DECISION: keep completed tasks with done=true\nOPEN: should completed tasks ever be purged automatically?",
			"DECISION: keep completed tasks with done=true; never purge\nOPEN: none",
			"DECISION: keep completed tasks with done=true; purge them 7 days after completion\nOPEN: none",
		],
		teach: ["So, finished tasks stay on your list, ticked off, forever.", "So, finished tasks stay ticked off for a week, then they go away."],
	});
	const picks: (string | undefined)[] = ["Something else: I'll explain", TEACH[1], TEACH[0]];
	const typed = ["keep them but show they're done", "yes, keep them", "remove them after a week"];
	const all = [...typed];
	const out = await sideChat(llm, { select: async () => picks.shift(), input: async () => typed.shift() }, { question: "Delete completed tasks or keep them with a done flag?", options: ["delete", "keep with done flag"] }, "a todo app");
	assert.equal(out.decision, "keep completed tasks with done=true; purge them 7 days after completion");
	assert.equal(out.confirmed, true);
	assert.equal(out.rounds, 3);
	assert.deepEqual(out.said, all);
	const teach = prompts.filter((p) => /Start with "So,"/.test(p));
	assert.equal(teach.length, 2);
	for (const p of teach) assert.doesNotMatch(p, /show they're done|remove them after a week/, "the teach-back never sees the user's words");
	assert.match(prompts.filter((p) => /DECISION:/.test(p))[2], /they said: «remove them after a week»/);
});

test("finish: stubs, TODOs, silenced errors, skipped and weakened tests are read off the diff", () => {
	const diff = [
		"diff --git a/app.py b/app.py",
		"--- a/app.py",
		"+++ b/app.py",
		"@@ -0,0 +10,6 @@",
		"+def total(items):",
		"+    pass",
		"+# TODO handle discounts",
		"+try:",
		"+    run()",
		"+except Exception: pass",
		"diff --git a/tests/test_app.py b/tests/test_app.py",
		"--- a/tests/test_app.py",
		"+++ b/tests/test_app.py",
		"@@ -3,2 +3,1 @@",
		"-    assert total([1]) == 1",
		"-    assert total([]) == 0",
		"+@pytest.mark.skip(reason='later')",
	].join("\n");
	assert.deepEqual(unfinished(diff), [
		"app.py:10 has an empty body: def total(items):",
		"app.py:12 leaves a TODO: # TODO handle discounts",
		"app.py:15 silences errors: except Exception: pass",
		"tests/test_app.py:3 skips a test: @pytest.mark.skip(reason='later')",
		"tests/test_app.py: 2 assertion(s) removed",
	]);
});

test("hedges and admissions are read off the model's words", () => {
	assert.equal(hedgeIn("I read the code. I'm not sure whether the total should include tax. I'll add it."), "I'm not sure whether the total should include tax.");
	assert.equal(hedgeIn("The tests pass and the total includes tax."), null);
	assert.equal(cannotIn("Done. I couldn't add the PDF export because no library is available."), "I couldn't add the PDF export because no library is available.");
	assert.equal(cannotIn("All 12 tests pass."), null);
});

test("where it fails: project frames innermost first with their source line; declared packages, commands and network are the environment", () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-trace-"));
	mkdirSync(join(ws, "shop"));
	mkdirSync(join(ws, "src/main/java/org/acme"), { recursive: true });
	writeFileSync(join(ws, "shop/cart.py"), "def total(items):\n    return sum(i.price for i in items) / len(items)\n");
	writeFileSync(join(ws, "src/main/java/org/acme/Cart.java"), "package org.acme;\nclass Cart {\n  int total() {\n    return 1 / 0;\n  }\n}\n");
	writeFileSync(join(ws, "requirements.txt"), "requests>=2\n");
	const py = `Traceback (most recent call last):\n  File "${ws}/tests/test_cart.py", line 5, in test_empty\n  File "${ws}/shop/cart.py", line 2, in total\n  File "/usr/lib/python3.12/statistics.py", line 9, in mean\nZeroDivisionError: division by zero`;
	assert.deepEqual(frames(py, ws), [{ file: "shop/cart.py", line: 2, fn: "total" }]);
	assert.equal(whereBlock(frames(py, ws), ws), "WHERE IT FAILS (from the error output, innermost first): shop/cart.py:2 in total: return sum(i.price for i in items) / len(items)");
	const java = "java.lang.ArithmeticException: / by zero\n\tat org.acme.Cart.total(Cart.java:4)\n\tat org.junit.Runner.run(Runner.java:10)";
	assert.deepEqual(frames(java, ws), [{ file: "src/main/java/org/acme/Cart.java", line: 4, fn: "total" }]);
	assert.match(envProblem("E   ModuleNotFoundError: No module named 'requests'", ws) ?? "", /«requests» is listed as a dependency but is not installed/);
	assert.equal(envProblem("E   ModuleNotFoundError: No module named 'shop2'", ws), null, "an undeclared module may be one still to write");
	assert.match(envProblem("bash: line 1: mvn: command not found", ws) ?? "", /«mvn» is not installed/);
});

test("ask (UI, plain words): the user sees an everyday question; the model gets the technical answer", async (t) => {
	const titles: string[] = [];
	const ui = fakeUI({ select: (title: unknown, options: unknown) => (titles.push(`${title} | ${(options as string[]).join(" / ")}`), (options as string[])[0]) });
	const { session, faux, events } = await harness(t, { ui, env: { PI_MICRO_OFF: "" } });
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("ask", { slot: "interface", question: "Should the CLI persist tasks to tasks.json or to sqlite?", options: ["tasks.json in the cwd", "an sqlite database"] })),
		say("Q: Where should your to-do list be kept?\n1: In a simple file next to the program\n2: In a small database"),
		step(() => say("ok")),
	]);
	await session.prompt("Build a small todo program please");
	await session.agent.waitForIdle();
	assert.match(titles[0], /^Where should your to-do list be kept\? \| In a simple file next to the program \/ In a small database \/ I'm not sure: you choose/);
	assert.match(views[1], /Answer \(interface\): tasks\.json in the cwd\. \(The user's own words: «In a simple file next to the program»\.\)/);
	assert.ok(events().some((e) => e.event === "ask_plain" && e.confirmed === true && e.jargon <= JARGON_MAX));
});

test("finish: a new error worded differently from an existing one for the same kind of case is flagged (seen on iceberg-4748)", () => {
	const file = [
		"def update_column(self, path):",
		"    if field.field_id in self._deletes:",
		'        raise ValueError(f"Cannot update a column that will be deleted: {name}")',
		"    if deleted_parent:",
		'        raise ValueError(f"Cannot update a column under a deleted parent: {path}")',
		"    if not default:",
		'        raise ValueError(f"Cannot update a column without a default value: {path}")',
		"    if again:",
		'        raise ValueError(f"Cannot update a column that will be deleted: {path}")',
	].join("\n");
	const diff = [
		"diff --git a/pyiceberg/schema.py b/pyiceberg/schema.py",
		"--- a/pyiceberg/schema.py",
		"+++ b/pyiceberg/schema.py",
		"@@ -3,0 +4,6 @@",
		"+    if deleted_parent:",
		'+        raise ValueError(f"Cannot update a column under a deleted parent: {path}")',
		"+    if not default:",
		'+        raise ValueError(f"Cannot update a column without a default value: {path}")',
		"+    if again:",
		'+        raise ValueError(f"Cannot update a column that will be deleted: {path}")',
	].join("\n");
	const out = rewordedErrors(diff, () => file);
	assert.equal(out.length, 1, out.join("\n"));
	assert.match(out[0], /^pyiceberg\/schema\.py:5 words an error differently from line 3[^«]*«Cannot update a column under a deleted parent: \{path\}» vs «Cannot update a column that will be deleted: \{name\}»/);
	const testDiff = diff.replaceAll("pyiceberg/schema.py", "tests/test_schema.py");
	assert.deepEqual(rewordedErrors(testDiff, () => file), [], "tests are not checked");
});

test("reworded errors: a near copy is flagged against the closest existing message (seen live: iceberg-4748, one word added)", () => {
	const file = [
		"def add_column(self, path):",
		'    raise ValueError(f"Cannot add to a column that will be deleted: {parent}")',
		"def update_column(self, path):",
		'    raise ValueError(f"Cannot update a column that will be deleted: {full_name}")',
		'    raise ValueError(f"Invalid value for start: {start}")',
		"    if ancestor_deleted:",
		'        raise ValueError(f"Cannot update to a column that will be deleted: {parent_path}")',
		'    raise ValueError(f"Invalid value for end: {end}")',
	].join("\n");
	const diff = [
		"diff --git a/pyiceberg/table/update/schema.py b/pyiceberg/table/update/schema.py",
		"--- a/pyiceberg/table/update/schema.py",
		"+++ b/pyiceberg/table/update/schema.py",
		"@@ -5,0 +6,3 @@",
		"+    if ancestor_deleted:",
		'+        raise ValueError(f"Cannot update to a column that will be deleted: {parent_path}")',
		'+    raise ValueError(f"Invalid value for end: {end}")',
	].join("\n");
	const out = rewordedErrors(diff, () => file);
	assert.equal(out.length, 1, `«end» beside «start» is a different case: ${out.join("\n")}`);
	assert.match(out[0], /schema\.py:7 words an error differently from line 4[^«]*«Cannot update to a column that will be deleted: \{parent_path\}» vs «Cannot update a column that will be deleted: \{full_name\}»/);
});

test("finish: a name the change stopped using that other lines still use is a ripple to check (seen live: iceberg-4525)", () => {
	const diff = [
		"diff --git a/pkg/sql.py b/pkg/sql.py",
		"--- a/pkg/sql.py",
		"+++ b/pkg/sql.py",
		"@@ -3,3 +3,4 @@ class Catalog:",
		"     def create(self, props):",
		"-        props = props if props else Props.NAMESPACE_MINIMAL_PROPERTIES",
		"+        props = dict(props)",
		"+        props[\"exists\"] = \"true\"",
		"         self.write(props)",
	].join("\n");
	const now = "class Catalog:\n    def create(self, props):\n        props = dict(props)\n        props[\"exists\"] = \"true\"\n        self.write(props)\n\n    def remove(self, keys):\n        for k, v in Props.NAMESPACE_MINIMAL_PROPERTIES.items():\n            self.insert(k, v)\n";
	const got = ripples(diff, (p) => (p === "pkg/sql.py" ? now : null));
	assert.equal(got.length, 1);
	assert.match(got[0], /^pkg\/sql\.py:8 still uses NAMESPACE_MINIMAL_PROPERTIES, which your change stopped using/);
	// Nothing left behind: no ripple.
	assert.deepEqual(ripples(diff, () => now.replace("Props.NAMESPACE_MINIMAL_PROPERTIES.items()", "{}.items()")), []);
});

const AVRO_WARNING = [
	"    def new_decoder(b: bytes) -> BinaryDecoder:",
	"        try:",
	"            from pyiceberg.avro.decoder_fast import CythonBinaryDecoder",
	"        except ModuleNotFoundError:",
	">           warnings.warn(\"Falling back to pure Python Avro decoder, missing Cython implementation\", stacklevel=2)",
	"E           UserWarning: Falling back to pure Python Avro decoder, missing Cython implementation",
	"",
	"pyiceberg/avro/decoder.py:181: UserWarning",
	"FAILED tests/test_reproduce_issue.py::test_rep - UserWarning: Falling back to pure Python Avro decoder",
].join("\n");

test("trace: a warning the settings make an error, raised from unchanged code, is the environment's (seen live: iceberg-4355)", () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-warn-"));
	writeFileSync(join(ws, "pyproject.toml"), '[tool.pytest.ini_options]\nfilterwarnings = [\n  "error",\n  "ignore:unclosed file:ResourceWarning",\n]\n');
	const w = warningAsError(AVRO_WARNING, ws, ["tests/test_reproduce_issue.py", "pyiceberg/table/metadata.py"]);
	assert.equal(w?.warning, "Falling back to pure Python Avro decoder, missing Cython implementation");
	assert.match(w?.text ?? "", /«UserWarning: Falling back[^»]*» \(raised at pyiceberg\/avro\/decoder\.py:181, which this work did not change\); the project's test settings turn every warning into an error/);
	assert.equal(warningAsError(AVRO_WARNING, ws, ["pyiceberg/avro/decoder.py"]), null, "its own change warns: a real problem");
	const plainWs = mkdtempSync(join(tmpdir(), "pim-warn-"));
	assert.equal(warningAsError(AVRO_WARNING, plainWs), null, "warnings are not errors here: something else failed");
	assert.ok(warningAsError(AVRO_WARNING, plainWs, [], "python -m pytest -W error -q"), "-W error on the command line");
});

test("trace: the project's own package not found is how the check runs, not a missing dependency (seen live: iceberg-4748)", () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-own-"));
	writeFileSync(join(ws, "pyproject.toml"), '[project]\nname = "pyiceberg"\ndependencies = ["requests"]\n');
	mkdirSync(join(ws, "pyiceberg"));
	writeFileSync(join(ws, "pyiceberg", "__init__.py"), "");
	const out = "E   ModuleNotFoundError: No module named 'pyiceberg'";
	assert.equal(envProblem(out, ws), null, "not the environment's: the package is right here");
	assert.match(importProblem(out, ws) ?? "", /^Python cannot import «pyiceberg», which is this project's own code \(pyiceberg\/\): the command runs a file as a plain script/);
	assert.equal(importProblem("E   ModuleNotFoundError: No module named 'pyiceberg.table.newmod'", ws), null, "a submodule the code imports may be the code's mistake");
	assert.equal(importProblem("E   ModuleNotFoundError: No module named 'requests'", ws), null);
	assert.match(envProblem("E   ModuleNotFoundError: No module named 'requests'", ws) ?? "", /«requests» is listed as a dependency but is not installed/);
});

test("finish: a ripple says when its line runs: the enclosing branch and function (seen live: iceberg-4525)", () => {
	const py = ["def clear(props, removed):", "    if removed and not props:", "        # keeps the namespace visible", "        return dict(MARKER)", "    return props"];
	assert.equal(guardOf(py, 3), " (under `if removed and not props` at line 2, in clear)");
	assert.equal(guardOf(py, 4), " (in clear)");
	const ts = ["export function load(x: string) {", "\tif (!x) {", "\t\treturn DEFAULTS;", "\t}", "}"];
	assert.equal(guardOf(ts, 2), " (under `if (!x)` at line 2, in load)");
	const java = ["class A {", "    public static int size(List<String> xs) {", "        for (String x : xs) {", "            n += WEIGHT;", "        }"];
	assert.equal(guardOf(java, 3), " (under `for (String x : xs)` at line 3, in size)");
	assert.equal(guardOf(["TOP = 1", "USE = TOP"], 1), "", "top level: nothing to say");
});

test("environment: only a shell's own words mean a program is missing; an application's «not found» is the code's (code review)", () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-env-"));
	for (const line of ["Error: not found", "KeyError: not found", "user: not found", "E   LookupError: key: not found", "HTTP 404: not found"]) assert.equal(envProblem(line, ws), null, line);
	const missing: Array<[string, string]> = [
		["sh: 1: mvn: not found", "mvn"],
		["/bin/sh: 1: node: not found", "node"],
		["./run.sh: line 3: go: command not found", "go"],
		["bash: cargo: command not found", "cargo"],
		["zsh: command not found: gradle", "gradle"],
		["sh: ant: not found", "ant"],
		["/usr/bin/env: 'python': No such file or directory", "python"],
	];
	for (const [line, name] of missing) assert.match(envProblem(`collected 0 items\n${line}`, ws) ?? "", new RegExp(`«${name}» is not installed`), line);
});
