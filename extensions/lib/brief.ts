/**
 * Understand before building. A new goal starts unbriefed: the model may look (read, list,
 * run read-only commands) but not change anything until it has written a brief: the request
 * restated, with testable acceptance criteria. With a UI the user must confirm it; unclear
 * points are settled by short questions (replies are capped at REPLY_WORDS). Headless runs
 * have nobody to ask, so the brief records assumptions instead and stands unconfirmed.
 */
import { simpleCommands } from "./danger.ts";

export interface Brief {
	summary: string;
	criteria: string[];
	assumptions: string[];
	/** The one shell command that proves the work (the harness runs it; exit 0 = passing). */
	check: string;
	by: "user" | "headless";
}

export const REPLY_WORDS = 100;
/** The confirmation dialog's options: confirm first, correct second. */
export const CONFIRM = ["Yes, that's what I want: start", "No, let me correct it"] as const;
export const MAX_CRITERIA = 12;
const CRITERION_WORDS = 40;

export function wordCount(text: string): number {
	return (text.match(/\S+/g) ?? []).length;
}

/** Words the user has to read: fenced code does not count. */
export function proseWords(text: string): number {
	return wordCount(text.replace(/```[\s\S]*?(?:```|$)/g, " "));
}

export function briefProblem(summary: string, criteria: string[], check: string): string | null {
	const n = wordCount(summary);
	if (n < 5) return "summary: restate the request in your own words (at most 100 words).";
	if (n > REPLY_WORDS) return `summary has ${n} words; keep it to ${REPLY_WORDS}.`;
	if (criteria.length < 2) {
		return "criteria: list at least 2 testable checks, one per requirement, e.g. `python3 todo.py done 99` prints `error: no task 99` and exits 2.";
	}
	if (criteria.length > MAX_CRITERIA) return `criteria: ${criteria.length} is too many; merge related checks into at most ${MAX_CRITERIA}.`;
	const long = criteria.findIndex((c) => wordCount(c) > CRITERION_WORDS);
	if (long >= 0) return `criterion ${long + 1} is longer than ${CRITERION_WORDS} words; one short testable line each.`;
	if (!check.trim() || check.includes("\n") || check.length > 200) {
		return "check: the single shell command that runs the project's tests (exit code 0 = passing), e.g. `python3 -m pytest -q`. The harness runs it to decide when a step is done.";
	}
	return null;
}

export function renderBrief(b: Brief): string {
	return [
		`UNDERSTANDING${b.by === "user" ? " (confirmed by the user)" : " (no user to confirm: headless run)"}: ${b.summary}`,
		"ACCEPTANCE CRITERIA:",
		...b.criteria.map((c, i) => `C${i + 1}. ${c}`),
		`CHECK: \`${b.check}\` (exit code 0 = the work is proven)`,
		...(b.assumptions.length ? ["ASSUMPTIONS:", ...b.assumptions.map((a) => `- ${a}`)] : []),
	].join("\n");
}

const WRITERS = new Set(["touch", "mkdir", "cp", "mv", "rm", "rmdir", "tee", "ln", "truncate", "dd", "install", "patch", "chmod", "chown", "unzip", "tar"]);
const GIT_READ = new Set(["status", "log", "diff", "show", "ls-files", "blame", "rev-parse", "grep", "branch", "remote"]);

/** Does this shell command change files? (Before the brief only looking is allowed.) */
export function writesFiles(cmd: string): boolean {
	// A heredoc body is data, not redirections: keep only the command line before it.
	for (const { raw, words: all } of simpleCommands(cmd.replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?(?:\n\2\s*(?:\n|$)|$)/g, "<<HEREDOC\n"))) {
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
