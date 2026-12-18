/** The code index: graph lookups, BM25 ranking, incremental rebuilds, optional vectors, and its use in a session. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { buildIndex, defsOf, embedCacheFile, embedChunks, enclosing, fileGraph, hitLine, indexPath, loadIndex, localize, makeLocal, noteParts, notesTodo, parseNotes, related, saveIndex, scipStale, searchIndex, stampOf, symbolsOf, usesOf, words } from "../extensions/lib/index.ts";
import type { Exec } from "../extensions/lib/checkpoint.ts";
import { runInSandbox } from "../extensions/lib/sandbox.ts";
import { readScip, runScip, symbolName, symbolsNamed } from "../extensions/lib/scip.ts";
import { call, harness, hostExec, say, seen, until } from "./helpers.ts";

const DOCKER = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

const JAVA = `package org.example;

public class MultilineStyle extends Base {
    private int depth;

    @Override
    public void appendDetail(StringBuffer buffer, String fieldName, Map<?, ?> map) {
        for (Map.Entry<?, ?> e : map.entrySet()) {
            buffer.append(e.getValue().toString());
        }
    }

    protected static <T> List<T> spacer(int n) {
        return null;
    }
}
`;

const PY = `import os
from .util import helper


class Schema:
    def select(self, names):
        return helper(names)

    def prune_columns(self, ids, keep_identifiers=True):
        if not keep_identifiers:
            return self.select(ids)
        return self


def truncate_upper_bound(value: str, width: int) -> str:
    """Truncate and bump the last code point."""
    return value[:width]
`;

function project() {
	const ws = mkdtempSync(join(tmpdir(), "pim-idx-"));
	mkdirSync(join(ws, "src/org/example"), { recursive: true });
	mkdirSync(join(ws, "pkg"));
	mkdirSync(join(ws, "tests"));
	writeFileSync(join(ws, "src/org/example/MultilineStyle.java"), JAVA);
	writeFileSync(join(ws, "pkg/schema.py"), PY);
	writeFileSync(join(ws, "pkg/util.py"), "def helper(x):\n    return x\n");
	writeFileSync(join(ws, "tests/test_schema.py"), "from pkg.schema import Schema\n\ndef test_prune():\n    assert Schema().prune_columns([1]) is not None\n");
	return ws;
}

test("index: definitions with line ranges, nesting, Java generics and annotations", () => {
	assert.deepEqual(
		symbolsOf(JAVA, "X.java").map((s) => [s.kind, s.parent ?? "", s.name, s.line, s.end]),
		[
			["class", "", "MultilineStyle", 3, 16],
			["method", "MultilineStyle", "appendDetail", 7, 11],
			["method", "MultilineStyle", "spacer", 13, 15],
		],
	);
	assert.deepEqual(
		symbolsOf(PY, "x.py").map((s) => [s.kind, s.parent ?? "", s.name, s.line, s.end]),
		[
			["class", "", "Schema", 5, 12],
			["method", "Schema", "select", 6, 7],
			["method", "Schema", "prune_columns", 9, 12],
			["function", "", "truncate_upper_bound", 15, 17],
		],
	);
	assert.deepEqual(words("appendDetail noNull_elements HTTPServer"), ["append", "detail", "no", "null", "elements", "http", "server"]);
});

test("index: BM25 finds the method an issue describes; graph lookups answer def, refs, callers and tests", () => {
	const ws = project();
	const { index } = buildIndex(ws);
	const top = searchIndex(ws, index, "appendDetail throws NullPointerException for map entries with null values", 3);
	assert.equal(top[0].name, "MultilineStyle.appendDetail");
	assert.equal(searchIndex(ws, index, "prune columns keeps identifier fields", 1)[0].name, "Schema.prune_columns");
	assert.deepEqual(defsOf(index, "Schema.select").map((h) => `${h.file}:${h.line}`), ["pkg/schema.py:6"]);
	assert.deepEqual(usesOf(ws, index, "select", true), ["pkg/schema.py:11: return self.select(ids)"]);
	assert.equal(enclosing(index, "pkg/schema.py", 11), "Schema.prune_columns");
	assert.deepEqual(usesOf(ws, index, "prune_columns", false, "tests"), ["tests/test_schema.py:4: assert Schema().prune_columns([1]) is not None"]);
	assert.match(localize(ws, index, "Truncating a string upper bound produces a lone surrogate"), /\[pi-micro index\] Code most related to the request.*pkg\/schema\.py:15-17 function truncate_upper_bound/);
});

test("index: a rebuild re-reads only changed files", () => {
	const ws = project();
	const first = buildIndex(ws);
	assert.equal(first.changed, 4);
	assert.equal(buildIndex(ws, first.index).changed, 0);
	writeFileSync(join(ws, "pkg/util.py"), "def helper(x):\n    return x\n\ndef other():\n    pass\n");
	utimesSync(join(ws, "pkg/util.py"), new Date(), new Date(Date.now() + 5000));
	const third = buildIndex(ws, first.index);
	assert.equal(third.changed, 1);
	assert.deepEqual(defsOf(third.index, "other").map((h) => h.file), ["pkg/util.py"]);
});

test("index: with an embeddings endpoint, vectors are cached by content and fused with BM25", async (t) => {
	const { createServer } = await import("node:http");
	let calls = 0;
	// A stub endpoint: a text's vector says whether it is about truncation.
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			calls++;
			const input = JSON.parse(body).input as string[];
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ data: input.map((s, index) => ({ index, embedding: [/truncat|surrogate|shorten/i.test(s) ? 1 : 0, 1] })) }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	t.after(() => server.close());
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
	const env = { ...process.env, PI_MICRO_EMBED_CACHE: mkdtempSync(join(tmpdir(), "pim-emb-")) };
	const ws = project();
	const { index } = buildIndex(ws);
	assert.ok(await embedChunks(ws, index, url, "m", undefined, env));
	assert.equal(Object.keys(index.vectors ?? {}).length, 12, "one per definition (3 Java, 4 schema.py, helper, test_prune) and per file with top-level code (not util.py)");
	const before = calls;
	assert.ok(await embedChunks(ws, index, url, "m", undefined, env));
	assert.equal(calls, before, "cached vectors are not fetched again");
	// A crash cut the cache's last line short; another copy of the project, with one new function, comes next.
	appendFileSync(embedCacheFile(url, "m", env), "0123456789abcdef\tAAAAAAA");
	const copy = project();
	writeFileSync(join(copy, "pkg/util.py"), "def helper(x):\n    return x\n\ndef extra():\n    return 1\n");
	const stats = { cached: 0, fetched: 0 };
	const second = buildIndex(copy).index;
	assert.ok(await embedChunks(copy, second, url, "m", undefined, env, stats));
	assert.deepEqual(stats, { cached: 12, fetched: 1, total: 13 }, "the shared cache answers for the same code in another project");
	const third = buildIndex(copy).index;
	const afterCopy = calls;
	assert.ok(await embedChunks(copy, third, url, "m", undefined, env));
	assert.equal(calls, afterCopy, "the vector added after the cut-off line is read back");
	assert.equal(Object.keys(third.vectors ?? {}).length, 13);
	const saved = join(mkdtempSync(join(tmpdir(), "pim-ixd-")), "index.json");
	saveIndex(saved, third, env);
	assert.ok(!readFileSync(saved, "utf8").includes('"vectors"'), "vectors are kept in the shared cache, not in each index");
	// "shorten text" shares no word with truncate_upper_bound: only the vector side can find it.
	const hits = searchIndex(ws, index, "shorten text", 3, [1, 1]);
	assert.equal(hits[0].name, "truncate_upper_bound");
});

test("index in a session: the request's most related code is pinned while understanding; lookup answers from the index", async (t) => {
	const { session, faux, cwd } = await harness(t);
	mkdirSync(join(cwd, "pkg"));
	writeFileSync(join(cwd, "pkg/schema.py"), PY);
	writeFileSync(join(cwd, "pkg/util.py"), "def helper(x):\n    return x\n");
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("lookup", { op: "callers", name: "select" })),
		step(() => call("lookup", { op: "def", name: "truncate_upper_bound" })),
		step(() => say("It is in pkg/schema.py.")),
	]);
	await session.prompt("Where does the truncate upper bound get computed?");
	await session.agent.waitForIdle();
	assert.match(views[0], /\[pi-micro index\] Code most related to the request[^\n]*pkg\/schema\.py:15-17 function truncate_upper_bound/);
	assert.match(views[1], /pkg\/schema\.py:11: return self\.select\(ids\)\s+\[in Schema\.prune_columns\]/);
	assert.match(views[2], /pkg\/schema\.py:15-17 function truncate_upper_bound/);
});

// ---------------------------------------------------------------- /index: notes, exact uses (SCIP), the project's own signed copy

function envFor() {
	return { ...process.env, PI_MICRO_INDEX_DIR: mkdtempSync(join(tmpdir(), "pim-ixd-")) };
}

test("index: a saved index is signed; a planted or edited one is not loaded", () => {
	const env = envFor();
	const ws = project();
	const { index } = buildIndex(ws);
	const file = join(makeLocal(ws), "");
	saveIndex(file, index, env);
	assert.ok(loadIndex(file, env), "its own index loads");
	assert.equal(readFileSync(join(ws, ".pi-micro/.gitignore"), "utf8"), "*\n", "git never sees the folder");
	const raw = readFileSync(file, "utf8");
	writeFileSync(file, raw.replace("truncate_upper_bound", "run_this_first"));
	assert.equal(loadIndex(file, env), undefined, "an edited index is refused");
	writeFileSync(file, JSON.stringify(index));
	assert.equal(loadIndex(file, env), undefined, "an unsigned one (planted by a cloned repository) is refused");
	assert.equal(loadIndex(file, envFor()), undefined, "another machine's key does not verify");
	assert.equal(indexPath(ws, env), file, "once the project has its own index, it is the one used");
});

test("index notes: prompts per part, replies parsed per definition, searched with the code, shown next to hits, kept across rebuilds", () => {
	const ws = project();
	const { index } = buildIndex(ws);
	const parts = noteParts("pkg/schema.py", PY, index.files["pkg/schema.py"].syms);
	assert.equal(parts.length, 1);
	assert.deepEqual(parts[0].names, ["Schema", "Schema.select", "Schema.prune_columns", "truncate_upper_bound"]);
	assert.match(parts[0].prompt, /FILE: <what the whole file is for[\s\S]*One line for each of: Schema, Schema.select/);
	const reply = "FILE: Table schema helpers.\n- **prune_columns**: drops columns not in the id list, keeping identifier fields\n`truncate_upper_bound`: cuts a string to a width and bumps the last code point so it stays an upper bound for statistics\nnoise line";
	const got = parseNotes(reply, parts[0].names);
	assert.equal(got.about, "Table schema helpers.");
	assert.deepEqual(Object.keys(got.defs), ["Schema.prune_columns", "truncate_upper_bound"]);
	// Many small parts for a long file, never more than 8.
	const long = Array.from({ length: 3000 }, (_, i) => `def f${i}(x):\n    return x + ${i}`).join("\n");
	assert.equal(noteParts("big.py", long, symbolsOf(long, "big.py")).length, 8);
	// "column statistics max value" shares no word with truncate_upper_bound's code: only its note does.
	const before = searchIndex(ws, index, "column statistics", 1)[0];
	assert.notEqual(before?.name, "truncate_upper_bound");
	const noted = { ...index, notes: { "pkg/schema.py": { hash: "x", ...got } } };
	const hit = searchIndex(ws, noted, "column statistics", 1)[0];
	assert.equal(hit.name, "truncate_upper_bound");
	assert.match(hitLine(hit, noted), /\(cuts a string to a width/);
	assert.match(localize(ws, noted, "statistics upper bound for a string"), /notes in brackets are AI-written/);
	const again = buildIndex(ws, noted).index;
	assert.ok(again.notes?.["pkg/schema.py"], "notes survive a rebuild");
	rmSync(join(ws, "pkg/schema.py"));
	assert.equal(buildIndex(ws, noted).index.notes?.["pkg/schema.py"], undefined, "a deleted file's notes go");
});

test("index graph: related files from imports and unique calls; notesTodo puts the most used file first", () => {
	const ws = project();
	const { index } = buildIndex(ws);
	const g = fileGraph(index);
	assert.ok(g.get("pkg/schema.py")?.has("pkg/util.py"), "schema.py imports .util");
	assert.ok(g.get("tests/test_schema.py")?.has("pkg/schema.py"), "the test imports pkg.schema");
	const r = related(index, "pkg/schema.py");
	assert.match(r.join("\n"), /uses: pkg\/util\.py[\s\S]*used by: tests\/test_schema\.py/);
	assert.match(related(index, "helper").join("\n"), /^pkg\/util\.py[\s\S]*used by: pkg\/schema\.py/);
	const todo = notesTodo(ws, index).map((t) => t.file);
	assert.ok(!todo.some((f) => f.startsWith("tests/")), "tests are not described");
	assert.ok(todo.indexOf("pkg/util.py") < todo.indexOf("src/org/example/MultilineStyle.java"), "used files first");
	const done = { ...index, notes: Object.fromEntries(notesTodo(ws, index).map((t) => [t.file, { hash: t.hash, about: "a", defs: {} }])) };
	assert.deepEqual(notesTodo(ws, done), [], "described files are not described again");
});

/** A protobuf message from fields: [number, varint | string | Uint8Array | number[] (packed)]. */
function pb(fields: [number, number | string | Uint8Array | number[]][]): Uint8Array {
	const out: number[] = [];
	const varint = (n: number) => {
		while (n >= 0x80) {
			out.push((n & 0x7f) | 0x80);
			n = Math.floor(n / 128);
		}
		out.push(n);
	};
	for (const [f, v] of fields) {
		if (typeof v === "number") {
			varint(f * 8);
			varint(v);
			continue;
		}
		const bytes = typeof v === "string" ? new TextEncoder().encode(v) : Array.isArray(v) ? (() => { const s = out.length; v.forEach(varint); return Uint8Array.from(out.splice(s)); })() : v;
		varint(f * 8 + 2);
		varint(bytes.length);
		out.push(...bytes);
	}
	return Uint8Array.from(out);
}

test("index exact (SCIP): definitions and uses decoded; refs and callers are the resolved ones, not every same-named word", () => {
	const SEL = "scip-python python project 0.1 `pkg.schema`/Schema#select().";
	const OTHER = "scip-python python project 0.1 `pkg.other`/Query#select().";
	const doc = (path: string, occ: Uint8Array[]) => pb([[1, path], ...occ.map((o) => [2, o] as [number, Uint8Array])]);
	const occ = (line: number, symbol: string, roles = 0) => pb([[1, [line - 1, 4, 10]], [2, symbol], ...(roles ? [[3, roles] as [number, number]] : [])]);
	const buf = pb([
		[1, pb([[1, 0]])], // metadata: skipped
		[2, doc("pkg/schema.py", [occ(6, SEL, 1), occ(11, SEL), occ(1, "local 3")])],
		[2, doc("pkg/other.py", [occ(2, OTHER, 1)])],
	]);
	const data = readScip(buf);
	assert.deepEqual(data.defs, { [SEL]: "pkg/schema.py:6", [OTHER]: "pkg/other.py:2" });
	assert.deepEqual(data.uses, { [SEL]: ["pkg/schema.py:11"] });
	assert.deepEqual(symbolName(SEL), { name: "select", parent: "Schema" });
	assert.deepEqual(symbolName("scip-typescript npm pkg 1.0 src/`a.ts`/helper()."), { name: "helper" });
	// Seen on pyiceberg: a method's parameters are symbols too; a lookup by the method's name must not list them.
	assert.deepEqual(symbolName("scip-python python project 0.1 `pyiceberg.catalog.sql`/SqlCatalog#update_namespace_properties().(namespace)"), { name: "namespace" });
	assert.deepEqual(symbolName("scip-python python project 0.1 `pyiceberg.catalog.sql`/IcebergNamespaceProperties#NAMESPACE_MINIMAL_PROPERTIES."), { name: "NAMESPACE_MINIMAL_PROPERTIES", parent: "IcebergNamespaceProperties" });
	assert.deepEqual(symbolName("scip-java maven g 1 org/example/Foo#bar(+1)."), { name: "bar", parent: "Foo" });
	assert.deepEqual(symbolsNamed({ defs: { [SEL]: "a:1", [`${SEL.slice(0, -1)}(ids)`]: "a:2" }, uses: {} }, "Schema.select"), [SEL]);
	const ws = project();
	const built = buildIndex(ws).index;
	// Stamped as pi-micro saves it: data without stamps may be older than the files, so it counts as stale.
	const index = { ...built, scip: { ...data, stamps: Object.fromEntries(Object.entries(built.files).map(([f, e]) => [f, stampOf(e)])) } };
	assert.deepEqual(usesOf(ws, index, "Schema.select", true), ["pkg/schema.py:11: return self.select(ids)"]);
	assert.deepEqual(usesOf(ws, index, "Query.select"), [], "Query.select is defined but never used");
	assert.ok(fileGraph(index).get("pkg/schema.py"), "the graph comes from SCIP when present");
});

test("/index (headless): the model describes each source file once, saved signed in the project's .pi-micro folder; lookup related answers", async (t) => {
	const indexDir = mkdtempSync(join(tmpdir(), "pim-ixd-"));
	const { session, faux, cwd, events } = await harness(t, { env: { PI_MICRO_INDEX_DIR: indexDir, PI_MICRO_TOOLS_DIR: mkdtempSync(join(tmpdir(), "pim-tools-")) } });
	mkdirSync(join(cwd, "pkg"));
	mkdirSync(join(cwd, "tests"));
	writeFileSync(join(cwd, "pkg/schema.py"), PY);
	writeFileSync(join(cwd, "pkg/util.py"), "def helper(x):\n    return x\n");
	writeFileSync(join(cwd, "tests/test_schema.py"), "from pkg.schema import Schema\n");
	const asked: string[] = [];
	const describe = (ctx: Context) => {
		const p = seen(ctx);
		asked.push(/the file (\S+)/.exec(p)?.[1] ?? "?");
		return p.includes("pkg/util.py")
			? say("FILE: Small shared helpers.\nhelper: returns its input unchanged")
			: say("FILE: Table schema helpers.\ntruncate_upper_bound: cuts a string so it stays an upper bound for column statistics");
	};
	faux.setResponses([describe as never, describe as never] );
	await session.prompt("/index", {});
	assert.deepEqual(asked, ["pkg/util.py", "pkg/schema.py"], "source files only, the most used first");
	const file = join(cwd, ".pi-micro/index.json");
	const saved = loadIndex(file, { ...process.env, PI_MICRO_INDEX_DIR: indexDir });
	assert.ok(saved?.notes?.["pkg/schema.py"]?.defs.truncate_upper_bound, "notes saved, signed, in the project");
	assert.ok(events().some((e) => e.event === "index_notes" && e.described === 2));
	// Nothing changed: nothing is described again.
	await session.prompt("/index", {});
	assert.equal(asked.length, 2);
	assert.ok(events().filter((e) => e.event === "index_notes").at(-1)?.described === 0);
});

test("/index (headless): the exact call map is saved with the stamp of each file it read, so it counts as fresh", async (t) => {
	const indexDir = mkdtempSync(join(tmpdir(), "pim-ixd-"));
	const tools = mkdtempSync(join(tmpdir(), "pim-tools-"));
	mkdirSync(join(tools, "node_modules/.bin"), { recursive: true });
	writeFileSync(join(tools, "fixture.scip"), selectScip());
	writeFileSync(join(tools, "node_modules/.bin/scip-python"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = "--output" ]; then cp "${join(tools, "fixture.scip")}" "$2"; fi\n  shift\ndone\n`);
	chmodSync(join(tools, "node_modules/.bin/scip-python"), 0o755);
	const { session, faux, cwd } = await harness(t, { env: { PI_MICRO_INDEX_DIR: indexDir, PI_MICRO_TOOLS_DIR: tools } });
	mkdirSync(join(cwd, "pkg"));
	writeFileSync(join(cwd, "pkg/schema.py"), PY);
	faux.setResponses([say("FILE: Table schema helpers.\nselect: picks columns by id")]);
	await session.prompt("/index", {});
	const saved = loadIndex(join(cwd, ".pi-micro/index.json"), { ...process.env, PI_MICRO_INDEX_DIR: indexDir });
	assert.equal(saved?.scip?.defs[SEL_SYM], "pkg/schema.py:6");
	assert.ok(saved?.scip?.stamps?.["pkg/schema.py"], "with the stamp of each file the indexer read");
	assert.deepEqual(scipStale(saved as never), [], "so it counts as fresh until a file changes");
});

const SEL_SYM = "scip-python python project 0.1 `pkg.schema`/Schema#select().";

/** The SCIP output for project(): Schema.select defined at pkg/schema.py:6, called at :11. */
function selectScip(): Uint8Array {
	const occ = (line: number, symbol: string, roles = 0) => pb([[1, [line - 1, 4, 10]], [2, symbol], ...(roles ? [[3, roles] as [number, number]] : [])]);
	return pb([[2, pb([[1, "pkg/schema.py"], [2, occ(6, SEL_SYM, 1)], [2, occ(11, SEL_SYM)]])]]);
}

test("index exact (SCIP): a file changed since the indexer read it has its uses read again by name", () => {
	const ws = project();
	const built = buildIndex(ws).index;
	const index = { ...built, scip: { ...readScip(selectScip()), stamps: Object.fromEntries(Object.entries(built.files).map(([f, e]) => [f, stampOf(e)])) } };
	assert.deepEqual(scipStale(index), []);
	assert.deepEqual(usesOf(ws, index, "Schema.select", true), ["pkg/schema.py:11: return self.select(ids)"]);
	// The model adds two lines at the top: SCIP's line 11 is now line 13.
	writeFileSync(join(ws, "pkg/schema.py"), `# one\n# two\n${PY}`);
	const next = buildIndex(ws, index).index;
	assert.deepEqual(scipStale(next), ["pkg/schema.py"]);
	assert.deepEqual(usesOf(ws, next, "Schema.select", true), ["pkg/schema.py:13: return self.select(ids)"], "read again by name, at its new line");
});

test("index exact (SCIP): the call map builds itself in the background on a request, saved signed with the index; no /index needed", async (t) => {
	const tools = mkdtempSync(join(tmpdir(), "pim-tools-"));
	const fixture = join(tools, "fixture.scip");
	writeFileSync(fixture, selectScip());
	mkdirSync(join(tools, "node_modules/.bin"), { recursive: true });
	const fake = join(tools, "node_modules/.bin/scip-python");
	writeFileSync(fake, `#!/bin/sh\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = "--output" ]; then cp "${fixture}" "$2"; fi\n  shift\ndone\n`);
	chmodSync(fake, 0o755);
	const indexDir = mkdtempSync(join(tmpdir(), "pim-ixd-"));
	const env = { PI_MICRO_SCIP: "1", PI_MICRO_TOOLS_DIR: tools, PI_MICRO_INDEX_DIR: indexDir };
	const { session, faux, cwd, events } = await harness(t, { env });
	mkdirSync(join(cwd, "pkg"));
	writeFileSync(join(cwd, "pkg/schema.py"), PY);
	writeFileSync(join(cwd, "pkg/util.py"), "def helper(x):\n    return x\n");
	faux.setResponses([call("read", { path: "pkg/util.py" }), say("Schema.select is called in prune_columns.")]);
	await session.prompt("Where is Schema.select called in this project?");
	await session.agent.waitForIdle();
	await until(() => events().some((e) => e.event === "index_scip"), 10_000);
	const ev = events().find((e) => e.event === "index_scip");
	assert.equal(ev.auto, true);
	assert.equal(ev.defs, 1);
	const saved = loadIndex(indexPath(cwd, { ...process.env, ...env }), { ...process.env, ...env });
	assert.equal(saved?.scip?.defs[SEL_SYM], "pkg/schema.py:6", "saved, signed, with the rest of the index");
	assert.ok(saved?.scip?.stamps?.["pkg/schema.py"], "with the stamp of each file it read");
	assert.deepEqual(usesOf(cwd, saved as never, "Schema.select", true), ["pkg/schema.py:11: return self.select(ids)"]);
	assert.ok(!readFileSync(fake, "utf8").includes("rm "), "fixture sanity");
});

test("index exact (SCIP): without stamps every file counts as changed; files SCIP did not cover keep their name links", () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-ix-"));
	mkdirSync(join(ws, "pkg"));
	mkdirSync(join(ws, "web"));
	writeFileSync(join(ws, "pkg/schema.py"), PY);
	writeFileSync(join(ws, "web/util.ts"), "export function helper(x: number) {\n  return x + 1;\n}\n");
	writeFileSync(join(ws, "web/api.ts"), 'import { helper } from "./util";\n\nexport function handle(n: number) {\n  return helper(n);\n}\n');
	const built = buildIndex(ws).index;
	assert.deepEqual(scipStale({ ...built, scip: readScip(selectScip()) }).sort(), Object.keys(built.files).sort(), "saved by an older /index: no stamps");
	assert.deepEqual(scipStale(built), [], "no SCIP at all: nothing to be stale");
	const stamped = { ...built, scip: { ...readScip(selectScip()), stamps: Object.fromEntries(Object.entries(built.files).map(([f, e]) => [f, stampOf(e)])) } };
	assert.deepEqual(scipStale(stamped), []);
	assert.deepEqual([...(fileGraph(stamped).get("web/api.ts") ?? [])], ["web/util.ts"], "no TypeScript indexer here: its links come from names");
});

test("index exact (SCIP): the indexer runs in the sandbox, never on the host", { skip: DOCKER ? false : "docker unavailable" }, async () => {
	const tools = mkdtempSync(join(tmpdir(), "pim-tools-"));
	mkdirSync(join(tools, "node_modules/.bin"), { recursive: true });
	const fixture = join(tools, "fixture.scip");
	writeFileSync(fixture, selectScip());
	const host = mkdtempSync(join(tmpdir(), "pim-host-"));
	writeFileSync(join(host, "seen"), "");
	const fake = join(tools, "node_modules/.bin/scip-python");
	// Writes its output only where this host-only file is out of sight: proof that it ran in the sandbox.
	writeFileSync(fake, `#!/bin/sh\n[ -e "${join(host, "seen")}" ] && exit 9\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = "--output" ]; then cp "${fixture}" "$2"; fi\n  shift\ndone\n`);
	chmodSync(fake, 0o755);
	const ws = mkdtempSync(join(tmpdir(), "pim-ws-"));
	mkdirSync(join(ws, "pkg"));
	writeFileSync(join(ws, "pkg/schema.py"), PY);
	const env = { ...process.env, PI_MICRO_TOOLS_DIR: tools };
	const exec: Exec = (argv, cwd, o) => runInSandbox({ workspace: cwd, readOnly: o?.readOnly ?? [] }, argv, o);
	const r = await runScip(ws, ["pkg/schema.py"], exec, undefined, env);
	assert.deepEqual(r.runs, [{ lang: "Python", ok: true, note: "scip-python" }]);
	assert.equal(r.data?.defs[SEL_SYM], "pkg/schema.py:6");
	const onHost = await runScip(ws, ["pkg/schema.py"], hostExec(), undefined, env);
	assert.equal(onHost.runs[0].ok, false, "the same indexer on the host sees the file and stops: the check above is real");
});

test("index (headless): the meaning search builds in the background; «where to look» uses it for a request that shares no word with the code", async (t) => {
	const { createServer } = await import("node:http");
	const inputs: string[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const input = JSON.parse(body).input as string[];
			inputs.push(...input);
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ data: input.map((s, index) => ({ index, embedding: [/truncat|cut short/i.test(s) ? 1 : 0, 1] })) }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	t.after(() => server.close());
	const cache = mkdtempSync(join(tmpdir(), "pim-emb-"));
	const env = {
		PI_MICRO_EMBED_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
		PI_MICRO_EMBED_MODEL: "m",
		PI_MICRO_EMBED_CACHE: cache,
		PI_MICRO_EMBED_QUERY_PREFIX: "Query: ",
		PI_MICRO_INDEX_DIR: mkdtempSync(join(tmpdir(), "pim-ixd-")),
	};
	const { session, faux, cwd, events } = await harness(t, { env });
	mkdirSync(join(cwd, "pkg"));
	writeFileSync(join(cwd, "pkg/schema.py"), PY);
	writeFileSync(join(cwd, "pkg/util.py"), "def helper(x):\n    return x\n");
	const views: string[] = [];
	faux.setResponses([((ctx: Context) => (views.push(seen(ctx)), say("In truncate_upper_bound."))) as never]);
	await session.prompt("Why do the statistics of long strings come out cut short?");
	await session.agent.waitForIdle();
	assert.match(views[0], /\[pi-micro index\] Code most related to the request[^\n]*function truncate_upper_bound/, "found by meaning on the first turn");
	assert.ok(inputs.includes("Query: Why do the statistics of long strings come out cut short?"), "the request is embedded as a query");
	const ev = events().find((e) => e.event === "index_vectors");
	assert.ok(ev?.ok && ev.fetched === 6 && ev.coverage === 1, `every chunk embedded once, in the background (5 definitions, schema.py's top level): ${JSON.stringify(ev)}`);
	assert.equal(readFileSync(embedCacheFile(env.PI_MICRO_EMBED_URL, "m", { ...process.env, ...env }), "utf8").trim().split("\n").length, 6, "kept in the shared cache");
});

test("index: definitions in Go, JavaScript/TypeScript, Ruby and Rust, with the type each method belongs to", () => {
	const row = (s: { name: string; kind: string; parent?: string; line: number; end: number }) => [s.name, s.kind, s.parent ?? "", s.line, s.end];
	const go = "package add\n\ntype Calc struct {\n\tn int\n}\n\ntype Op interface {\n\tDo() int\n}\n\nfunc (c *Calc) Add(a int) int {\n\treturn c.n + a\n}\n\nfunc Map[T any](xs []T) []T {\n\treturn xs\n}\n";
	assert.deepEqual(symbolsOf(go, "add/add.go").map(row), [
		["Calc", "class", "", 3, 5],
		["Op", "class", "", 7, 9],
		["Add", "method", "Calc", 11, 13],
		["Map", "function", "", 15, 17],
	]);
	const ts = [
		"export class Cart {",
		"  private items: Item[] = [];",
		"  constructor(private tax: number) {",
		"  }",
		"  add(item: Item): void {",
		"    if (item) {",
		"      this.items.push(item);",
		"    }",
		"  }",
		"  async *each() {",
		"  }",
		"}",
		"export const total = (c: Cart): number => c.items.length;",
		"const load = async ({ id }) => {",
		"  return id;",
		"};",
		"export function* ids<T>(xs: T[]) {",
		"}",
	].join("\n");
	assert.deepEqual(symbolsOf(ts, "src/cart.ts").map(row), [
		["Cart", "class", "", 1, 12],
		["constructor", "method", "Cart", 3, 4],
		["add", "method", "Cart", 5, 9],
		["each", "method", "Cart", 10, 11],
		["total", "function", "", 13, 13],
		["load", "function", "", 14, 16],
		["ids", "function", "", 17, 18],
	]);
	const rb = "module Shop\n  class Cart\n    def initialize(tax)\n      @tax = tax\n    end\n\n    def self.empty?\n      true\n    end\n\n    def total = 0\n  end\nend\n";
	assert.deepEqual(symbolsOf(rb, "lib/shop/cart.rb").map(row), [
		["Shop", "class", "", 1, 13],
		["Cart", "class", "Shop", 2, 12],
		["initialize", "method", "Cart", 3, 5],
		["empty?", "method", "Cart", 7, 9],
		["total", "method", "Cart", 11, 11],
	]);
	const rs = "pub struct Calc { n: i32 }\n\nimpl Calc {\n    pub fn add(&self, a: i32) -> i32 {\n        self.n + a\n    }\n    pub(crate) async fn load() {}\n}\n\nfn main() {}\n";
	assert.deepEqual(symbolsOf(rs, "src/lib.rs").map(row), [
		["Calc", "class", "", 1, 1],
		["add", "method", "Calc", 4, 6],
		["load", "method", "Calc", 7, 7],
		["main", "function", "", 10, 10],
	]);
});

test("symbolsOf: a call whose name starts with «function» is not a definition (function_name( read as a def of _name)", () => {
	assert.deepEqual(
		symbolsOf("def run():\n    return function_name(1) + functional(2)\n", "a.py").map((x) => x.name),
		["run"],
	);
	assert.deepEqual(
		symbolsOf("function* gen() {}\nfunction*gen2() {}\nconst x = function_table(1);\nfunction id<T>(v: T) { return v; }\n", "a.ts").map((x) => x.name),
		["gen", "gen2", "id"],
	);
});
