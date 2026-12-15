/** The code index: graph lookups, BM25 ranking, incremental rebuilds, optional vectors, and its use in a session. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { buildIndex, defsOf, embedChunks, enclosing, localize, searchIndex, symbolsOf, usesOf, words } from "../extensions/lib/index.ts";
import { call, harness, say, seen } from "./helpers.ts";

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
	const ws = project();
	const { index } = buildIndex(ws);
	assert.ok(await embedChunks(ws, index, url, "m"));
	assert.equal(Object.keys(index.vectors ?? {}).length, 9, "one per definition: 3 Java, 4 schema.py, helper, test_prune");
	const before = calls;
	assert.ok(await embedChunks(ws, index, url, "m"));
	assert.equal(calls, before, "cached vectors are not fetched again");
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
