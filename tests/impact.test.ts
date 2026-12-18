// Blast radius (lib/impact.ts): what a change can affect, the existing tests it reaches, run by the harness, and the
// automatic lookups; the workspace's own vector index (lib/index.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { summarize } from "../extensions/lib/check.ts";
import { isTestPath } from "../extensions/lib/flow.ts";
import { baselineCommand, failuresIn, impactNote, impactOf, importedNames, importRoots, searchPattern, testCommandFor, testsByReach, touched } from "../extensions/lib/impact.ts";
import { buildIndex, embedChunks, indexPath, loadVectors, saveVectors, vectorsFile } from "../extensions/lib/index.ts";
import { call, harness, say, seen } from "./helpers.ts";

const CORE = "def base(x):\n    return x + 1\n\n\ndef mid(x):\n    return base(x) * 2\n\n\ndef top(x):\n    return mid(x) - 1\n";
const isTest = (p: string) => isTestPath(p);

function files(ws: string) {
	mkdirSync(join(ws, "pkg"), { recursive: true });
	mkdirSync(join(ws, "tests"), { recursive: true });
	writeFileSync(join(ws, "pkg/__init__.py"), "");
	writeFileSync(join(ws, "pkg/core.py"), CORE);
	writeFileSync(join(ws, "pkg/other.py"), "LIMIT = 3\n\n\ndef base(x):\n    return min(x, LIMIT)\n");
	writeFileSync(join(ws, "tests/test_top.py"), "from pkg.core import top\n\n\ndef test_top():\n    assert top(1) == 3\n");
	writeFileSync(join(ws, "tests/test_mod.py"), "import pkg.core\n\n\ndef test_import():\n    assert pkg.core\n");
	writeFileSync(join(ws, "pkg/use.py"), "from pkg.other import LIMIT\n\n\ndef cap(x):\n    return min(x, LIMIT)\n");
}

function git(ws: string, ...args: string[]): string {
	const r = spawnSync("git", args, { cwd: ws, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
	return r.stdout;
}

/** A project in git, then `change` applied: the change's -U0 diff and the index after it. */
function changed(change: (ws: string) => void) {
	const ws = mkdtempSync(join(tmpdir(), "pim-imp-"));
	files(ws);
	git(ws, "init", "-q");
	git(ws, "add", "-A");
	git(ws, "commit", "-qm", "base");
	change(ws);
	git(ws, "add", "-A");
	return { ws, diff: git(ws, "diff", "--cached", "-U0", "--no-color"), index: buildIndex(ws).index };
}

test("impact: a change's definitions come off the diff: the innermost one, a deletion, a removed definition, a top-level name; tests are not code", () => {
	const { diff, index } = changed((ws) => {
		writeFileSync(join(ws, "pkg/core.py"), CORE.replace("    return x + 1\n", "    y = x\n    return y + 1\n").replace("def top(x):\n    return mid(x) - 1\n", ""));
		writeFileSync(join(ws, "pkg/other.py"), "LIMIT = 4\n\n\ndef base(x):\n    return min(x, LIMIT)\n");
		writeFileSync(join(ws, "tests/test_top.py"), "def test_top():\n    assert True\n");
	});
	const got = touched(index, diff, isTest).map((t) => `${t.file}:${t.name}:${t.kind}`);
	assert.deepEqual(got.sort(), ["pkg/core.py:base:function", "pkg/core.py:top:removed", "pkg/other.py:LIMIT:name"].sort());	// A pure deletion (+5,0) sits between lines 5 and 6: inside mid.
	const ws = mkdtempSync(join(tmpdir(), "pim-imp-"));
	files(ws);
	const deletion = "diff --git a/pkg/core.py b/pkg/core.py\n--- a/pkg/core.py\n+++ b/pkg/core.py\n@@ -6 +5,0 @@ def mid(x):\n-    print(x)\n";
	assert.deepEqual(
		touched(buildIndex(ws).index, deletion, isTest).map((t) => t.name),
		["mid"],
	);
});

test("impact: callers, the tests that reach the change through two levels of callers, other implementations; the note says it once", () => {
	const { ws, diff, index } = changed((ws) => writeFileSync(join(ws, "pkg/core.py"), CORE.replace("x + 1", "x + 2")));
	const [i] = impactOf(ws, index, touched(index, diff, isTest), isTest);
	assert.deepEqual(
		i.callers.map((s) => `${s.in}@${s.file}:${s.line}`),
		["mid@pkg/core.py:6"],
	);
	assert.deepEqual([...i.tests].map(([f, r]) => `${f}:${[...r.names]}:${r.depth}`), ["tests/test_top.py:test_top:2"], "base <- mid <- top <- test_top; an import runs nothing");
	assert.deepEqual(i.siblings, ["base (pkg/other.py:4)"]);
	assert.deepEqual(testsByReach([i]), ["tests/test_top.py"]);
	const shown = new Map<string, string>();
	const note = impactNote([i], "python3 -m pytest -q tests/test_top.py", shown);
	assert.match(note, /• base \(pkg\/core\.py:1-2\): called from mid \(line 6\)/);
	assert.match(note, /Existing tests that reach it: tests\/test_top\.py \(test_top\)/);
	assert.match(note, /Same name elsewhere \(may need the same change\): base \(pkg\/other\.py:4\)/);
	assert.match(note, /Run them now[^\n]*`python3 -m pytest -q tests\/test_top\.py`/);
	const again = impactNote([i], "python3 -m pytest -q tests/test_top.py", shown);
	assert.match(again, /^\[pi-micro blast radius\] As shown before for base\. Run them now/, "an unchanged radius is one line");
});

test("impact: a top-level name's users are the definitions that read it; the line importing it runs nothing", () => {
	const { ws, diff, index } = changed((ws) => writeFileSync(join(ws, "pkg/other.py"), "LIMIT = 4\n\n\ndef base(x):\n    return min(x, LIMIT)\n"));
	const [i] = impactOf(ws, index, touched(index, diff, isTest), isTest);
	assert.equal(`${i.t.name}:${i.t.kind}`, "LIMIT:name");
	assert.deepEqual(i.callers.map((s) => `${s.in}@${s.file}:${s.line}`).sort(), ["base@pkg/other.py:5", "cap@pkg/use.py:5"]);
});

test("impact: code that does the same by meaning is named, by the vectors; the changed definition's own class is not", async (t) => {
	const { createServer } = await import("node:http");
	// A stub endpoint: top and peak do the same (one direction), everything else another.
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const input = JSON.parse(body).input as string[];
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ data: input.map((s, index) => ({ index, embedding: /return mid\(x\) - |def peak|def climb/.test(s) ? [1, 0.2] : [0, 1] })) }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	t.after(() => server.close());
	const { ws, diff, index } = changed((ws) => {
		writeFileSync(join(ws, "pkg/core.py"), CORE.replace("mid(x) - 1", "mid(x) - 2"));
		writeFileSync(join(ws, "pkg/hill.py"), "def peak(x):\n    return x * 3\n\n\nclass Hill:\n    def climb(self, x):\n        return x\n");
	});
	const env = { ...process.env, PI_MICRO_EMBED_CACHE: mkdtempSync(join(tmpdir(), "pim-emb-")) };
	assert.ok(await embedChunks(ws, index, `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, "m", undefined, env));
	const [i] = impactOf(ws, index, touched(index, diff, isTest).filter((x) => x.name === "top"), isTest);
	assert.deepEqual(i.similar, ["peak (pkg/hill.py:1)", "Hill.climb (pkg/hill.py:6)"]);
	assert.match(impactNote([i], undefined, new Map()), /\(the call map and the meaning index\)|\(the code index and the meaning index\)/);
	assert.match(impactNote([i], undefined, new Map()), /Similar code by meaning \(check it too\): peak \(pkg\/hill\.py:1\), Hill\.climb \(pkg\/hill\.py:6\)/);
});

test("impact: an import the change took out while the file still uses it is a change: its users in that file, and their tests", () => {
	const { ws, diff, index } = changed((ws) => {
		writeFileSync(join(ws, "pkg/retry.py"), "import random\nimport time\n\n\ndef backoff(n):\n    return n + random.uniform(0, 1)\n");
		writeFileSync(join(ws, "tests/test_retry.py"), "from pkg.retry import backoff\n\n\ndef test_backoff():\n    assert backoff(1) >= 1\n");
		git(ws, "add", "-A");
		git(ws, "commit", "-qm", "retry");
		writeFileSync(join(ws, "pkg/retry.py"), "import math\nimport time\n\n\ndef backoff(n):\n    return n + random.uniform(0, 1)\n");
		writeFileSync(join(ws, "pkg/other.py"), "import random\nLIMIT = 3\n\n\ndef base(x):\n    return min(x, LIMIT) + random.random()\n");
	});
	const list = touched(index, diff, isTest);
	assert.deepEqual(
		list.filter((t) => t.kind === "removed").map((t) => `${t.file}:${t.name}`),
		["pkg/retry.py:random"],
		"time stayed; math is new; other.py only added an import",
	);
	const [i] = impactOf(ws, index, list.filter((t) => t.kind === "removed"), isTest);
	assert.deepEqual(
		i.callers.map((s) => `${s.in}@${s.file}:${s.line}`),
		["backoff@pkg/retry.py:6"],
		"its own file's uses only, not other.py's",
	);
	assert.deepEqual([...i.tests.keys()], ["tests/test_retry.py"]);
	assert.match(impactNote([i], undefined, new Map()), /• random \(pkg\/retry\.py, removed\): REMOVED, still used by backoff \(pkg\/retry\.py:6\): those break/);
});

test("impact: test files that exercise more of the change come first, then the ones that reach it most directly", () => {
	const mk = (name: string, tests: [string, number, string[]][]) => ({
		t: { file: "pkg/core.py", name, kind: "function", line: 1, end: 2 },
		callers: [],
		tests: new Map(tests.map(([f, depth, names]) => [f, { names: new Set(names), depth }])),
		siblings: [],
		similar: [],
	});
	const ranked = testsByReach([
		mk("a", [
			["tests/c.py", 1, ["t1", "t2", "t3"]],
			["tests/b.py", 0, ["t4"]],
		]),
		mk("b", [["tests/a.py", 2, ["t5"]]]),
		mk("c", [["tests/a.py", 2, ["t6"]]]),
	]);
	assert.deepEqual(ranked, ["tests/a.py", "tests/b.py", "tests/c.py"]);
});

test("impact: the names an import binds", () => {
	assert.deepEqual(importedNames("import os.path"), ["os"]);
	assert.deepEqual(importedNames("from a.b import (c, d as e)  # x"), ["c", "e"]);
	assert.deepEqual(importedNames("import numpy as np"), ["np"]);
	assert.deepEqual(importedNames("import static org.junit.Assert.assertEquals;"), ["assertEquals"]);
	assert.deepEqual(importedNames("x = 1"), []);
});

test("impact: with no test calling into the change, the test files that import its file are named", () => {
	const { ws, diff, index } = changed((ws) => writeFileSync(join(ws, "pkg/core.py"), `${CORE}\n\ndef unused(x):\n    return x\n`));
	const [i] = impactOf(ws, index, touched(index, diff, isTest), isTest);
	assert.equal(i.t.name, "unused");
	assert.deepEqual([...i.tests.keys()].sort(), ["tests/test_mod.py", "tests/test_top.py"]);
	assert.match(impactNote([i], undefined, new Map()), /nothing else calls it/);
});

test("impact: the check made to run other tests: pytest files and ids replace the check's own; Maven gets -Dtest", () => {
	const py = "env -u PYTHONPATH .venv/bin/python -m pytest -q -p no:cacheprovider -W 'ignore:Falling back:UserWarning' tests/test_a.py::test_x -k foo";
	assert.equal(
		testCommandFor(py, ["tests/b.py", "tests/c.py::test_y[1]"]),
		"env -u PYTHONPATH .venv/bin/python -m pytest -q -p no:cacheprovider -W 'ignore:Falling back:UserWarning' tests/b.py 'tests/c.py::test_y[1]'",
	);
	assert.equal(testCommandFor("mvn -q test -Dtest=FooTest -o", ["src/test/java/org/x/BarTest.java", "BazTest#testA"]), "mvn -q test -Dtest=BarTest,BazTest#testA -o");
	assert.equal(testCommandFor("make test", ["a.test.ts"]), undefined);
	assert.equal(testCommandFor(py, []), undefined);
});

test("impact: failed tests are read off pytest's summary and Maven's report", () => {
	const out = "..F\nFAILED tests/test_a.py::test_x[1] - assert 1 == 2\nERROR tests/test_b.py::test_y\n1 failed, 1 error in 0.1s\n[ERROR]   FooTest.testBar:42 expected:<1> but was:<2>";
	assert.deepEqual(failuresIn(out), [
		{ id: "tests/test_a.py::test_x[1]", msg: "assert 1 == 2" },
		{ id: "tests/test_b.py::test_y", msg: "" },
		{ id: "FooTest#testBar", msg: "expected:<1> but was:<2>" },
	]);
});

test("impact: what a shell search looks for", () => {
	assert.equal(searchPattern('grep -rn "def update_spec" pyiceberg | head'), "update_spec");
	assert.equal(searchPattern("rg -n 'self\\.select\\(' -g '*.py'"), "select");
	assert.equal(searchPattern("git grep -n -e NAMESPACE_MINIMAL_PROPERTIES"), "NAMESPACE_MINIMAL_PROPERTIES");
	assert.equal(searchPattern('grep -rn -A3 "partition name" pyiceberg/'), "partition name");
	assert.equal(searchPattern("ls pyiceberg && cat setup.py"), "");
});

test("index: a workspace's vectors are saved signed next to its code index; an edited or foreign file is not loaded", () => {
	const dir = mkdtempSync(join(tmpdir(), "pim-vec-"));
	const file = vectorsFile(join(dir, "abc.json"));
	assert.equal(file, join(dir, "abc.vectors"));
	const env = { ...process.env, PI_MICRO_INDEX_DIR: dir };
	saveVectors(file, { aa: [0.5, -1, 2], bb: [1, 0, 0], odd: [1, 2] }, env);
	assert.deepEqual(loadVectors(file, env), { aa: [0.5, -1, 2], bb: [1, 0, 0] }, "the majority size only");
	assert.equal(loadVectors(file, { ...process.env, PI_MICRO_INDEX_DIR: mkdtempSync(join(tmpdir(), "pim-vec-")) }), undefined, "another machine's key");
	const buf = readFileSync(file);
	buf[buf.length - 1] ^= 1;
	writeFileSync(file, buf);
	assert.equal(loadVectors(file, env), undefined, "a changed value breaks the signature");
	assert.equal(loadVectors(join(dir, "missing.vectors"), env), undefined);
});

const BRIEF = { summary: "Make base add 2, as the user asked.", criteria: ["base adds 2", "the check passes"], check: "python3 -m pytest -q" };

test("blast radius in a session: every code change shows what it can affect; at review the harness runs the existing tests it reaches and keeps the work open while one it broke fails", async (t) => {
	const code = (dir: string) => readFileSync(join(dir, "pkg/core.py"), "utf8");
	const { session, faux, cwd, events, checks } = await harness(t, {
		check: async (command, dir) => {
			// tests/test_top.py::test_other fails before the change too: not this work's.
			const other = "FAILED tests/test_top.py::test_other - boom";
			if (command.includes("git archive")) return summarize(1, `${other}\n1 failed, 1 passed in 0.01s`, 1);
			if (command.includes("tests/test_top.py"))
				return code(dir).includes("x + 2") && !code(dir).includes("- 3")
					? summarize(1, `FAILED tests/test_top.py::test_top - assert 5 == 3\n${other}\n2 failed in 0.01s`, 1)
					: summarize(1, `${other}\n1 failed, 1 passed in 0.01s`, 1);
			return code(dir).includes("x + 2") ? summarize(0, "1 passed in 0.01s", 1) : summarize(1, "assert base(1) == 3\n1 failed in 0.01s", 1);
		},
	});
	files(cwd);
	// The project installed editable: the "before" run must import the copy's code, not this changed one.
	mkdirSync(join(cwd, ".venv/lib/python3.12/site-packages"), { recursive: true });
	writeFileSync(join(cwd, ".venv/lib/python3.12/site-packages/__editable__.pkg-0.1.pth"), `${cwd}\n`);
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("brief", BRIEF)),
		step(() => call("agenda", { op: "plan", items: ["base adds 2"] })),
		step(() => call("read", { path: "pkg/core.py" })),
		step(() => call("edit", { path: "pkg/core.py", edits: [{ oldText: "    return x + 1\n", newText: "    return x + 2\n" }] })),
		step(() => say("Done: base adds 2.")),
		step(() => call("edit", { path: "pkg/core.py", edits: [{ oldText: "    return mid(x) - 1\n", newText: "    return mid(x) - 3\n" }] })),
		step(() => say("Done: base adds 2, and top keeps its result.")),
	]);
	await session.prompt("Make base in pkg/core.py add 2 instead of 1");
	await session.agent.waitForIdle();
	assert.match(views[4], /\[pi-micro blast radius\] What your change can affect[^\n]*\n• base \(pkg\/core\.py:1-2\): called from mid \(line 6\)\nExisting tests that reach it: tests\/test_top\.py \(test_top\)/);
	assert.match(views[4], /1 existing test passed before your change and fails now \(the harness ran the tests your change reaches\): tests\/test_top\.py::test_top \(assert 5 == 3\)/);
	assert.match(views[5], /\[pi-micro\] Not done: 1 existing test passed before your change and fails now/, "the follow-up after the answer");
	assert.match(views[6], /• top \(pkg\/core\.py:9-10\): nothing else calls it/, "the fix's own radius");
	const runs = events().filter((e) => e.event === "regressions");
	assert.deepEqual(
		runs.map((e) => [e.failed, e.broken]),
		[
			[2, 1],
			[1, 0],
		],
	);
	assert.equal(checks.filter((c) => c.includes("git archive")).length, 1, "the baseline is run once, for the file with the failure");
	assert.match(checks.find((c) => c.includes("git archive")) ?? "", /cd "\$B" && PYTHONPATH="\$B\$\{PYTHONPATH:\+:\$PYTHONPATH\}" COLUMNS=250 python3 -m pytest -q tests\/test_top\.py$/, "the copy's own code first");
	assert.equal(faux.getPendingResponseCount(), 0);
});

test("blast radius in a session: an existing test file that does not finish here costs its own time once, and is not run again", async (t) => {
	const code = (dir: string) => readFileSync(join(dir, "pkg/core.py"), "utf8");
	const { session, faux, cwd, events, checks } = await harness(t, {
		check: async (command, dir) => {
			if (command.includes("tests/test_slow.py")) return summarize(null, "....", 90_000);
			if (command.includes("tests/test_top.py")) return summarize(0, "1 passed in 0.01s", 1);
			return code(dir).includes("x + 2") ? summarize(0, "1 passed in 0.01s", 1) : summarize(1, "assert base(1) == 3\n1 failed in 0.01s", 1);
		},
	});
	files(cwd);
	writeFileSync(join(cwd, "tests/test_slow.py"), "from pkg.core import mid\n\n\ndef test_mid():\n    assert mid(1) == 4\n");
	faux.setResponses([
		call("brief", BRIEF),
		call("agenda", { op: "plan", items: ["base adds 2"] }),
		call("write", { path: "pkg/extra.py", content: "def extra():\n    return 1\n" }),
		call("read", { path: "pkg/core.py" }),
		call("edit", { path: "pkg/core.py", edits: [{ oldText: "    return x + 1\n", newText: "    return x + 2\n" }] }),
		call("edit", { path: "pkg/core.py", edits: [{ oldText: "    return mid(x) - 1\n", newText: "    return mid(x) - 3\n" }] }),
		say("Done."),
	]);
	await session.prompt("Make base in pkg/core.py add 2 instead of 1");
	await session.agent.waitForIdle();
	assert.deepEqual(
		events()
			.filter((e) => e.event === "regressions")
			.map((e) => [e.files, e.slow]),
		[
			[2, 1],
			[1, 0],
		],
	);
	assert.equal(checks.filter((c) => c.includes("tests/test_slow.py")).length, 1);
	assert.equal(events().find((e) => e.event === "impact")?.defs, 0, "a new file has no users yet: no radius for it");
});

test("lookups in a session: a code search and the first read of a code file get the index's answer, once each", async (t) => {
	const { session, faux, cwd, events } = await harness(t);
	files(cwd);
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("bash", { command: 'grep -rn "def base" pkg' })),
		step(() => call("read", { path: "pkg/core.py" })),
		step(() => call("bash", { command: 'grep -rn "def base" .' })),
		step(() => say("top(1) is 3 because base adds 1 and mid doubles it.")),
	]);
	await session.prompt("Why does top(1) return 3 in this project?");
	await session.agent.waitForIdle();
	assert.match(views[1], /\[pi-micro index\] base is defined at pkg\/core\.py:1-2 function base; pkg\/other\.py:4-5 function base\ncalled from mid \(pkg\/core\.py:6\); tests that call it: none/);
	assert.match(views[2], /\[pi-micro index\] pkg\/core\.py is used by 0 files; tests that use it: tests\/test_(mod|top)\.py, tests\/test_(mod|top)\.py/);
	assert.ok((views[3].match(/base is defined at/g) ?? []).length <= 1, "the same search is not answered twice");
	assert.deepEqual(
		events()
			.filter((e) => e.event === "auto_lookup")
			.map((e) => e.kind),
		["search", "read"],
		"the second search of the same name: nothing new to say",
	);
});

test("index (headless): the workspace's own vector index is saved after a complete pass and covers every piece of code", async (t) => {
	const { createServer } = await import("node:http");
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const input = JSON.parse(body).input as string[];
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ data: input.map((s, index) => ({ index, embedding: [s.length % 7, 1, s.includes("mid") ? 1 : 0] })) }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	t.after(() => server.close());
	const env = { PI_MICRO_EMBED_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, PI_MICRO_EMBED_MODEL: "m", PI_MICRO_INDEX_DIR: mkdtempSync(join(tmpdir(), "pim-ixd-")) };
	const { session, faux, cwd, events } = await harness(t, { env });
	files(cwd);
	faux.setResponses([say("mid doubles what base returns.")]);
	await session.prompt("What does mid do with the value from base?");
	await session.agent.waitForIdle();
	const ev = events().find((e) => e.event === "index_vectors");
	assert.ok(ev?.ok && ev.coverage === 1 && ev.total === ev.vectors, `every piece has a vector: ${JSON.stringify(ev)}`);
	const saved = loadVectors(vectorsFile(indexPath(cwd, { ...process.env, ...env })), { ...process.env, ...env });
	assert.equal(Object.keys(saved ?? {}).length, ev?.total, "saved next to the code index");
});

test("baseline: the copy runs its own code, not the workspace's that an editable install points Python at (code review)", () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-edit-"));
	const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: ws, encoding: "utf8" });
	mkdirSync(join(ws, "src/pkg"), { recursive: true });
	writeFileSync(join(ws, "src/pkg/__init__.py"), "def f():\n    return 'before'\n");
	git("init", "-q");
	git("add", "-A");
	git("commit", "-qm", "base");
	const sha = git("rev-parse", "HEAD").stdout.trim();
	writeFileSync(join(ws, "src/pkg/__init__.py"), "def f():\n    return 'after'\n");
	assert.equal(spawnSync("python3", ["-m", "venv", "--without-pip", join(ws, ".venv")]).status, 0);
	const lib = readdirSync(join(ws, ".venv/lib")).find((d) => d.startsWith("python")) as string;
	const site = join(ws, ".venv/lib", lib, "site-packages");
	writeFileSync(join(site, "__editable__.pkg-1.0.pth"), `${join(ws, "src")}\n`);
	writeFileSync(join(site, "__editable___other_1_0_finder.py"), `MAPPING: dict[str, str] = {'other': '${join(ws, "lib/other")}'}\n`);
	writeFileSync(join(site, "vendor.pth"), "../../../../vendor\n/usr/lib/python3/dist-packages\nimport os\n");
	assert.deepEqual(importRoots(ws), ["src", "lib", "vendor"], "the workspace's own folders only, relative lines too");
	const run = (roots: string[]) =>
		spawnSync("bash", ["-c", baselineCommand(sha, `.venv/bin/python -c "import pkg; print(pkg.f())"`, [".venv"], roots)], { cwd: ws, encoding: "utf8" }).stdout.trim();
	assert.equal(run([]), "after", "without them the copy imports the changed workspace code");
	assert.equal(run(importRoots(ws)), "before");
});

test("impact: other runners: go test packages, Jest/Vitest/RSpec files, npm test passes them on, Gradle --tests, Maven -Dtest added", () => {
	assert.equal(testCommandFor("go test -count=1 ./... -run TestOld", ["pkg/add/add_test.go", "example.com/m/ok::TestFine", "root_test.go"]), "go test -count=1 ./pkg/add example.com/m/ok .");
	assert.equal(testCommandFor("go test -timeout 60s -v ./pkg/...", ["a/b_test.go"]), "go test -timeout 60s -v ./a");
	assert.equal(testCommandFor("npx jest --ci src/old.test.ts -t 'adds'", ["src/b.test.js::b › x", "src/c.test.js"]), "npx jest --ci src/b.test.js src/c.test.js");
	assert.equal(testCommandFor("npx vitest run", ["src/sum.test.ts::sum > adds"]), "npx vitest run src/sum.test.ts");
	assert.equal(testCommandFor("npm test", ["a.test.ts"]), "npm test -- a.test.ts");
	assert.equal(testCommandFor("npm test -- --ci", ["a.test.ts"]), "npm test -- --ci a.test.ts");
	assert.equal(testCommandFor("yarn test", ["a.test.ts"]), "yarn test a.test.ts");
	assert.equal(testCommandFor("bundle exec rspec spec/old_spec.rb", ["spec/calc_spec.rb::Calc adds"]), "bundle exec rspec spec/calc_spec.rb");
	assert.equal(testCommandFor("./gradlew test --tests OldTest -q", ["src/test/java/com/x/BarTest.java", "com.x.BazTest#testFoo"]), "./gradlew test -q --tests com.x.BarTest --tests com.x.BazTest.testFoo");
	assert.equal(testCommandFor("mvn -q test", ["src/test/java/org/x/BarTest.java"]), "mvn -q test -Dtest=BarTest -Dsurefire.failIfNoSpecifiedTests=false");
	for (const f of ["lib/calc_spec.rb", "pkg/add/add_test.go", "src/cart.spec.ts", "web/__tests__/cart.js"]) assert.ok(isTestPath(f), f);
});

test("impact: failed tests read off go test, Jest, Vitest, Gradle and RSpec output (go: real output)", () => {
	const go = [
		"# example.com/m/broken [example.com/m/broken.test]",
		"broken/b_test.go:5:28: undefined: undefinedThing",
		"FAIL\texample.com/m/broken [build failed]",
		"--- FAIL: TestAdd (0.00s)",
		"    add_test.go:7: got -1, want 3",
		"--- FAIL: TestTable (0.00s)",
		"    --- FAIL: TestTable/one (0.00s)",
		"        add_test.go:14: bad",
		"FAIL",
		"FAIL\texample.com/m/add\t0.001s",
		"ok  \texample.com/m/ok\t0.001s",
		"--- FAIL: TestPanics (0.00s)",
		"panic: assignment to entry in nil map [recovered]",
		"\tpanic: assignment to entry in nil map",
		"FAIL\texample.com/m/pan\t0.003s",
		"FAIL",
	].join("\n");
	assert.deepEqual(failuresIn(go), [
		{ id: "example.com/m/broken::[build failed]", msg: "broken/b_test.go:5:28: undefined: undefinedThing" },
		{ id: "example.com/m/add::TestAdd", msg: "add_test.go:7: got -1, want 3" },
		{ id: "example.com/m/add::TestTable", msg: "add_test.go:14: bad" },
		{ id: "example.com/m/pan::TestPanics", msg: "panic: assignment to entry in nil map [recovered]" },
	]);
	const jest = "PASS src/a.test.js\nFAIL src/b.test.js\n  ● b › x\n\n    expect(received).toBe(expected) // Object.is equality\n\n  ● Console\n\n    console.log\n\nTest Suites: 1 failed, 1 passed, 2 total";
	assert.deepEqual(failuresIn(jest), [{ id: "src/b.test.js::b › x", msg: "expect(received).toBe(expected) // Object.is equality" }]);
	const vitest = " ❯ src/sum.test.ts (2 tests | 1 failed) 5ms\n   × sum > adds 6ms\n\n FAIL  src/sum.test.ts > sum > adds\nAssertionError: expected 3 to be 4 // Object.is equality";
	assert.deepEqual(failuresIn(vitest), [{ id: "src/sum.test.ts::sum > adds", msg: "AssertionError: expected 3 to be 4 // Object.is equality" }]);
	const gradle = "> Task :test FAILED\n\ncom.x.BarTest > testFoo() FAILED\n    org.opentest4j.AssertionFailedError at BarTest.java:12\n\ncom.x.BarTest > param(int) > [1] 1 FAILED\n    java.lang.AssertionError at BarTest.java:20";
	assert.deepEqual(failuresIn(gradle), [
		{ id: "com.x.BarTest#testFoo", msg: "org.opentest4j.AssertionFailedError at BarTest.java:12" },
		{ id: "com.x.BarTest#param", msg: "java.lang.AssertionError at BarTest.java:20" },
	]);
	const rspec = "Failed examples:\n\nrspec ./spec/calc_spec.rb:4 # Calc adds two numbers\nrspec ./spec/calc_spec.rb[1:2] # Calc subtracts";
	assert.deepEqual(failuresIn(rspec).map((f) => f.id), ["spec/calc_spec.rb::Calc adds two numbers", "spec/calc_spec.rb::Calc subtracts"]);
	// The ids lead back to what to run: the package, the file, the class.
	assert.equal(testCommandFor("go test ./...", failuresIn(go).map((f) => f.id)), "go test example.com/m/broken example.com/m/add example.com/m/pan");
	assert.equal(testCommandFor("./gradlew test", failuresIn(gradle).map((f) => f.id)), "./gradlew test --tests com.x.BarTest.testFoo --tests com.x.BarTest.param");
});
