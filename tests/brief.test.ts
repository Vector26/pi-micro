import assert from "node:assert/strict";
import { test } from "node:test";
import { briefProblem, proseWords, renderBrief, writesFiles } from "../extensions/lib/brief.ts";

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
