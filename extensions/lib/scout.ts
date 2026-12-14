/**
 * A scout: a question about the code answered in a fresh, separate context. The harness does the search
 * itself (fixed-string grep for the terms the model names, in the sandbox), then one model call that sees
 * only the question and those hits answers in a few lines with file:line references. The main context
 * gets the answer, never the search output, so a long hunt for "where is X validated" costs it a few lines.
 */
import type { Exec } from "./checkpoint.ts";

const EXCLUDE = ["node_modules", ".git", "__pycache__", ".venv", "venv", "dist", "build", "target", ".pytest_cache"];
export const MAX_TERMS = 5;
const MAX_HIT_LINES = 80;
const MAX_HIT_CHARS = 8000;
export const SCOUT_WORDS = 80;

export function scoutProblem(question: string, terms: string[]): string | null {
	if (question.trim().split(/\s+/).length < 3) return "question: what you want to know, in one sentence.";
	if (!terms.length || terms.length > MAX_TERMS) return `terms: 1-${MAX_TERMS} identifiers or exact strings to search for, e.g. ["validate_token", "AuthToken"].`;
	if (terms.some((t) => t.trim().length < 2 || t.includes("\n"))) return "terms: each at least 2 characters, one line.";
	return null;
}

/** file:line:text hits for the terms (fixed strings, case-sensitive), capped. */
export async function searchHits(exec: Exec, ws: string, terms: string[]): Promise<string> {
	const argv = ["grep", "-rnIF", "-m", "15", ...EXCLUDE.map((d) => `--exclude-dir=${d}`), ...terms.flatMap((t) => ["-e", t.trim()]), "."];
	const r = await exec(argv, ws, { timeoutMs: 30_000 });
	const lines = r.stdout
		.toString("utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l))
		.slice(0, MAX_HIT_LINES);
	const text = lines.join("\n");
	return text.length > MAX_HIT_CHARS ? `${text.slice(0, MAX_HIT_CHARS)}\n[… more hits cut]` : text;
}

export function scoutPrompt(question: string, hits: string): string {
	return (
		`Answer the question from the search hits below only. At most ${SCOUT_WORDS} words. ` +
		"Name the file:line of every place you rely on. If the hits do not answer it, say which term to search next.\n\n" +
		`QUESTION: ${question}\n\nSEARCH HITS (file:line:text):\n${hits}`
	);
}
