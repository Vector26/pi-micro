/**
 * Tests for the tests. The same small model writes the code and the tests that judge it, so a green
 * check proves little on its own: a test that asserts nothing is green too. At REVIEW the harness
 * plants one small bug at a time (a flipped comparison, a swapped boolean, an off-by-one) in the code
 * the run changed, in a throwaway copy of the project, and runs the brief's check against each.
 * A mutant the check does not catch ("survives") marks behaviour no test pins down.
 * Line-based and language-agnostic; comments and string literals are skipped roughly. Fails open.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import type { CheckRunner } from "./check.ts";

export interface Mutant {
	/** Path relative to the workspace. */
	file: string;
	/** 1-based line. */
	line: number;
	from: string;
	to: string;
	/** The file's whole text with this one change. */
	text: string;
}

/** Operators, most informative first. Each pattern must not touch longer operators (<= vs <, == vs =). */
const OPS: [RegExp, string, string][] = [
	[/(?<![=!<>])==(?!=)/, "==", "!="],
	[/!=(?!=)/, "!=", "=="],
	[/(?<![<=])<=(?!=)/, "<=", "<"],
	[/(?<![>=])>=(?!=)/, ">=", ">"],
	[/(?<![<>=\-])<(?![<=\-])/, "<", "<="],
	[/(?<![<>=\-])>(?![>=])/, ">", ">="],
	[/\band\b/, "and", "or"],
	[/\bor\b/, "or", "and"],
	[/&&/, "&&", "||"],
	[/\|\|/, "||", "&&"],
	[/\bTrue\b/, "True", "False"],
	[/\bFalse\b/, "False", "True"],
	[/\btrue\b/, "true", "false"],
	[/\bfalse\b/, "false", "true"],
	[/ \+ 1\b/, " + 1", " - 1"],
	[/ - 1\b/, " - 1", " + 1"],
];

const SKIP_LINE = /^\s*(#|\/\/|\*|\/\*|import\b|from\s+\S+\s+import\b|def\s|class\s|@|"""|''')/;

/** Code with string literals and a trailing comment blanked, so a match is in code. */
function codePart(line: string): string {
	return line
		.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, (m) => " ".repeat(m.length))
		.replace(/\s(#|\/\/).*$/, (m) => " ".repeat(m.length));
}

/** Every single-site mutant of `text`, in file order. */
export function mutantsOf(file: string, text: string): Mutant[] {
	const lines = text.split("\n");
	const out: Mutant[] = [];
	lines.forEach((line, i) => {
		if (SKIP_LINE.test(line) || line.length > 300) return;
		const code = codePart(line);
		for (const [re, from, to] of OPS) {
			const m = re.exec(code);
			if (!m) continue;
			const changed = line.slice(0, m.index) + to + line.slice(m.index + from.length);
			const copy = [...lines];
			copy[i] = changed;
			out.push({ file, line: i + 1, from, to, text: copy.join("\n") });
			break; // one mutant per line: spread them over the code
		}
	});
	return out;
}

/** The lines a diff (`git diff -U0`) adds or changes, by file, numbered as in the new file. */
export function changedLines(diff: string): Map<string, Set<number>> {
	const out = new Map<string, Set<number>>();
	let lines: Set<number> | undefined;
	for (const l of diff.split("\n")) {
		if (l.startsWith("+++ ")) {
			const f = /^\+\+\+ b\/(.+)$/.exec(l)?.[1];
			lines = f ? (out.get(f) ?? new Set<number>()) : undefined;
			if (f && lines) out.set(f, lines);
			continue;
		}
		const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
		if (h && lines) for (let i = 0; i < (h[2] === undefined ? 1 : Number(h[2])); i++) lines.add(Number(h[1]) + i);
	}
	return out;
}

/** At most `max` mutants spread evenly over all candidates (deterministic). */
export function pickMutants(all: Mutant[], max: number): Mutant[] {
	if (all.length <= max) return all;
	const step = all.length / max;
	return Array.from({ length: max }, (_, k) => all[Math.floor(k * step)]);
}

/** Only caches: the project's own environment (.venv, node_modules, a Maven repo) must come along, or the check cannot run. */
const COPY_SKIP = new Set([".git", "__pycache__", ".pytest_cache"]);

/**
 * Runs the check against each mutant in a throwaway copy of `ws`: how many were tried, and the survivors, one line each.
 * `files` are absolute paths of the code (not tests) the run changed; `changed`, when known, the lines it changed in
 * them by relative path: only those get mutants (a survivor in code the work never touched is not its gap).
 */
export async function survivors(
	run: CheckRunner,
	ws: string,
	check: string,
	files: string[],
	max: number,
	timeoutMs: number,
	changed?: Map<string, Set<number>>,
): Promise<{ tried: number; lines: string[] }> {
	if (max <= 0 || !files.length) return { tried: 0, lines: [] };
	const all: Mutant[] = [];
	for (const f of files) {
		try {
			all.push(...mutantsOf(relative(ws, f), readFileSync(f, "utf8")));
		} catch {
			/* deleted since: nothing to mutate */
		}
	}
	const picked = pickMutants(changed ? all.filter((m) => changed.get(m.file)?.has(m.line)) : all, max);
	if (!picked.length) return { tried: 0, lines: [] };
	const copy = mkdtempSync(join(tmpdir(), "pi-micro-mutants-"));
	const out: string[] = [];
	try {
		cpSync(ws, copy, { recursive: true, filter: (src) => !COPY_SKIP.has(basename(src)) });
		for (const m of picked) {
			const target = join(copy, m.file);
			const original = readFileSync(target, "utf8");
			writeFileSync(target, m.text);
			try {
				const r = await run(check, copy, timeoutMs);
				// Only a passing check means the bug went unnoticed; a hang or crash counts as caught.
				if (r.ok) out.push(`${m.file}:${m.line}: \`${m.from}\` -> \`${m.to}\` and the check still passes`);
			} finally {
				writeFileSync(target, original);
			}
		}
	} catch {
		/* fail open */
	} finally {
		rmSync(copy, { recursive: true, force: true });
	}
	return { tried: picked.length, lines: out };
}

/** The REVIEW block, or "" when every mutant was caught. */
export function mutantBlock(lines: string[], tried: number): string {
	if (!lines.length) return "";
	return (
		`\n[pi-micro MUTANTS] Measured by the harness: it planted ${tried} small bugs one at a time in the code you changed; these ${lines.length} went unnoticed, so no test pins that behaviour:\n` +
		`${lines.map((l) => `- ${l}`).join("\n")}\nFor each: add an assertion that fails on it, or say in one line why that behaviour does not matter.`
	);
}
