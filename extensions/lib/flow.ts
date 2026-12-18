/**
 * The engineering process as a fixed path the harness walks the model through. The model is
 * never asked to remember a method: each call ends with one line naming the phase and the one
 * thing to do, the phase decides which tools it sees, and the harness moves to the next phase
 * itself from facts it measures (brief recorded, plan on the agenda, the check's exit code).
 *
 *   no brief                  -> UNDERSTAND  ask (UI) or call brief; nothing can change
 *   no plan                   -> PLAN        agenda op=plan; nothing can change
 *   open step, no failing test-> TEST        only test files can change
 *   open step, check failing  -> BUILD       any change; check passes -> step closed by the harness
 *   all steps closed          -> REVIEW      every criterion against the code, once
 *   reviewed                  -> DONE        final answer
 *
 * "No failing test" = the check passes, or it fails while the project has no test file yet
 * (a new project: the failure is "no tests", not a test describing the step).
 */
import { readdirSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { activePath, clip, leafItems, type MicroState, openItems } from "./agenda.ts";
import type { CheckResult } from "./check.ts";
import { simpleCommands, withoutHeredocBodies, writesTo } from "./danger.ts";

export type Phase = "understand" | "plan" | "test" | "build" | "review" | "done";

export interface FlowFacts {
	check?: CheckResult;
	/** A test file changed during the current step. */
	stepTests: boolean;
	/** The workspace holds at least one test file. */
	hasTests: boolean;
	reviewed: boolean;
	/** Changes in a row after which the check still failed (BUILD). */
	redStreak: number;
}

export function phaseOf(s: MicroState, f: FlowFacts): Phase | null {
	if (!s.goal) return null;
	if (!s.brief) return "understand";
	if (s.agenda.length === 0) return "plan";
	if (openItems(s).length > 0) return f.check && !f.check.ok && (f.stepTests || f.hasTests) ? "build" : "test";
	return f.reviewed ? "done" : "review";
}

const READ_ONLY = ["read", "bash", "grep", "find", "ls", "propose_action", "scout", "research", "lookup"];
/** Tools the model is shown per phase (null: all). Fewer choices, fewer wrong turns. */
export const TOOLS_FOR: Record<Phase, string[] | null> = {
	understand: [...READ_ONLY, "ask", "brief", "clone"],
	plan: [...READ_ONLY, "ask", "agenda", "brief", "clone"],
	test: null,
	build: null,
	review: null,
	done: null,
};

/** Drops the tools the phase does not use from an OpenAI-style request, or undefined to keep it. */
export function filterTools(payload: unknown, phase: Phase | null): Record<string, unknown> | undefined {
	const allowed = phase ? TOOLS_FOR[phase] : null;
	const p = payload as Record<string, unknown> | undefined;
	if (!allowed || !p || !Array.isArray(p.tools)) return undefined;
	const name = (t: { name?: string; function?: { name?: string } }) => t.function?.name ?? t.name ?? "";
	const tools = (p.tools as Array<{ name?: string; function?: { name?: string } }>).filter((t) => allowed.includes(name(t)));
	return tools.length === p.tools.length ? undefined : { ...p, tools };
}

/**
 * Phases where a reply without a tool call is never the right move: the harness would only send the model
 * back. Headless only: with a user present, a question is a legitimate stop.
 */
export function mustAct(phase: Phase | null, ui: boolean): boolean {
	return !ui && (phase === "plan" || phase === "test" || phase === "build");
}

/**
 * Constrained decoding: `tool_choice: "required"` on an OpenAI-style request. llama.cpp then samples under
 * a strict (not lazy) grammar built from the tool list: the reply cannot end until it holds a well-formed
 * call to one of the offered tools, so a tool call typed as prose, or a stop with "I will now...", cannot
 * be produced at all. Undefined: leave the payload as it is.
 */
export function requireToolCall(model: unknown, payload: unknown, phase: Phase | null, ui: boolean): Record<string, unknown> | undefined {
	const m = model as { api?: string } | undefined;
	const p = payload as Record<string, unknown> | undefined;
	if (!mustAct(phase, ui) || m?.api !== "openai-completions" || !p || typeof p !== "object") return undefined;
	if (!Array.isArray(p.tools) || !p.tools.length || "tool_choice" in p) return undefined;
	return { ...p, tool_choice: "required" };
}

/**
 * The failure with what changes run to run taken out (timings, addresses, counts of passed tests), so the
 * same failure twice gives the same signature even when the output around it differs.
 */
export function failureSignature(tail: string): string {
	return tail
		.split("\n")
		.filter((l) => !/^\s*$/.test(l) && !/^=+ .*(passed|failed|error).* in [\d.]+s/.test(l))
		.map((l) => l.replace(/0x[0-9a-f]+/gi, "0x").replace(/\b\d+(\.\d+)?(ms|s)\b/g, "T").replace(/\b\d+ passed\b/g, "N passed"))
		.join("\n")
		.trim();
}

function stepLabel(s: MicroState): string {
	const { task } = activePath(s);
	const all = leafItems(s);
	const n = task ? all.indexOf(task) + 1 : 0;
	return task ? `STEP ${n}/${all.length} «${clip(task.text, 100)}»` : "STEP ?";
}

/** The one instruction for this call. */
export function phaseLine(phase: Phase, s: MicroState, f: FlowFacts, ui: boolean): string {
	switch (phase) {
		case "understand":
			return ui
				? "UNDERSTAND: unclear what to build? Call ask: one question with 2-4 short options for each open point that changes the result (at most 5). Clear? Call brief."
				: "UNDERSTAND: nobody can answer questions in this run. Read what you need, then call brief (open points go in assumptions).";
		case "plan":
			return (
				"PLAN: call agenda op=plan with 1-6 steps, each a behaviour the code must have. Every step starts with a failing test and closes when it passes, " +
				"so reproducing, finding the code and checking are part of each step, not steps. New code: step 1 is the smallest version that runs end to end, " +
				"then one feature per step. A bug: one step per wrong behaviour."
			);
		case "test":
			return `${stepLabel(s)} · TEST: write a test that fails until this step works. Only test files can change now.`;
		case "build": {
			const last = clip(f.check?.tail.split("\n").pop() ?? "", 140);
			const stuck =
				f.redStreak >= 3
					? ` ${f.redStreak} changes and the check still fails: stop editing, read the failure, name its cause in one line, then change one thing. If the failure does not show its cause (an empty reply, a dropped connection), make it show: call the failing code directly in a few lines and print the full error. A test can be wrong too: if what it expects contradicts the goal's words, fix the test.`
					: "";
			const missing = f.check?.code === 126 || f.check?.code === 127 ? " The check command itself is not found: call brief again with a check that runs." : "";
			return `${stepLabel(s)} · BUILD: make the check pass with the least code. CHECK FAILING — ${last}.${missing}${stuck}`;
		}
		case "review":
			return "REVIEW: every step passes. Check each criterion below against the code, fix any gap, remove what was not asked for, then answer.";
		case "done":
			return "DONE: give the user the final answer in under 100 words.";
	}
}

/** The REVIEW checklist, shown once when the last step closes. */
export function reviewList(s: MicroState): string {
	const criteria = s.brief?.criteria.map((c, i) => `C${i + 1}. ${c}`).join("\n") ?? "";
	return `[pi-micro REVIEW] Goal (verbatim): «${s.goal}»\n${criteria}\nOne line per criterion: where it is done and which test proves it.`;
}

const TOOL_NAMES = "brief|agenda|write|edit|read|bash|propose_action";
const TEXT_CALL = new RegExp(`\\b(${TOOL_NAMES})\\s*\\(\\s*\\w+\\s*=|"name"\\s*:\\s*"(${TOOL_NAMES})"|<tool_call>\\s*\\{?\\s*"?(${TOOL_NAMES})?|"(?:old|new)Text"\\s*:|<(${TOOL_NAMES})>`);

/**
 * Gemma 4's own tool-call markup left in the reply or the reasoning (`<|tool_call>call:bash{command:<|"|>ls<|"|>}<tool_call|>`):
 * the server takes tool calls only from the reply proper, so it never ran (seen live: in the reasoning, then a stop).
 */
const NATIVE_CALL = /<\|tool_call>\s*call:(\w+)(\{[\s\S]*?\})?\s*(?:<tool_call\|>|$)/;

/** A tool call in the model's own markup: its name and a readable copy, or null. */
export function nativeToolCall(s: string): { name: string; call: string } | null {
	const m = NATIVE_CALL.exec(s);
	if (!m) return null;
	const args = (m[2] ?? "").replaceAll('<|"|>', '"');
	return { name: m[1], call: `${m[1]} ${args.length > 300 ? `${args.slice(0, 300)}…` : args}`.trim() };
}

/** A tool call the model wrote as text (it never runs): the tool's name, or null. */
export function textToolCall(reply: string): string | null {
	const m = TEXT_CALL.exec(reply);
	return m ? (m[1] ?? m[2] ?? m[3] ?? m[4] ?? (m[0].startsWith('"') ? "edit" : "tool")) : null;
}

const CODE_EXT = new Set([".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".go", ".rs", ".java", ".kt", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rb", ".php", ".swift", ".sh", ".lua"]);

export function isCodePath(p: string): boolean {
	return CODE_EXT.has(extname(p).toLowerCase());
}

const TEST_DIR = /(^|\/)(tests?|spec|__tests__)\//i;
const TEST_FILE = /^(test_.+|.+_(test|spec)\.[a-z]+|.+\.(test|spec)\.[a-z]+|tests?\.py|conftest\.py)$/i;

/** A test file by convention, or a file the brief's check command names. */
export function isTestPath(p: string, check = ""): boolean {
	const rel = p.replace(/^\.\//, "");
	if (TEST_DIR.test(rel) || TEST_FILE.test(basename(rel))) return true;
	return check.split(/\s+/).some((w) => w && basename(w) === basename(rel) && isCodePath(w));
}

/** Files a shell command writes, as far as its text shows: redirects, tee, sed -i, cp/mv targets, touch. */
export function writeTargets(cmd: string): string[] {
	const out: string[] = [];
	// Quote-aware: a newline or ; inside a quoted script is not a command boundary. Seen live (iceberg-4748): a multi-line
	// `sed -i '/x/a \\<newline>    def f(self): ...' schema.py` changed code while the test-first gate saw no target.
	for (const { words: w, redirects } of simpleCommands(withoutHeredocBodies(cmd))) {
		// Standard output only: `2>err.log` keeps messages, it does not write the work.
		for (const r of redirects) if (writesTo(r) && (r.fd === "" || r.fd === "1")) out.push(r.target);
		const args = w.slice(1).filter((a) => !a.startsWith("-"));
		if (w[0] === "tee" || w[0] === "touch") out.push(...args);
		else if (w[0] === "sed" && w.some((a) => /^-i/.test(a))) out.push(...args.slice(1));
		else if ((w[0] === "cp" || w[0] === "mv") && args.length >= 2) out.push(args[args.length - 1]);
	}
	return out;
}

const SKIP = new Set(["node_modules", "__pycache__", "venv", ".venv", "dist", "build", "target"]);

/** Whether the workspace holds a test file (depth-limited walk). */
export function hasTestFiles(dir: string, check = "", depth = 4, rel = ""): boolean {
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(join(dir, rel), { withFileTypes: true });
	} catch {
		return false;
	}
	for (const e of entries) {
		if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
		const p = rel ? `${rel}/${e.name}` : e.name;
		if (e.isFile() && isCodePath(p) && isTestPath(p, check)) return true;
	}
	if (depth <= 0) return false;
	return entries.some((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name) && hasTestFiles(dir, check, depth - 1, rel ? `${rel}/${e.name}` : e.name));
}

/**
 * A plan step that is an activity every step already holds, not a behaviour of the code: reproducing the bug (the
 * failing test a step starts with), finding the code, checking the fix (the check that closes the step). Seen live
 * (iceberg-4701, dev): planned «Create a reproduction script that fails», «Locate the rebinding logic», «Implement the
 * fix», «Verify the fix»; step 1 could only close on a passing check, so the model made the script expect the bug.
 */
const ACTIVITY = new RegExp(
	[
		String.raw`^(?:re)?produc(?:e|ing)\b|^(?:investigate|analy[sz]e|understand|explore|research|debug|locate)\b|^look\s+(?:at|for|into)\b`,
		String.raw`^(?:create|write|add|make|build)\s+(?:an?\s+|the\s+)?(?:\w+\s+)?(?:reproduction|repro|reproducer)\b`,
		String.raw`^(?:find|identify|inspect|examine|review|read|study|trace)\b.*\b(?:code|logic|function|method|class|module|implementation|source|cause|bug|issue|where|how|location)\b`,
		String.raw`^(?:verify|confirm|check|validate|test|run|re-?run)\b.*\b(?:fix|change|changes|tests?|suite|reproduction|repro|script|works|passes|regressions?)\b`,
	].join("|"),
	"i",
);

/**
 * The steps of a plan split into behaviours and activities (see ACTIVITY). A plan of activities only becomes one step:
 * the goal's summary.
 */
export function planSteps(items: string[], summary: string): { steps: string[]; dropped: string[] } {
	const strip = (t: string) => t.replace(/^\s*(?:(?:step\s*)?\d+[.):]\s*|[-*]\s*)?(?:(?:first|then|next|finally|now)[,:]?\s+)?/i, "");
	const dropped = items.filter((t) => ACTIVITY.test(strip(t)));
	const steps = items.filter((t) => !ACTIVITY.test(strip(t)));
	return { steps: steps.length || !dropped.length ? steps : [clip(summary || dropped.join("; "), 160)], dropped };
}

/**
 * A failure where the test ran and found the code doing something else (an assertion, "expected X, got Y"), not one where
 * the test or the build broke first. Only then does the test state a behaviour the code lacks.
 */
const ASSERTED = new RegExp(
	[
		String.raw`AssertionError|AssertionFailedError|^E\s+assert\b|assertion (?:\x60[^\x60]*\x60 )?failed|expected:<[\s\S]*?> but was:<`,
		String.raw`Expected:[^\n]*\n\s*Received:|Failure\/Error: expect|^\s*--- FAIL: `,
		String.raw`\bexpected\b[^\n]{0,200}?\b(?:but\s+)?(?:got|was|received|found|actual)\b|\bgot\b[^\n]{0,200}?\bwant(?:ed)?\b`,
	].join("|"),
	"im",
);
const BROKE_FIRST = /\[build failed\]|\b(?:ImportError|ModuleNotFoundError|SyntaxError|IndentationError|TypeError|AttributeError|NameError)\b|ERROR collecting|error: could not compile|cannot find symbol|COMPILATION ERROR/;

export function assertionFailure(tail: string): boolean {
	return ASSERTED.test(tail) && !BROKE_FIRST.test(tail);
}

const CHANGE_VERBS = "fix|implement|add|change|update|make|remove|delete|refactor|create|write|build|support|handle|rename|replace|correct|resolve|improve|convert|migrate";

/**
 * Whether a request asks for a change: one of its sentences starts with an imperative change verb ("Fix the following
 * issue", "Please add a test", "Can you create tool.py"). Seen live (iceberg-4748): the model wrote its brief as text in
 * UNDERSTAND and the run ended after 77 s as if a question had been answered. A question ("Where is X computed?",
 * "How do I fix this?") is not a change request.
 */
export function asksForChange(request: string): boolean {
	return request
		.split(/(?<=[.!?:])\s+|\n+/)
		.map((s) => s.trim())
		.some((s) => !s.endsWith("?") && new RegExp(`^(?:please\\s+|(?:can|could|would)\\s+you\\s+)?(?:${CHANGE_VERBS})\\b`, "i").test(s));
}
