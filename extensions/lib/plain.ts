/**
 * Plain words for a user who does not program. The model keeps thinking and working in technical terms; what the
 * user reads is rewritten in everyday words and MEASURED by code: at most JARGON_MAX (5%) technical words.
 *
 * Clarification runs as a side conversation (sideChat) in fresh contexts; only its outcome reaches the main one:
 *   1. the model's technical question -> a plain question whose options map one to one to the technical ones
 *   2. the user picks one, leaves it to the model, says "I don't understand" (explained again, simpler), or
 *      explains in their own words
 *   3. their own words -> a technical decision plus what is still open (asked next, in plain words)
 *   4. teach-back: a fresh call that sees ONLY the technical decision says it back in plain words; the user
 *      confirms or corrects it. A wrong translation shows here, since the teach-back cannot echo the user's words.
 * It ends when the user has confirmed and nothing is open (both sides clear), or when the user leaves the rest
 * to the model. A rewrite that measures above JARGON_MAX is redone (naming the words to avoid); the plainest
 * attempt is kept, with a fixed glossary applied as the last resort.
 */
import { wordCount } from "./brief.ts";

export const JARGON_MAX = 0.05;

const LEXICON = new Set(
	(
		"api endpoint url uri http https json yaml yml xml csv html css sql regex regexp parse parser serialize deserialize schema payload metadata " +
		"function parameter param kwarg variable enum struct tuple dict dictionary hashmap null nil nan boolean bool int integer string bytes byte iterator iterable lambda closure callback async asynchronous threading mutex concurrency coroutine " +
		"traceback stacktrace runtime compiler interpreter syntax segfault typeerror valueerror keyerror " +
		"module dependency namespace sdk framework plugin middleware backend frontend " +
		"repo repository rebase git github diff deploy deployment docker kubernetes virtualenv venv pip npm yarn maven gradle pypi nodejs python java javascript typescript golang kotlin " +
		"cli stdout stderr stdin argv env config configuration dotenv " +
		"unittest pytest junit assert assertion regression refactor linter " +
		"cache timeout latency tcp udp dns ssl tls oauth jwt auth hash encrypt decrypt utf ascii unicode encoding encode decode " +
		"crud graphql rpc webhook boilerplate implementation interface abstraction inheritance polymorphism instantiate initialize init constructor getter setter " +
		"render dom debug debugger breakpoint logger idempotent deterministic recursion recursive iterate iteration whitespace newline delimiter timestamp utc timezone locale dataframe pandas numpy mutable immutable validator sanitize normalize substring"
	).split(" "),
);
const EVERYDAY_CAPS = new Set("I OK TV PC PDF USB ID AM PM US UK EU FAQ NOT AND OR NO YES ALL ONLY NEVER ANY EACH NEW NOW MUST DO ONE TWO".split(" "));
const MIXED_OK = new Set(["iphone", "ipad", "ebay", "youtube", "paypal", "linkedin", "whatsapp", "powerpoint", "macos", "ios"]);
const NUMBER = /^[$€£₹-]?\d+([.,:]\d+)*(%|k|m|st|nd|rd|th|am|pm|kg|km|cm|mm|ml|gb|mb|x|s|h|min)?$/i;

function stems(w: string): string[] {
	const b = w.replace(/'s$/, "");
	const out = [b];
	if (b.endsWith("ies")) out.push(`${b.slice(0, -3)}y`);
	if (b.endsWith("es")) out.push(b.slice(0, -2));
	if (b.endsWith("s")) out.push(b.slice(0, -1));
	if (b.endsWith("ed")) out.push(b.slice(0, -2), b.slice(0, -1));
	if (b.endsWith("ing")) out.push(b.slice(0, -3), `${b.slice(0, -3)}e`);
	return out;
}

function isJargon(tok: string): boolean {
	if (/^(e\.g|i\.e|etc|vs|a\.m|p\.m)\.?$/i.test(tok) || /^([A-Z]\.){2,}$/.test(tok)) return false;
	if (/[_{}[\]<>=\\|#$@^~;]|\(\)|::|->|=>/.test(tok) || /^--?[a-z]/i.test(tok)) return true; // code, flags
	if (/\w\.\w/.test(tok)) return true; // file.py, os.path
	if (/^[~/.]|\/.*[/.]/.test(tok)) return true; // paths (and/or, yes/no stay plain)
	if (/[a-z][A-Z]/.test(tok) && !MIXED_OK.has(tok.toLowerCase())) return true; // camelCase
	if (/^[A-Z]{2,}s?$/.test(tok) && !EVERYDAY_CAPS.has(tok) && !EVERYDAY_CAPS.has(tok.slice(0, -1))) return true; // API, JSON
	if (/[a-z]\d|\d[a-z]/i.test(tok)) return true; // utf8, v2
	return stems(tok.toLowerCase()).some((w) => LEXICON.has(w));
}

/** The technical words in `text`: code-shaped tokens, technical vocabulary, anything in backticks. */
export function jargonWords(text: string): string[] {
	const out: string[] = [];
	const prose = text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, (m) => {
		out.push(...(m.replace(/`/g, " ").match(/\S+/g) ?? ["`"]));
		return " ";
	});
	for (const raw of prose.match(/\S+/g) ?? []) {
		const tok = raw.replace(/^[("'“‘[{]+|[)"'”’\]}.,;:!?]+$/g, "");
		if (tok && !NUMBER.test(tok) && isJargon(tok)) out.push(tok);
	}
	return out;
}

/** Share of technical words (0..1). */
export function jargonShare(text: string): number {
	const n = wordCount(text);
	return n ? jargonWords(text).length / n : 0;
}

const GLOSSARY: [RegExp, string][] = [
	[/\bAPIs?\b/g, "connection"],
	[/\bend ?points?\b/gi, "web address"],
	[/\bURLs?\b/g, "web address"],
	[/\bJSON\b/g, "data file"],
	[/\bCSV\b/g, "spreadsheet file"],
	[/\bfunctions?\b/gi, "part of the program"],
	[/\bparameters?\b/gi, "setting"],
	[/\bstrings?\b/gi, "text"],
	[/\bintegers?\b/gi, "whole number"],
	[/\bbooleans?\b/gi, "yes-or-no value"],
	[/\bnull\b/gi, "empty"],
	[/\bpars(e|es|ed|ing)\b/gi, "read"],
	[/\bregex(es)?\b/gi, "text pattern"],
	[/\bconfig(uration)?s?\b/gi, "settings"],
	[/\bcache\b/gi, "saved copy"],
	[/\btimeouts?\b/gi, "time limit"],
	[/\basync(hronous)?\b/gi, "in the background"],
	[/\bdeploy(ment)?\b/gi, "put online"],
	[/\brepo(sitory)?\b/gi, "project folder"],
	[/\bdependenc(y|ies)\b/gi, "add-on"],
	[/\bmodules?\b/gi, "part of the program"],
	[/\bCLI\b/g, "command window"],
	[/\bstdout\b/gi, "screen"],
	[/\bstderr\b/gi, "error messages"],
	[/\bschema\b/gi, "layout"],
	[/\bdebug(ging)?\b/gi, "find the problem"],
	[/\bvariables?\b/gi, "value"],
	[/\bassert(ion)?s?\b/gi, "check"],
	[/\bpayload\b/gi, "data"],
	[/\bruntime\b/gi, "while it runs"],
	[/\bsyntax\b/gi, "wording"],
	[/\bimplementation\b/gi, "how it works"],
	[/\brefactor(ing)?\b/gi, "tidy up"],
	[/\bencoding\b/gi, "text format"],
	[/\btimestamps?\b/gi, "date and time"],
];

/** The last resort: technical words swapped for everyday ones by a fixed glossary, backticks dropped. */
export function swapJargon(text: string): string {
	let out = text.replace(/`([^`\n]*)`/g, "$1");
	for (const [re, plain] of GLOSSARY) out = out.replace(re, plain);
	return out;
}

/** One call in a fresh context: prompt in, text out. */
export type SideLLM = (prompt: string) => Promise<string>;
export interface SideUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string): Promise<string | undefined>;
}
export interface TechQuestion {
	question: string;
	options: string[];
}
interface PlainQuestion {
	question: string;
	options: string[];
}

/** Up to `tries` calls until the text measures at most JARGON_MAX; else the plainest, glossary applied if that helps. */
export async function measured<T>(
	llm: SideLLM,
	prompt: (avoid: string[]) => string,
	parse: (raw: string) => T | null,
	show: (v: T) => string,
	swap: (v: T) => T,
	tries = 3,
): Promise<{ value: T; share: number } | null> {
	let best: { value: T; share: number } | null = null;
	let avoid: string[] = [];
	for (let i = 0; i < tries; i++) {
		let raw: string;
		try {
			raw = await llm(prompt(avoid));
		} catch {
			break;
		}
		const v = parse(raw);
		if (!v) continue;
		const words = jargonWords(show(v));
		const share = words.length / Math.max(1, wordCount(show(v)));
		if (!best || share < best.share) best = { value: v, share };
		if (share <= JARGON_MAX) return best;
		avoid = [...new Set([...avoid, ...words])].slice(0, 20);
	}
	if (best) {
		const s = swap(best.value);
		const share = jargonShare(show(s));
		if (share < best.share) best = { value: s, share };
	}
	return best;
}

const AUDIENCE = "a person who has never programmed";
const RULES = "Everyday words only: no code, no file, function or program names, no technical terms or abbreviations. If it helps, use a short example from daily life.";
const avoidLine = (avoid: string[]) => (avoid.length ? `\nYour last version was too technical; do not use them: ${avoid.join(", ")}.` : "");

export function questionPrompt(q: TechQuestion, goal: string, simpler: boolean, avoid: string[]): string {
	const n = q.options.length;
	return (
		[
			`A developer is building this for ${AUDIENCE}: «${goal}»`,
			`The developer needs to ask them: «${q.question}»`,
			...(n ? ["The developer's options:", ...q.options.map((o, i) => `${i + 1}. ${o}`)] : []),
			"",
			simpler
				? `They did not understand the question. Explain it again, much more simply, with an example from daily life. ${RULES}`
				: `Rewrite the question${n ? " and each option" : ""} for them. ${RULES}`,
			`The question at most ${simpler ? 45 : 30} words${n ? "; each option at most 12 words, in the same order, with the same meaning" : ""}.`,
			`Reply with exactly ${n + 1} line${n ? "s" : ""} and nothing else:`,
			"Q: <the question>",
			...q.options.map((_, i) => `${i + 1}: <option ${i + 1}>`),
		].join("\n") + avoidLine(avoid)
	);
}

/** Drafting marks a rewrite leaves on a line (seen live: "(8 words)" after every option, options in quotes). */
const tidy = (l: string) =>
	l
		.replace(/\s*\((?:about |~)?\d+\s+words?\)/gi, "")
		.replace(/\s*[-–—]\s*(?:OK|okay|✓|✔)\.?\s*$/i, "")
		.trim()
		.replace(/^["“'«]+(.*?)["”'»]+$/, "$1")
		.trim();

export function parseQuestion(raw: string, n: number): PlainQuestion | null {
	const lines = raw
		.split("\n")
		.map((l) => l.trim().replace(/^[-*]\s*/, "").replace(/\*\*/g, ""))
		.filter(Boolean);
	const q = lines.find((l) => /^q\s*[:.)-]/i.test(l))?.replace(/^q\s*[:.)-]\s*/i, "");
	const question = q === undefined ? undefined : tidy(q);
	const options: string[] = [];
	for (let i = 1; i <= n; i++) {
		const l = lines.find((x) => new RegExp(`^${i}\\s*[:.)-]`).test(x));
		if (!l) return null;
		options.push(tidy(l.replace(/^\d+\s*[:.)-]\s*/, "")));
	}
	if (!question || META.test([question, ...options].join(" ")) || options.some((o) => !o) || new Set(options).size !== n) return null;
	return { question, options };
}

export function translatePrompt(q: TechQuestion, goal: string, talk: [string, string][]): string {
	return [
		`You are the developer, building: «${goal}»`,
		`You asked: «${q.question}»${q.options.length ? ` (your options were: ${q.options.join(" | ")})` : ""}`,
		"The person, who does not program, answered in plain words:",
		...talk.flatMap(([asked, said]) => [`- you asked: «${asked}»`, `  they said: «${said}»`]),
		"",
		"Write down what they want as a decision you can build from, in precise technical terms. Only what they said or clearly meant; add nothing.",
		"Reply with exactly two lines:",
		"DECISION: <one or two sentences>",
		"OPEN: <the one technical question that still blocks building it, or none>",
	].join("\n");
}

export function parseTranslation(raw: string): { decision: string; open: string | null } | null {
	const decision = /DECISION:\s*(.+)/i.exec(raw)?.[1]?.trim();
	if (!decision) return null;
	const open = /OPEN:\s*(.+)/i.exec(raw)?.[1]?.trim() ?? "";
	return { decision, open: !open || /^(none|no|nothing|n\/a|-)\.?$/i.test(open) ? null : open };
}

export function teachPrompt(decision: string, goal: string, simpler: boolean, avoid: string[]): string {
	return (
		[
			`A developer building «${goal}» wrote down this decision: «${decision}»`,
			`Say it back to ${AUDIENCE}, so they can check that it is what they want. ${RULES}`,
			simpler ? "They found your last version hard: say it much more simply, with an example from daily life, at most 50 words." : "One or two sentences, at most 40 words.",
			'Start with "So," and reply with that text only.',
		].join("\n") + avoidLine(avoid)
	);
}

/** Talk about the task instead of the text (seen live: Gemma left its drafting notes in the answer). */
const META = /\b(the prompt|the original|draft \d|drafting|rewrite it|the instructions|word count|let me re-?read)\b/i;

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** echo: the user's own request, which a rewrite sometimes repeats as its opening (seen live). */
export function parseText(raw: string, echo = ""): string | null {
	let t = tidy(raw.trim().replace(/^["«“']+|["»”']+$/g, "").trim());
	const goal = norm(echo);
	if (goal && norm(t).startsWith(goal)) {
		const words = goal.split(" ").length;
		const cut = [...t.matchAll(/[\p{L}\p{N}]+/gu)][words]?.index;
		t = cut === undefined ? "" : t.slice(cut).replace(/^[^\p{L}\p{N}]+/u, "");
	}
	return t && !META.test(t) ? t.slice(0, 900) : null;
}

const NUM = /([$€£₹]?)(\d+(?:[.,]\d+)?)(\s?%|\s?percent\b)?/gi;

/**
 * Numbers in a rewrite must be the source's, with the same kind: every number it shows appears in the source,
 * and a percentage stays a percentage, an amount an amount (seen live: "a 20% tip" became "a $20 tip").
 */
export function factsKept(source: string, text: string): boolean {
	const kinds = new Map<string, Set<string>>();
	for (const m of source.matchAll(NUM)) {
		const v = String(Number(m[2].replace(",", ".")));
		if (!kinds.has(v)) kinds.set(v, new Set());
		kinds.get(v)?.add(m[3] ? "%" : m[1] ? "$" : "");
	}
	for (const m of text.matchAll(NUM)) {
		const v = String(Number(m[2].replace(",", ".")));
		const k = kinds.get(v);
		if (!k) return false;
		const kind = m[3] ? "%" : m[1] ? "$" : "";
		if (kind === "%" && !k.has("%")) return false;
		if (kind === "$" && k.has("%") && !k.has("$")) return false;
	}
	return true;
}

/**
 * A rewrite measured for jargon. tries says what became of each attempt (empty, meta, facts, or its jargon share), so a
 * fallback in front of the user can be explained from the log. The fallback is shown when no attempt was usable.
 */
async function plainText(
	llm: SideLLM,
	prompt: (avoid: string[]) => string,
	fallback: string,
	source = fallback,
	echo = "",
): Promise<{ text: string; share: number; tries: string[] }> {
	const tries: string[] = [];
	const r = await measured(
		async (p) => {
			try {
				return await llm(p);
			} catch (e) {
				tries.push(`error ${String(e).slice(0, 60)}`);
				throw e;
			}
		},
		prompt,
		(raw) => {
			const t = parseText(raw, echo);
			const why = !raw.trim() ? "empty" : !t ? "meta" : !factsKept(source, t) ? "facts" : "";
			tries.push(why || `jargon ${jargonShare(t ?? "").toFixed(3)}`);
			return why ? null : t;
		},
		(t) => t,
		swapJargon,
	);
	const text = r?.value ?? swapJargon(fallback);
	return { text, share: r?.share ?? jargonShare(text), tries: r ? tries : [...tries, "fallback"] };
}

/** The brief, said in plain words (written from the brief alone), for the user to confirm. */
export function plainBrief(llm: SideLLM, brief: { summary: string; criteria: string[]; decisions?: string[] }, goal: string, simpler: boolean) {
	return plainText(
		llm,
		(avoid) =>
			[
				`A developer will build this for ${AUDIENCE}. Their request: «${goal}»`,
				`The developer's plan: ${brief.summary}`,
				"It is finished when:",
				...brief.criteria.map((c) => `- ${c}`),
				...(brief.decisions?.length ? ["Already agreed:", ...brief.decisions.map((d) => `- ${d}`)] : []),
				`Explain to them what will be made and how they will know it works, so they can say yes or correct it. ${RULES}`,
				simpler ? "They found your last version hard: much simpler, at most 70 words." : "At most 90 words.",
				'Start with "So," and reply with that text only.',
			].join("\n") + avoidLine(avoid),
		// No usable rewrite: the person's own request, not the developer's technical summary.
		`So, I will make what you asked for: «${goal}». You will see it work before I call it done.`,
		[goal, brief.summary, ...brief.criteria, ...(brief.decisions ?? [])].join("\n"),
	);
}

/** A message for the user, said again in plain words; what is not finished is said plainly too. */
/**
 * measured: facts the harness measured (the tests' result), which outrank the message: seen live, a bare list of
 * citations ("C1. split.py:24 (test_split.py:4)") was retold as "it failed in six spots" while every test passed.
 */
export function plainMessage(llm: SideLLM, message: string, goal: string, notDone: string[], measured: string[] = []) {
	return plainText(
		llm,
		(avoid) =>
			[
				`A developer working on «${goal}» wrote this message for ${AUDIENCE}:`,
				`«${message}»`,
				...(measured.length ? ["Measured by the computer, and true whatever the message seems to say:", ...measured.map((x) => `- ${x}`)] : []),
				...(notDone.length ? ["Not finished:", ...notDone.map((x) => `- ${x}`)] : []),
				`Rewrite it for them: what is done, what they can do now, ${notDone.length ? "what is not finished, " : ""}and keep every question it asks. ${RULES}`,
				"At most 80 words. Reply with that text only.",
			].join("\n") + avoidLine(avoid),
		`I worked on what you asked for: «${goal}».${notDone.length ? " Some parts are not finished yet." : ""}`,
		[goal, message, ...notDone, ...measured].join("\n"),
		goal,
	);
}

export const EXAMPLE_QUESTION = "Show me how you would use it: for each thing you want to do, what you would type or do, and what you expect to see.";

/** The user's example of use, as the technical acceptance check it means ("" when it could not be translated). */
export async function exampleOf(llm: SideLLM, goal: string, words: string): Promise<string> {
	const raw = await llm(translatePrompt({ question: "Give a concrete example of each use and the exact result you expect.", options: [] }, goal, [[EXAMPLE_QUESTION, words]])).catch(() => "");
	return parseTranslation(raw)?.decision ?? "";
}

/** A correction in the user's words, as the technical change it means ("" when it could not be translated). */
const RUNNABLE = /^(?:python3?|node|npm|npx|java|mvn|gradle|go|cargo|bash|sh|ruby|php|deno|bun|\.\/)(?:\s|$)/;
const TESTING = /\b(pytest|unittest|npm (?:run )?test|mvn test|go test|cargo test)\b/;

/**
 * The commands a person types to use the result, copied as written from the developer's message (at most 3, tests
 * left out). Seen live: told only "it's done", the person asked where the program was and how to start it.
 */
export function usageOf(message: string): string[] {
	const out: string[] = [];
	for (const m of message.matchAll(/```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g)) {
		for (const line of (m[1] ?? m[2]).split("\n")) {
			const c = line.trim().replace(/^\$\s+/, "");
			if (RUNNABLE.test(c) && !TESTING.test(c) && !c.includes("#") && c.length <= 120 && !out.includes(c)) out.push(c);
		}
	}
	return out.slice(0, 3);
}

export const USAGE_HEAD = "To use it, type:";

export const CASES_MAX = 3;
export const CASE_HINT = "(If it should show a message, tell me the exact words. Or say: you choose.)";

/**
 * Unusual situations a person who does not program never mentions unless asked (seen live: duplicates, a missing
 * item, zero people; the person knew the exact message every time). Plain questions, measured for jargon.
 */
export function casesPrompt(goal: string, plan: string, avoid: string[]): string {
	return (
		[
			`A developer is building this for ${AUDIENCE}: «${goal}»`,
			`The plan so far: «${plan}»`,
			`List up to ${CASES_MAX} unusual situations where the person must decide what it does or shows, and the plan does not say:`,
			"wrong or missing input, something that is not there, the same thing twice, nothing or zero, too much.",
			`Ask each as one short question to the person. ${RULES}`,
			"One per line, exactly: CASE: <question ending with ?>",
			"If nothing is left open, reply: NONE",
		].join("\n") + avoidLine(avoid)
	);
}

export function parseCases(raw: string): string[] | null {
	if (/^\s*NONE\b/i.test(raw)) return [];
	const qs = [...raw.matchAll(/^\s*CASE:\s*(.+\?)\s*$/gim)].map((m) => m[1].trim()).filter((q) => !META.test(q));
	return qs.length ? [...new Set(qs)].slice(0, CASES_MAX) : null;
}

export async function plainCases(llm: SideLLM, goal: string, plan: string): Promise<string[]> {
	const r = await measured(llm, (avoid) => casesPrompt(goal, plan, avoid), parseCases, (qs) => qs.join(" "), (qs) => qs.map(swapJargon));
	return r?.value ?? [];
}

/** The person's answers as testable criteria, their own words kept for anything shown. Left to the developer: skipped. */
export async function casesOf(llm: SideLLM, goal: string, talk: [string, string][]): Promise<string[]> {
	const raw = await llm(
		[
			`You are the developer, building: «${goal}»`,
			"You asked the person, who does not program, about unusual situations. They said:",
			...talk.flatMap(([asked, said]) => [`- you asked: «${asked}»`, `  they said: «${said}»`]),
			"",
			"Write each answer as one testable requirement in precise technical terms. Anything it must show uses their exact words, in quotes.",
			"Only what they said or clearly meant. If they left one to you, skip it.",
			"One per line, exactly: CASE: <requirement>",
		].join("\n"),
	).catch(() => "");
	return [...raw.matchAll(/^\s*CASE:\s*(.+?)\s*$/gim)].map((m) => m[1]).filter((c) => c && !META.test(c));
}

export async function translateCorrection(llm: SideLLM, brief: string, words: string, goal: string): Promise<string> {
	const raw = await llm(translatePrompt({ question: `Is this what you want? ${brief}`, options: [] }, goal, [["Is this what you want?", words]])).catch(() => "");
	const t = parseTranslation(raw);
	return t ? `${t.decision}${t.open ? ` Still open: ${t.open}` : ""}` : "";
}

export const PLAIN_EXTRA = ["I'm not sure: you choose", "Something else: I'll explain", "I don't understand the question"] as const;
export const TEACH = ["Yes, that's right", "Not quite: I'll explain", "Say it more simply"] as const;
export const BRIEF_PLAIN = ["Yes, that's it: start", "Not quite: I'll explain", "Say it more simply"] as const;
export const GO_ON = ["Let's keep going", "You decide the rest"] as const;
/** Translation rounds before the user is asked whether to go on. */
const ROUNDS = 4;

export interface Outcome {
	/** What the model builds from, in technical terms ("" = no answer). */
	decision: string;
	/** What the user picked or said, in their words. */
	said: string[];
	/** The user picked an option or confirmed the teach-back: both sides clear. */
	confirmed: boolean;
	/** The user left it to the model. */
	delegated: boolean;
	rounds: number;
	/** The highest share of technical words the user was shown. */
	share: number;
}

/** The clarification as a side conversation in plain words (see the header). */
export async function sideChat(llm: SideLLM, ui: SideUI, q: TechQuestion, goal: string): Promise<Outcome> {
	const out: Outcome = { decision: "", said: [], confirmed: false, delegated: false, rounds: 0, share: 0 };
	const plainOf = async (tq: TechQuestion, simpler: boolean): Promise<PlainQuestion> => {
		const r = await measured(
			llm,
			(avoid) => questionPrompt(tq, goal, simpler, avoid),
			(raw) => parseQuestion(raw, tq.options.length),
			(p) => [p.question, ...p.options].join("\n"),
			(p) => ({ question: swapJargon(p.question), options: p.options.map(swapJargon) }),
		);
		const plain = r?.value ?? { question: swapJargon(tq.question), options: tq.options.map(swapJargon) };
		out.share = Math.max(out.share, r?.share ?? jargonShare([plain.question, ...plain.options].join("\n")));
		return plain;
	};
	let plain = await plainOf(q, false);
	let typed = "";
	for (let simpler = 0; !typed; ) {
		const choice = await ui.select(plain.question, [...plain.options, ...PLAIN_EXTRA]);
		if (choice === undefined) return out;
		const i = plain.options.indexOf(choice);
		if (i >= 0) return { ...out, decision: q.options[i], said: [choice], confirmed: true };
		if (choice === PLAIN_EXTRA[0]) return { ...out, delegated: true, said: [choice] };
		if (choice === PLAIN_EXTRA[2] && simpler < 2) {
			simpler++;
			plain = await plainOf(q, true);
			continue;
		}
		typed = ((await ui.input(choice === PLAIN_EXTRA[2] ? "Tell me in your own words what you want here." : plain.question)) ?? "").trim();
		if (!typed) return out;
	}
	const talk: [string, string][] = [[plain.question, typed]];
	out.said.push(typed);
	let decision = "";
	for (;;) {
		out.rounds++;
		const t = parseTranslation(await llm(translatePrompt(q, goal, talk)).catch(() => ""));
		if (!t) return { ...out, decision: decision || `the user said, in their own words: «${out.said.join(" / ")}»` };
		decision = t.decision;
		if (t.open && out.rounds < ROUNDS) {
			const follow = await plainOf({ question: t.open, options: [] }, false);
			const said = ((await ui.input(follow.question)) ?? "").trim();
			if (said) {
				talk.push([follow.question, said]);
				out.said.push(said);
				continue;
			}
		}
		// Teach-back, written from the technical decision alone.
		for (let tries = 0; ; tries++) {
			const back = await plainText(llm, (avoid) => teachPrompt(decision, goal, tries > 0, avoid), `So, ${decision}`, `${goal}\n${decision}`);
			out.share = Math.max(out.share, back.share);
			const choice = await ui.select(back.text, [...TEACH]);
			if (choice === TEACH[0]) return { ...out, decision, confirmed: true };
			if (choice === TEACH[2] && tries < 2) continue;
			if (choice === undefined) return { ...out, decision };
			const fix = ((await ui.input("What should be different? Say it in your own words.")) ?? "").trim();
			if (!fix) return { ...out, decision };
			talk.push([back.text, fix]);
			out.said.push(fix);
			break;
		}
		if (out.rounds % ROUNDS === 0) {
			const go = await ui.select("We have gone back and forth a few times. What now?", [...GO_ON]);
			if (go !== GO_ON[0]) return { ...out, decision, delegated: true };
		}
	}
}
