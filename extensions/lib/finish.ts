/**
 * "Done" means 100% done, measured on the change itself (the diff since the baseline checkpoint), not taken from
 * the model's word: stubs and TODOs left in code, tests skipped or weakened, errors silenced, debugging leftovers.
 * And what the model's own words give away: a hedge (it is guessing what the user wants) or an admission that
 * something was not done. Pure functions over text; the diff comes from checkpoint.diffSince.
 */
import { isCodePath, isTestPath } from "./flow.ts";

interface FileDiff {
	path: string;
	deleted: boolean;
	added: [number, string][];
	removed: string[];
}

export function parseDiff(diff: string): FileDiff[] {
	const files: FileDiff[] = [];
	let cur: FileDiff | undefined;
	let line = 0;
	for (const l of diff.split("\n")) {
		if (l.startsWith("diff --git ")) {
			cur = { path: / b\/(.+)$/.exec(l)?.[1] ?? "", deleted: false, added: [], removed: [] };
			files.push(cur);
		} else if (!cur) continue;
		else if (l.startsWith("deleted file mode")) cur.deleted = true;
		else if (l.startsWith("@@")) line = Number(/\+(\d+)/.exec(l)?.[1] ?? 0);
		else if (l.startsWith("+++") || l.startsWith("---")) continue;
		else if (l.startsWith("+")) cur.added.push([line++, l.slice(1)]);
		else if (l.startsWith("-")) cur.removed.push(l.slice(1));
		else if (l.startsWith(" ")) line++;
	}
	return files;
}

const TODO = /\b(TODO|FIXME|XXX|HACK)\b/;
const UNIMPLEMENTED = /raise NotImplementedError|throw new UnsupportedOperationException|throw new Error\(\s*["'`](?:not implemented|todo)/i;
const DEBUG_LEFT = /\bbreakpoint\(\)|\bpdb\.set_trace\(|^\s*import i?pdb\b|^\s*debugger;?\s*$|\bdbg!\(/;
const SKIPPED = /@pytest\.mark\.(skip|xfail)|\bpytest\.skip\(|@unittest\.skip|@(Disabled|Ignore)\b|\b(it|test|describe)\.(skip|only)\(|\bxit\(|\bxdescribe\(|@Test\(enabled\s*=\s*false/;
const ASSERTION = /\bassert\w*\b|\bexpect\(|assertThat\(|\.should\b|\bt\.(Error|Fatal)/;
const SILENT = /catch\s*\([^)]*\)\s*\{\s*\}|except[^:\n]*:\s*pass\b/;

/** What keeps a change from being finished, one line each (at most 12). */
export function unfinished(diff: string, check = ""): string[] {
	const out: string[] = [];
	for (const f of parseDiff(diff)) {
		if (!isCodePath(f.path)) continue;
		const test = isTestPath(f.path, check);
		if (f.deleted) {
			if (test) out.push(`${f.path}: a test file was deleted`);
			continue;
		}
		f.added.forEach(([n, text], i) => {
			const at = `${f.path}:${n}`;
			const shown = text.trim().slice(0, 80);
			const next = f.added[i + 1]?.[0] === n + 1 ? f.added[i + 1][1] : "";
			if (test) {
				if (SKIPPED.test(text)) out.push(`${at} skips a test: ${shown}`);
			} else if (TODO.test(text)) out.push(`${at} leaves a ${TODO.exec(text)?.[1]}: ${shown}`);
			else if (UNIMPLEMENTED.test(text)) out.push(`${at} is not implemented: ${shown}`);
			else if (DEBUG_LEFT.test(text)) out.push(`${at} is a debugging leftover: ${shown}`);
			else if (SILENT.test(text) || (/^\s*except\b[^:]*:\s*$/.test(text) && /^\s*pass\s*$/.test(next))) out.push(`${at} silences errors: ${shown}`);
			else if (/^\s*(async\s+)?def\s+\w+.*:\s*$/.test(text) && /^\s*(pass|\.\.\.)\s*(#.*)?$/.test(next)) out.push(`${at} has an empty body: ${shown}`);
		});
		if (test) {
			const lost = f.removed.filter((l) => ASSERTION.test(l)).length - f.added.filter(([, l]) => ASSERTION.test(l)).length;
			if (lost > 0) out.push(`${f.path}: ${lost} assertion(s) removed`);
		}
	}
	return out.slice(0, 12);
}

/** The text of an error a line raises or throws: `raise ValueError(f"...")`, `throw new Error("...")`. */
const RAISED = /\b(?:raise|throw\s+new)\s+[\w.]+\(\s*f?(["'`])((?:(?!\1).){8,}?)\1/;
const words = (message: string): string[] => message.toLowerCase().replace(/\$?\{[^}]*\}/g, " ").match(/[a-z]+/g) ?? [];

/** How many words two lists share in order (longest common subsequence). */
function shared(x: string[], y: string[]): number {
	let prev: number[] = new Array(y.length + 1).fill(0);
	for (const w of x) {
		const row = [0];
		for (let j = 0; j < y.length; j++) row.push(w === y[j] ? prev[j] + 1 : Math.max(prev[j + 1], row[j]));
		prev = row;
	}
	return prev[y.length];
}

/** How alike two messages are, 0-1: the share of their words they have in common, in order. */
function likeness(a: string, b: string): number {
	const x = words(a);
	const y = words(b);
	return x.length + y.length ? (2 * shared(x, y)) / (x.length + y.length) : 0;
}

/**
 * One kind of case worded twice: not the same words, but all but a word or two the same (seen live, iceberg-4748:
 * «Cannot update to a column that will be deleted» beside «Cannot update a column that will be deleted»), or the same
 * opening (3+ words) and a later word in common.
 */
function reworded(a: string, b: string): boolean {
	const x = words(a);
	const y = words(b);
	if (x.join(" ") === y.join(" ")) return false;
	if (Math.min(x.length, y.length) >= 4 && likeness(a, b) >= 0.8) return true;
	let k = 0;
	while (k < Math.min(x.length, y.length) && x[k] === y[k]) k++;
	const rest = new Set(y.slice(k).filter((w) => w.length >= 4));
	return k >= 3 && x.slice(k).some((w) => w.length >= 4 && rest.has(w));
}

/**
 * New error messages worded differently from an existing one for a similar case in the same file. Seen on a real
 * bug (iceberg-4748): the fix raised «Cannot update a column under a deleted parent» where the file already said
 * «Cannot update a column that will be deleted» for the same case, and the project's test matched the existing words.
 */
export function rewordedErrors(diff: string, read: (path: string) => string | null, check = ""): string[] {
	const out: string[] = [];
	for (const f of parseDiff(diff)) {
		if (f.deleted || !isCodePath(f.path) || isTestPath(f.path, check)) continue;
		const text = read(f.path);
		if (!text) continue;
		const added = new Set(f.added.map(([n]) => n));
		const existing = text
			.split("\n")
			.map((line, i) => [i + 1, RAISED.exec(line)?.[2]] as const)
			.filter((e): e is readonly [number, string] => !!e[1] && !added.has(e[0]));
		for (const [n, line] of f.added) {
			const mine = RAISED.exec(line)?.[2];
			// The closest one: «update to a column» is nearer «update a column» than «add to a column».
			const old = mine ? existing.filter(([, e]) => reworded(mine, e)).sort((p, q) => likeness(mine, q[1]) - likeness(mine, p[1]))[0] : undefined;
			if (old) out.push(`${f.path}:${n} words an error differently from line ${old[0]}, for what looks like the same kind of case: «${mine}» vs «${old[1]}». Code and tests may match the existing words: reuse them unless the case differs`);
		}
	}
	return out.slice(0, 4);
}

const HEDGE =
	/\b(?:i(?:'m| am) not (?:sure|certain)|not (?:sure|clear) (?:whether|if|what|how|which|why)|unclear (?:whether|if|what|how|which)|i(?:'ll| will) assume|assuming (?:that|the user|they)|i guess|(?:it is|it's) ambiguous|(?:is|are|was|were)(?:n't| not) specified|i don'?t know (?:whether|if|what|how|which))\b/i;
const CANNOT =
	/\b(?:i (?:could not|couldn'?t|was unable to|am unable to|can(?:not|'t))|(?:was|is) not (?:possible|able) to|you(?:'ll| will) (?:need|have) to|left (?:as )?(?:a )?todo|not (?:yet )?implemented|(?:skipped|skipping) (?:the|this|that)|out of scope)\b/i;

/** The sentence around the first match in the prose (code blocks are not words), or null. */
function sentenceOf(text: string, re: RegExp): string | null {
	const prose = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
	const m = re.exec(prose);
	if (!m) return null;
	const start = Math.max(...[".", "\n", "?", "!"].map((c) => prose.lastIndexOf(c, m.index))) + 1;
	const ends = [".", "\n", "?", "!"].map((c) => prose.indexOf(c, m.index + m[0].length)).filter((i) => i >= 0);
	return prose.slice(start, ends.length ? Math.min(...ends) + 1 : prose.length).trim().slice(0, 200);
}

/** The model is unsure what the user wants (a guess in the making). */
export const hedgeIn = (text: string) => sentenceOf(text, HEDGE);
/** The model says something was not done. */
export const cannotIn = (text: string) => sentenceOf(text, CANNOT);

const NAME = /\b[A-Za-z_][A-Za-z0-9_]{5,}\b/g;
const COMMON = new Set("return lambda import static public private protected string number boolean object values length append extend update delete insert select result except finally assert isinstance super".split(" "));

/**
 * Code the change left behind: a name the change stopped using in one place (a constant, a helper, a key) that other
 * lines of the changed files still use. Seen live (iceberg-4525): create_namespace stopped using
 * NAMESPACE_MINIMAL_PROPERTIES and always wrote the marker itself; the removal path 200 lines down still inserted it
 * again, so removing the last property crashed, and no test the model wrote went there. At most 4.
 */
const FN_HEAD = [
	/^(?:async\s+)?def\s+(\w+)/,
	/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/,
	/^(?:(?:public|private|protected|static|final|synchronized|abstract)\s+)+[\w<>[\],.? ]+\s(\w+)\s*\(/,
];
const BRANCH = /^(?:if|elif|else|while|for|except|case|catch|\}\s*(?:else|catch))\b/;

/**
 * Where line i (0-based) runs: the nearest enclosing branch above it and the function around it, read off the
 * indentation, e.g. " (under `if removed and not props` at line 9, in clear)". Seen live (iceberg-4525): told only that
 * sql.py:835 still used a name, the model reasoned the line was fine and stopped; it ran only when every property was
 * removed, which no test did.
 */
export function guardOf(lines: string[], i: number): string {
	const indent = (l: string) => l.length - l.trimStart().length;
	let level = indent(lines[i] ?? "");
	let cond = "";
	for (let j = i - 1; j >= 0 && level > 0; j--) {
		const t = lines[j].trim();
		if (!t || /^(#|\/\/|\*)/.test(t) || indent(lines[j]) >= level) continue;
		level = indent(lines[j]);
		const fn = FN_HEAD.map((re) => re.exec(t)).find(Boolean);
		if (fn) return cond ? ` (under ${cond}, in ${fn[1]})` : ` (in ${fn[1]})`;
		if (!cond && BRANCH.test(t)) cond = `\`${t.replace(/\s*[:{]\s*$/, "").slice(0, 120)}\` at line ${j + 1}`;
	}
	return cond ? ` (under ${cond})` : "";
}

export function ripples(diff: string, read: (path: string) => string | null, check = ""): string[] {
	const files = parseDiff(diff).filter((f) => isCodePath(f.path) && !f.deleted && !isTestPath(f.path, check));
	const added = new Set(files.flatMap((f) => f.added.flatMap(([, l]) => l.match(NAME) ?? [])));
	const out: string[] = [];
	for (const f of files) {
		const gone = [...new Set(f.removed.flatMap((l) => (l.trim().startsWith("#") || l.trim().startsWith("//") ? [] : (l.match(NAME) ?? []))))].filter(
			(n) => !added.has(n) && !COMMON.has(n.toLowerCase()) && (/[A-Z_]/.test(n.slice(1)) || n.length >= 8),
		);
		if (!gone.length) continue;
		for (const g of files) {
			const text = read(g.path);
			if (!text) continue;
			const mine = new Set(g.added.map(([n]) => n));
			const lines = text.split("\n");
			for (const name of gone) {
				const re = new RegExp(`\\b${name}\\b`);
				// Where the name is defined is not a use to check.
				const defines = new RegExp(`^\\s*(?:(?:export\\s+)?(?:const|let|var|def|class|function)\\s+)?${name}\\s*[:=(]`);
				const uses = lines.map((l, i) => [i + 1, l] as const).filter(([n, l]) => !mine.has(n) && re.test(l) && !defines.test(l) && !/^\s*(#|\/\/|\*)/.test(l));
				if (uses.length && uses.length <= 5 && out.length < 4)
					out.push(
						`${g.path}:${uses[0][0]} still uses ${name}, which your change stopped using in ${f.path}${guardOf(lines, uses[0][0] - 1)}: check that this code still agrees with your change (run that path in a test)`,
					);
			}
		}
	}
	return out;
}
