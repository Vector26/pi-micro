/**
 * Context budget, three tiers:
 *  0. ageToolResults: per LLM call, clip old tool outputs (ephemeral, not persisted). The
 *     boundary moves in steps of `keep`, so the prompt prefix (and the KV cache) changes
 *     once every `keep` tool calls instead of on every call.
 *  1. virtual cut: mid-run, when the context fills up or a milestone closes, everything
 *     before a cut point is replaced (in what the model sees, not in the session) by an
 *     agenda checkpoint. The cut and its summary are frozen until the next cut, so the
 *     prefix stays cache-stable. pi cannot compact mid-run without aborting; this can.
 *  2. persisted compaction (pi's threshold/overflow/manual) uses the same buildSummary.
 * buildSummary is organised by the agenda: goal and user instructions verbatim, finished
 * milestones collapsed to one line, the active milestone expanded.
 */
import { renderBrief } from "./brief.ts";
import { activePath, clip, type MicroState, renderAgenda } from "./agenda.ts";

type Block = { type: string; text?: string };
type Msg = { role: string; content?: unknown; [k: string]: unknown };

const AGE_MIN_CHARS = 700;
const HEAD = 400;
const TAIL = 200;

export function agedCount(results: number, keep: number): number {
	if (results <= keep) return 0;
	return Math.floor((results - keep) / keep) * keep;
}

function clipBlock(text: string): string {
	if (text.length <= AGE_MIN_CHARS) return text;
	const hidden = text.length - HEAD - TAIL;
	return `${text.slice(0, HEAD)}\n…[pi-micro: ${hidden} chars of an old tool result hidden; re-run or re-read if you need them]…\n${text.slice(-TAIL)}`;
}

/** Mutates and returns `messages` (pi hands the context hook a deep copy). */
export function ageToolResults<T extends Msg>(messages: T[], keep: number): { messages: T[]; aged: number } {
	const idx: number[] = [];
	messages.forEach((m, i) => {
		if (m.role === "toolResult") idx.push(i);
	});
	const n = agedCount(idx.length, keep);
	let aged = 0;
	for (const i of idx.slice(0, n)) {
		const content = messages[i].content;
		if (!Array.isArray(content)) continue;
		for (const block of content as Block[]) {
			if (block.type === "text" && typeof block.text === "string" && block.text.length > AGE_MIN_CHARS) {
				block.text = clipBlock(block.text);
				aged++;
			}
		}
	}
	return { messages, aged };
}

/**
 * Add harness text to the end of the context without breaking role order: appended to the
 * last tool result or user message when possible (template-safe for local chat formats).
 */
export function appendToTail<T extends Msg>(messages: T[], text: string): T[] {
	const last = messages[messages.length - 1];
	if (last && (last.role === "toolResult" || last.role === "user" || last.role === "custom")) {
		if (typeof last.content === "string") last.content = `${last.content}\n\n${text}`;
		else if (Array.isArray(last.content)) (last.content as Block[]).push({ type: "text", text: `\n\n${text}` });
		else last.content = text;
		return messages;
	}
	messages.push({ role: "custom", customType: "pi-micro-steer", content: text, display: false, timestamp: Date.now() } as unknown as T);
	return messages;
}

/**
 * Index of the first kept message in the full (append-only during a run) message list.
 * role + ts identify that message, so a replaced list (compaction, /tree) voids the cut.
 */
export interface VirtualCut {
	index: number;
	role: string;
	ts: unknown;
	summary: string;
}

export function makeCut(messages: Msg[], index: number, summary: string): VirtualCut {
	return { index, role: messages[index].role, ts: messages[index].timestamp, summary };
}

export function cutValid(messages: Msg[], cut: VirtualCut): boolean {
	const m = messages[cut.index];
	return cut.index > 0 && !!m && m.role === cut.role && m.timestamp === cut.ts;
}

/** Valid first message after a cut: never a tool result (it must follow its tool call). */
function cutable(m: Msg | undefined): boolean {
	return !!m && (m.role === "assistant" || m.role === "user" || m.role === "custom");
}

/**
 * Cut point for a milestone that closed in tool call `toolCallId`: the assistant message that
 * made the call, so the model still sees the closing call and its fresh agenda. -1 if absent.
 */
export function boundaryAt(messages: Msg[], toolCallId: string): number {
	const i = messages.findIndex((m) => m.role === "toolResult" && m.toolCallId === toolCallId);
	for (let j = i - 1; j > 0; j--) if (messages[j].role === "assistant") return j;
	return -1;
}

/** Latest valid index such that the messages from it onward hold at least `keepTokens`. */
export function cutForBudget(messages: Msg[], estimate: (m: Msg) => number, keepTokens: number): number {
	let tokens = 0;
	for (let i = messages.length - 1; i > 0; i--) {
		tokens += estimate(messages[i]);
		if (tokens >= keepTokens && cutable(messages[i])) return i;
	}
	return -1;
}

export function estimateAll(messages: Msg[], estimate: (m: Msg) => number): number {
	return messages.reduce((n, m) => n + estimate(m), 0);
}

type Usage = { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number };

function usageTotal(u: Usage): number {
	return u.totalTokens || (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
}

/**
 * Prompt size as the server counted it: the last assistant reply's usage (prompt + reply)
 * plus an estimate of what came after it. chars/4 alone undercounts code badly, and an
 * undercount is how a long run overflows the window.
 */
export function contextTokens(messages: Msg[], estimate: (m: Msg) => number): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as Msg & { usage?: Usage };
		if (m.role !== "assistant" || !m.usage) continue;
		const total = usageTotal(m.usage);
		if (!total) continue; // failed request: no usage
		return total + estimateAll(messages.slice(i + 1), estimate);
	}
	return estimateAll(messages, estimate);
}

/**
 * The fixed part of every prompt (system prompt + tool schemas), which no cut can shrink:
 * the first reply's prompt minus the messages before it. Null before the first reply.
 */
export function baseTokens(messages: Msg[], estimate: (m: Msg) => number): number | null {
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i] as Msg & { usage?: Usage };
		if (m.role !== "assistant" || !m.usage) continue;
		const prompt = usageTotal(m.usage) - (m.usage.output ?? 0);
		if (prompt <= 0) continue;
		return Math.max(0, prompt - 1.3 * estimateAll(messages.slice(0, i), estimate));
	}
	return null;
}

export interface Room {
	/** Whole prompt / budget: the overflow guard. */
	fill: number;
	/** Messages / (budget - fixed part): what a cut can actually change. */
	work: number;
	/** Real tokens per estimated token for messages (code is denser than chars/4). */
	scale: number;
	/** Budget minus the fixed part, in tokens. */
	area: number;
}

export function measureRoom(view: Msg[], estimate: (m: Msg) => number, budget: number, base: number): Room {
	const real = contextTokens(view, estimate);
	const guess = estimateAll(view, estimate);
	const msgs = Math.max(0, real - base);
	const area = Math.max(1, budget - base);
	return {
		fill: budget ? real / budget : 0,
		work: budget ? msgs / area : 0,
		scale: guess > 0 ? Math.min(4, Math.max(1, msgs / guess)) : 1,
		area,
	};
}

/** Replace everything before the cut with the frozen checkpoint. Invalid cut: unchanged. */
export function applyCut<T extends Msg>(messages: T[], cut: VirtualCut): T[] {
	if (!cutValid(messages, cut)) return messages;
	const kept = messages.slice(cut.index);
	const first = kept[0];
	// Merge into a leading user message: some chat templates (Gemma) reject two user turns in a row.
	if (first.role === "user" || first.role === "custom") {
		const body = typeof first.content === "string" ? [{ type: "text", text: first.content }] : ((first.content as Block[]) ?? []);
		kept[0] = { ...first, content: [{ type: "text", text: `${cut.summary}\n\n` }, ...body] };
		return kept;
	}
	const checkpoint = { role: "custom", customType: "pi-micro-checkpoint", content: cut.summary, display: false, timestamp: first.timestamp };
	return [checkpoint as unknown as T, ...kept];
}

export interface FileOps {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export function notesPrompt(s: MicroState, conversation: string): string {
	const { task } = activePath(s);
	return [
		"You write working notes for an AI coding agent whose context is being reset.",
		`Its goal: «${clip(s.goal, 600)}»`,
		`Its current task: ${task ? `${task.id} ${task.text}` : "(none recorded)"}`,
		"From the transcript below, write at most 150 words of FACTS needed to continue the current task:",
		"exact file paths, function names, commands that worked, error messages still unresolved, values discovered.",
		"No plans, no goal restatement, no advice. Plain bullet list.",
		"<transcript>",
		conversation.slice(-12000),
		"</transcript>",
	].join("\n");
}

export function buildSummary(s: MicroState, files: FileOps, notes: string): string {
	const { task } = activePath(s);
	const modified = [...new Set([...files.written, ...files.edited])];
	const readOnly = [...files.read].filter((f) => !modified.includes(f));
	const parts = [
		"[pi-micro checkpoint, written by the harness. GOAL and USER INSTRUCTIONS are verbatim and binding.]",
		"## GOAL (verbatim)",
		s.goal || "(not recorded)",
	];
	if (s.brief) parts.push("## BRIEF (agreed before any change; every criterion must hold)", renderBrief(s.brief));
	if (s.instructions.length) parts.push("## USER INSTRUCTIONS (verbatim, oldest first)", ...s.instructions.map((i) => `- ${i}`));
	parts.push("## AGENDA ([x] done, [>] now, [ ] todo, [!] blocked)", renderAgenda(s, "compact"));
	if (s.failed.length) parts.push("## FAILED APPROACHES (do not repeat)", ...s.failed.map((f) => `- ${f}`));
	if (modified.length || readOnly.length) {
		parts.push("## FILES");
		if (modified.length) parts.push(`modified: ${modified.slice(-20).join(", ")}`);
		if (readOnly.length) parts.push(`read: ${readOnly.slice(-20).join(", ")}`);
	}
	if (notes.trim()) parts.push("## WORKING NOTES (current task)", notes.trim().slice(0, 1500));
	parts.push(
		"## NEXT STEP",
		task
			? `Continue task ${task.id}: ${task.text}. Re-read any file before editing it.`
			: "Check the agenda (agenda op=show) and continue with the first open item.",
	);
	return parts.join("\n");
}
