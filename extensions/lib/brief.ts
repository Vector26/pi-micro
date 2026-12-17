/**
 * Understand before building. A new goal starts unbriefed: the model may look (read, list,
 * run read-only commands) but not change anything until it has written a brief: the request
 * restated, with testable acceptance criteria. With a UI the user must confirm it; unclear
 * points are settled by short questions (replies are capped at REPLY_WORDS). Headless runs
 * have nobody to ask, so the brief records assumptions instead and stands unconfirmed.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { simpleCommands, withoutHeredocBodies } from "./danger.ts";
import { isTestPath } from "./flow.ts";

export interface Brief {
	summary: string;
	criteria: string[];
	assumptions: string[];
	/** What the user chose in the clarification dialogs (ask), one line each: the spec, not the chat. */
	decisions?: string[];
	/** The one shell command that proves the work (the harness runs it; exit 0 = passing). */
	check: string;
	by: "user" | "headless";
}

export const REPLY_WORDS = 100;
/** The confirmation dialog's options: confirm first, correct second. */
export const CONFIRM = ["Yes, that's what I want: start", "No, let me correct it"] as const;
export const MAX_CRITERIA = 12;
const CRITERION_WORDS = 40;

/**
 * Clarification as a slot-filling form instead of a chat. Each open point belongs to one slot; each ask is
 * one question with 2-4 options, so a weak model cannot ramble and the user only clicks. The form is full
 * when every slot has an answer or MAX_ASKS were asked; the answers become the brief's decisions and the
 * question-and-answer turns are dropped from the model's view once the brief stands.
 */
export const SLOTS = ["interface", "behaviour", "errors", "constraints", "done_when"] as const;
export type Slot = (typeof SLOTS)[number];
export const SLOT_HINT: Record<Slot, string> = {
	interface: "how it is used: CLI, library, API, file formats",
	behaviour: "what it does in the main case",
	errors: "what happens on bad input or failure",
	constraints: "language, dependencies, files it may touch",
	done_when: "what proves it works",
};
export const MAX_ASKS = 5;
export const ASK_EXTRA = ["You decide", "Other (I'll type it)"] as const;
const QUESTION_WORDS = 30;

export interface Answer {
	slot: Slot;
	question: string;
	answer: string;
}

export function askProblem(question: string, options: string[], answers: Answer[], slot: string): string | null {
	if (!(SLOTS as readonly string[]).includes(slot)) return `slot must be one of: ${SLOTS.join(", ")}.`;
	if (answers.length >= MAX_ASKS) return `${MAX_ASKS} questions were asked already: call brief now.`;
	const done = answers.find((a) => a.slot === slot);
	if (done) return `slot ${slot} is answered already («${done.answer}»). Ask about an open slot, or call brief.`;
	const n = wordCount(question);
	if (n < 3 || n > QUESTION_WORDS) return `question: one plain question in at most ${QUESTION_WORDS} words.`;
	if ((question.match(/\?/g) ?? []).length > 1) return "question: ONE question per ask; ask the next one in its own call.";
	if (options.length < 2 || options.length > 4) return "options: 2-4 short concrete choices (the user also gets 'You decide' and 'Other').";
	if (options.some((o) => wordCount(o) > 12)) return "options: each option at most 12 words.";
	return null;
}

/** One line per answer for the brief. */
export function decisionLines(answers: Answer[]): string[] {
	return answers.map((a) => `${a.slot}: ${a.question} -> ${a.answer}`);
}

export function openSlots(answers: Answer[]): Slot[] {
	return SLOTS.filter((s) => !answers.some((a) => a.slot === s));
}

export function wordCount(text: string): number {
	return (text.match(/\S+/g) ?? []).length;
}

/** Words the user has to read: fenced code does not count. */
export function proseWords(text: string): number {
	return wordCount(text.replace(/```[\s\S]*?(?:```|$)/g, " "));
}

/** A command that runs tests: a test runner, or a script or target named for tests (test, spec, check, verify, tox, nox, bats). */
const RUNS_TESTS = /test|spec|check|verify|tox|nox|bats/i;
/** A test runner named in a command. */
export const TEST_RUNNER = /\b(?:pytest|unittest|tox|nox|mvnw?|gradlew?|go test|cargo test|(?:npm|yarn|pnpm)(?: run)? test|jest|vitest|mocha|rspec|phpunit|ctest|make (?:test|check)|bats)\b/;

/**
 * The test command the request itself gives in backticks, if any. Seen live: the request said to run
 * `env -u PYTHONPATH .venv/bin/python -m pytest -q tests/<file>.py`, the refusal suggested `python3 -m pytest -q`
 * (no packages there), and the model gave up on the brief.
 */
export function requestTestCommand(request: string): string | undefined {
	for (const m of request.matchAll(/`([^`\n]{4,200})`/g)) if (TEST_RUNNER.test(m[1])) return m[1].trim();
	return undefined;
}

/**
 * The items of a list the model sent as an array or as one string: one per line (a typed "\n" too), or numbered
 * inline. Seen live: criteria "1. `f(x)` returns 'a'. 2. All tests pass." was read as one check and the brief was
 * refused 9 times, a 19-minute stall.
 */
export function listItems(v: unknown): string[] {
	const raw = Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(/\n+|\\n/) : [];
	return raw
		.flatMap(inlineNumbered)
		.map((x) => x.replace(/^\s*(?:[-*]|C?\d+[.)])\s*/, "").trim())
		.filter(Boolean);
}

/** "1. a 2. b 3. c" -> ["1. a", "2. b", "3. c"]; splits only at the next number in order, so other numbers stay. */
function inlineNumbered(item: string): string[] {
	if (!/^\s*C?1[.)]\s/.test(item)) return [item];
	const parts: string[] = [];
	let rest = item;
	for (let n = 2; ; n++) {
		const m = new RegExp(`\\s(?=C?${n}[.)]\\s)`).exec(rest);
		if (!m) break;
		parts.push(rest.slice(0, m.index));
		rest = rest.slice(m.index + 1);
	}
	return [...parts, rest];
}

/**
 * Why a brief is not accepted, or null. programCheckOk: a check that runs the program instead of tests was refused once
 * already, so it stands. testCommand: the request's own test command, named in the check refusals.
 */
export function briefProblem(
	summary: string,
	criteria: string[],
	check: string,
	opts: { programCheckOk?: boolean; testCommand?: string } = {},
): string | null {
	const example = opts.testCommand ? `the request gives \`${opts.testCommand}\`` : "e.g. `python3 -m pytest -q`";
	const n = wordCount(summary);
	if (n < 5) return "summary: restate the request in your own words (at most 100 words).";
	if (n > REPLY_WORDS) return `summary has ${n} words; keep it to ${REPLY_WORDS}.`;
	if (criteria.length < 2) {
		return `criteria: ${criteria.length} check read; list at least 2 testable checks, one per requirement, each its own list item or line, e.g. \`python3 todo.py done 99\` prints \`error: no task 99\` and exits 2.`;
	}
	if (criteria.length > MAX_CRITERIA) return `criteria: ${criteria.length} is too many; merge related checks into at most ${MAX_CRITERIA}.`;
	const long = criteria.findIndex((c) => wordCount(c) > CRITERION_WORDS);
	if (long >= 0) return `criterion ${long + 1} is longer than ${CRITERION_WORDS} words; one short testable line each.`;
	if (!check.trim() || check.includes("\n") || check.length > 200) {
		return `check: the single shell command that runs the project's tests (exit code 0 = passing); ${example}. The harness runs it to decide when a step is done.`;
	}
	// Seen live: `python3 split.py 100 4 20` as the check passed whatever the code did, so every step closed on nothing.
	// Refused once only. Seen live: refused twice, the model never called brief again and spent 35 minutes unable to
	// change a file (iceberg-4355).
	if (!opts.programCheckOk && !RUNS_TESTS.test(check)) {
		return (
			`check \`${check.trim()}\` runs the program, not tests: it passes whatever the program prints. Give the command that runs the tests ` +
			`(exit code 0 = all pass); ${example}. A test can run the program and compare what it prints. If no test command works here, send the same brief again: it is accepted then.`
		);
	}
	return null;
}

/** A Python interpreter word: python, python3, python3.12, .venv/bin/python. */
const PYTHON = /^(?:\S*\/)?python(?:\d+(?:\.\d+)?)?$/;

/** Whether the project runs its tests with pytest: the request's command, a conftest, pytest settings, or pytest installed. */
function usesPytest(ws: string, requestCmd: string): boolean {
	if (/\bpytest\b/.test(requestCmd)) return true;
	if (existsSync(join(ws, "conftest.py")) || existsSync(join(ws, "tests", "conftest.py")) || existsSync(join(ws, "pytest.ini"))) return true;
	for (const [name, section] of [
		["pyproject.toml", "[tool.pytest"],
		["setup.cfg", "[tool:pytest]"],
		["tox.ini", "[pytest]"],
	]) {
		try {
			if (readFileSync(join(ws, name), "utf8").includes(section)) return true;
		} catch {
			/* no such file */
		}
	}
	try {
		return readdirSync(join(ws, ".venv", "lib")).some((d) => existsSync(join(ws, ".venv", "lib", d, "site-packages", "pytest")));
	} catch {
		return false;
	}
}

/**
 * A check that runs a pytest test file as a plain script (`python tests/test_x.py`) runs none of its tests: the file only
 * defines them, so the check passes whatever they assert. Seen live (iceberg-4748): `env -u PYTHONPATH .venv/bin/python
 * tests/table/test_x.py` first failed on the project's own import (the harness rolled correct code back), then, with
 * sys.path patched into the test, passed with `assert False` in it: steps closed on nothing and code stayed locked for
 * 20 minutes. Returns the same command run through pytest, or null: not such a check, the file runs its own tests
 * (`if __name__ == "__main__"`), or the project does not use pytest. The request's own pytest command with a
 * placeholder (`tests/<file>.py`) is used when there is one.
 */
export function scriptTestCheck(check: string, ws: string, requestCmd = ""): string | null {
	const words = check.trim().split(/\s+/);
	let i = 0;
	if (words[0] === "env") {
		i = 1;
		while (i < words.length && (words[i] === "-u" || /^-/.test(words[i]) || /^\w+=/.test(words[i]))) i += words[i] === "-u" ? 2 : 1;
	}
	while (i < words.length && /^\w+=/.test(words[i])) i++;
	if (!PYTHON.test(words[i] ?? "")) return null;
	const py = i++;
	while (i < words.length && words[i].startsWith("-")) {
		if (words[i] === "-m" || words[i] === "-c") return null; // a module or inline code, not a script
		i += words[i] === "-W" || words[i] === "-X" ? 2 : 1;
	}
	const file = words[i];
	if (!file?.endsWith(".py") || !isTestPath(file)) return null;
	try {
		if (/__name__\s*==\s*["']__main__["']/.test(readFileSync(join(ws, file), "utf8"))) return null;
	} catch {
		/* not written yet: it will be a pytest file like the project's */
	}
	if (!usesPytest(ws, requestCmd)) return null;
	if (/\bpytest\b/.test(requestCmd) && /<[^<>\s]+>/.test(requestCmd)) return requestCmd.replace(/\S*<[^<>\s]+>\S*/, file);
	return [...words.slice(0, py + 1), ...words.slice(py + 1, i), "-m", "pytest", "-q", ...words.slice(i)].join(" ");
}

export function renderBrief(b: Brief): string {
	return [
		`UNDERSTANDING${b.by === "user" ? " (confirmed by the user)" : " (no user to confirm: headless run)"}: ${b.summary}`,
		"ACCEPTANCE CRITERIA:",
		...b.criteria.map((c, i) => `C${i + 1}. ${c}`),
		...(b.decisions?.length ? ["DECIDED BY THE USER:", ...b.decisions.map((d) => `- ${d}`)] : []),
		`CHECK: \`${b.check}\` (exit code 0 = the work is proven)`,
		...(b.assumptions.length ? ["ASSUMPTIONS:", ...b.assumptions.map((a) => `- ${a}`)] : []),
	].join("\n");
}

const WRITERS = new Set(["touch", "mkdir", "cp", "mv", "rm", "rmdir", "tee", "ln", "truncate", "dd", "install", "patch", "chmod", "chown", "unzip", "tar"]);
const GIT_READ = new Set(["status", "log", "diff", "show", "ls-files", "blame", "rev-parse", "grep", "branch", "remote"]);

/** Does this shell command change files? (Before the brief only looking is allowed.) */
export function writesFiles(cmd: string): boolean {
	// A heredoc body is data, not redirections: keep only the command line before it.
	for (const { raw, words: all } of simpleCommands(withoutHeredocBodies(cmd))) {
		const words = all.slice(all.findIndex((w) => !/^\w+=/.test(w)));
		const name = (words[0] ?? "").replace(/^.*\//, "");
		if (WRITERS.has(name)) return true;
		if (name === "sed" && words.some((w) => /^-[a-z]*i/.test(w) || w === "--in-place")) return true;
		if (name === "git" && words[1] && !GIT_READ.has(words[1])) return true;
		const bare = raw
			.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''")
			.replace(/\d?>&\d|&?>{1,2}\s*\/dev\/null|\d>{1,2}\s*\/dev\/null/g, " ");
		if (/>/.test(bare)) return true;
	}
	return false;
}
