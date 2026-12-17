import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { briefProblem, listItems, proseWords, renderBrief, scriptTestCheck, writesFiles } from "../extensions/lib/brief.ts";

test("brief: summary and testable criteria are required, both short", () => {
	assert.match(briefProblem("todo", ["a", "b"], "pytest") ?? "", /restate the request/);
	assert.match(briefProblem("A todo CLI that stores tasks in a JSON file.", ["add works"], "pytest") ?? "", /at least 2 testable checks/);
	assert.match(briefProblem("word ".repeat(101), ["a", "b"], "pytest") ?? "", /101 words/);
	assert.match(briefProblem("A todo CLI that stores tasks in a JSON file.", ["a", "x ".repeat(41)], "pytest") ?? "", /criterion 2 is longer/);
	assert.equal(briefProblem("A todo CLI that stores tasks in a JSON file.", ["add prints the id", "ids are never reused"], "python3 -m pytest -q"), null);
	assert.match(briefProblem("A todo CLI that stores tasks in a JSON file.", ["a", "b"], "") ?? "", /check: the single shell command/);
	assert.match(briefProblem("A todo CLI that stores tasks in a JSON file.", ["a", "b"], "pytest\nrm x") ?? "", /check:/);
	const text = renderBrief({ summary: "A todo CLI.", criteria: ["add prints the id", "ids never reused"], assumptions: ["python 3 only"], check: "python3 -m pytest -q", by: "user" });
	assert.match(text, /confirmed by the user[\s\S]*C1\. add prints the id\nC2\. ids never reused\nCHECK: `python3 -m pytest -q`[^\n]*\nASSUMPTIONS:\n- python 3 only/);
});

test("brief: reply length counts prose, not fenced code", () => {
	assert.equal(proseWords("one two\n```py\nx = 1\ny = 2\n```\nthree"), 3);
	assert.equal(proseWords("one ```py\nunclosed code"), 1);
});

test("brief: before it, looking is allowed and changing is not", () => {
	for (const c of [
		"ls -la && cat todo.py",
		"python3 -m pytest -q 2>&1 | tail -20",
		"grep -rn 'x > 1' src",
		"git status && git diff",
		"python3 todo.py list > /dev/null",
		"FOO=1 python3 - <<'EOF'\nif 2 > 1:\n    print('ok')\nEOF",
		"cd src && python3 -c 'print(1)' 2>/dev/null",
	])
		assert.equal(writesFiles(c), false, c);
	for (const c of [
		"echo x > notes.txt",
		"cat > todo.py << 'EOF'\nprint(1)\nEOF",
		"touch a.py",
		"mkdir -p calc",
		"sed -i 's/a/b/' x.py",
		"git commit -am wip",
		"ls; cp a.py b.py",
		"python3 gen.py >> out.json",
		"FOO=1 tee log.txt",
	])
		assert.equal(writesFiles(c), true, c);
});

test("brief: list items come as an array, one per line, or numbered inline (seen live: refused 9 times as one check)", () => {
	const live = "1. `truncate_upper_bound_text_string(\"a\\ud7ffb\", 2)` returns 'a\\ue000'. 2. `truncate_upper_bound_text_string` never returns a lone surrogate. 3. All existing tests in `tests/utils/test_truncate.py` pass.";
	assert.deepEqual(listItems(live), [
		"`truncate_upper_bound_text_string(\"a\\ud7ffb\", 2)` returns 'a\\ue000'.",
		"`truncate_upper_bound_text_string` never returns a lone surrogate.",
		"All existing tests in `tests/utils/test_truncate.py` pass.",
	]);
	assert.deepEqual(listItems("1) add works 2) list works"), ["add works", "list works"]);
	assert.deepEqual(listItems("C1. add works C2. list works"), ["add works", "list works"]);
	assert.deepEqual(listItems("1. skips to 0xE000 when 2 chars follow 2. tests pass"), ["skips to 0xE000 when 2 chars follow", "tests pass"], "only the next number in order splits");
	assert.deepEqual(listItems("returns 2. then 3. more"), ["returns 2. then 3. more"], "no leading 1.: not a numbered list");
	assert.deepEqual(listItems("- a\\n- b"), ["a", "b"]);
	assert.deepEqual(listItems(["1. a", " b "]), ["a", "b"]);
	assert.deepEqual(listItems(undefined), []);
	assert.match(briefProblem("A todo CLI that stores tasks in a JSON file.", listItems("add works and list works"), "pytest") ?? "", /1 check read; .*each its own list item or line/);
});

test("brief: a check that runs a pytest file as a plain script is run through pytest (seen live: iceberg-4748)", () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-check-"));
	writeFileSync(join(ws, "pyproject.toml"), '[project]\nname = "pyiceberg"\n\n[tool.pytest.ini_options]\naddopts = "-q"\n');
	const request = "env -u PYTHONPATH .venv/bin/python -m pytest -q -p no:cacheprovider tests/<file>.py";
	assert.equal(
		scriptTestCheck("env -u PYTHONPATH .venv/bin/python tests/table/test_x.py", ws, request),
		"env -u PYTHONPATH .venv/bin/python -m pytest -q -p no:cacheprovider tests/table/test_x.py",
		"the request's own command, with the file",
	);
	assert.equal(scriptTestCheck("env -u PYTHONPATH .venv/bin/python tests/table/test_x.py", ws), "env -u PYTHONPATH .venv/bin/python -m pytest -q tests/table/test_x.py");
	assert.equal(scriptTestCheck("PYTHONPATH=. python3 -W error tests/test_x.py", ws), "PYTHONPATH=. python3 -W error -m pytest -q tests/test_x.py");
	assert.equal(scriptTestCheck("python3 -m pytest -q tests/test_x.py", ws), null, "already pytest");
	assert.equal(scriptTestCheck("python3 reproduce_issue.py", ws), null, "not a test file (the program check refusal covers it)");
	mkdirSync(join(ws, "tests"));
	writeFileSync(join(ws, "tests", "test_main.py"), 'def test_a(): ...\nif __name__ == "__main__":\n    test_a()\n');
	assert.equal(scriptTestCheck("python3 tests/test_main.py", ws), null, "the file runs its own tests");
	const bare = mkdtempSync(join(tmpdir(), "pim-check-"));
	assert.equal(scriptTestCheck("python3 tests/test_x.py", bare), null, "no sign of pytest: the runner is unknown");
	writeFileSync(join(bare, "conftest.py"), "");
	assert.equal(scriptTestCheck("python3 tests/test_x.py", bare), "python3 -m pytest -q tests/test_x.py", "a conftest.py is a sign of pytest");
});
