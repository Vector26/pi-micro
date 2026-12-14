/** Best-of-N: candidates are judged by each other's tests, not only their own. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { summarize } from "../extensions/lib/check.ts";
import { best, changes, diffSize, rank } from "../scripts/best.ts";

test("rank: own check first, then most suites passed, then the smallest change", () => {
	assert.equal(rank([[true, true, false], [false, true, false], [true, true, true]], [5, 1, 9]), 2);
	assert.equal(rank([[true, true], [true, true]], [9, 3]), 1, "a tie goes to the smaller change");
	assert.equal(rank([[false, true], [false, true]], [1, 1]), 1, "code failing its own check never wins");
	assert.equal(rank([[false]], [0]), -1);
});

test("diff size and changes", () => {
	const a = new Map([["x.py", "a\nb\n"], ["gone.py", "1\n2"]]);
	const b = new Map([["x.py", "a\nc\n"], ["new.py", "z"]]);
	assert.deepEqual([...changes(a, b).put.keys()], ["x.py", "new.py"]);
	assert.deepEqual(changes(a, b).gone, ["gone.py"]);
	assert.equal(diffSize(a, b), 2 + 2 + 2, "b->c, the new file against nothing, the deleted file");
});

test("best-of-N: a candidate whose own tests are too weak to catch its bug loses to code that passes everyone's tests", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pim-best-"));
	writeFileSync(join(cwd, "README.md"), "calc\n");
	// Three "agents": two write add correctly, one multiplies but its own test (2, 2 -> 4) cannot tell.
	const plans = [
		{ op: "+", test: "assert add(1, 2) == 3" },
		{ op: "*", test: "assert add(2, 2) == 4" },
		{ op: "+", test: "assert add(2, 2) == 4\nassert add(0, 5) == 5" },
	];
	let k = 0;
	const runAgent = async (dir: string, _task: string, resultFile: string) => {
		const p = plans[k++];
		writeFileSync(join(dir, "calc.py"), `def add(a, b):\n    return a ${p.op} b\n`);
		mkdirSync(join(dir, "tests"), { recursive: true });
		writeFileSync(join(dir, "tests", `test_calc_${k}.py`), `from calc import add\ndef test_add():\n    ${p.test.replace("\n", "\n    ")}\n`);
		writeFileSync(resultFile, JSON.stringify({ brief: { check: "python3 -m pytest -q" } }));
	};
	// The check, evaluated by hand: every assert add(x, y) == z in every test file against calc.py's operator.
	const runCheck = async (_c: string, dir: string) => {
		const op = readFileSync(join(dir, "calc.py"), "utf8").includes("a * b") ? (a: number, b: number) => a * b : (a: number, b: number) => a + b;
		const tests = readdirSync(join(dir, "tests")).map((f) => readFileSync(join(dir, "tests", f), "utf8")).join("\n");
		const ok = [...tests.matchAll(/add\((\d+), (\d+)\) == (\d+)/g)].every((m) => op(+m[1], +m[2]) === +m[3]);
		return summarize(ok ? 0 : 1, ok ? "passed" : "failed", 1);
	};
	const lines: string[] = [];
	const r = await best({ cwd, task: "write add", n: 3, runAgent, runCheck, say: (l) => lines.push(l) });
	assert.deepEqual(r.passes.map((row) => row.map(Number)), [
		[1, 1, 1],
		[0, 1, 0],
		[1, 1, 1],
	]);
	assert.equal(r.winner, 0, "a tie on suites goes to the smaller change");
	assert.match(readFileSync(join(cwd, "calc.py"), "utf8"), /a \+ b/);
	assert.ok(existsSync(join(cwd, "tests", "test_calc_1.py")));
	assert.ok(!existsSync(join(cwd, "tests", "test_calc_2.py")), "only the winner's files are applied");
	assert.match(lines.join("\n"), /candidate 2: own check passes, passes 1\/3 test suites/);
});
