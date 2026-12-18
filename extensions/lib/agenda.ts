/**
 * Goal ledger + two-level agenda (milestones -> tasks). Pure functions over plain JSON
 * so the whole state can be persisted as one session entry and rebuilt on resume.
 */

import { type Answer, type Brief, SLOTS } from "./brief.ts";

export type Status = "todo" | "doing" | "done" | "blocked";

export interface Item {
	id: string;
	text: string;
	status: Status;
	note?: string;
	children: Item[];
}

export interface MicroState {
	/** The user's first substantive request, verbatim. Only /goal replaces it. */
	goal: string;
	/** Later user messages, verbatim, oldest first. */
	instructions: string[];
	agenda: Item[];
	/** Approaches the harness saw fail; carried through compaction so they are not retried. */
	failed: string[];
	/** The agreed understanding of the goal; nothing changes before it exists. */
	brief?: Brief;
	/** The user's answers to clarification questions (ask), before the brief. */
	answers?: Answer[];
}

export interface AgendaOp {
	op: "plan" | "add" | "start" | "done" | "block" | "show";
	items?: string[];
	text?: string;
	parent?: string;
	id?: string;
	note?: string;
}

export interface OpResult {
	state: MicroState;
	message: string;
	/** The agenda moved (plan/start/done/block). Resets the drift clock. */
	progress: boolean;
	/** A milestone completed in this op: a clean point to compact. */
	milestoneDone: boolean;
}

export class AgendaError extends Error {}

const GOAL_MAX = 1200;
const INSTRUCTION_MAX = 400;
const MAX_INSTRUCTIONS = 8;
const MAX_FAILED = 8;

export function emptyState(): MicroState {
	return { goal: "", instructions: [], agenda: [], failed: [] };
}

export function clip(text: string, max: number): string {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

export function setGoal(s: MicroState, text: string): MicroState {
	const { brief: _old, answers: _asked, ...rest } = s; // a new goal needs a new brief
	return { ...rest, goal: text.trim().slice(0, GOAL_MAX) };
}

export function addInstruction(s: MicroState, text: string): MicroState {
	const instructions = [...s.instructions, text.trim().slice(0, INSTRUCTION_MAX)].slice(-MAX_INSTRUCTIONS);
	return { ...s, instructions };
}

export function addFailed(s: MicroState, text: string): MicroState {
	const line = clip(text, 160);
	if (s.failed.includes(line)) return s;
	return { ...s, failed: [...s.failed, line].slice(-MAX_FAILED) };
}

function cloneItems(items: Item[]): Item[] {
	return items.map((i) => ({ ...i, children: cloneItems(i.children) }));
}

/** Accepts "2.1", 2.1, "task 2.1", "#2". */
export function normalizeId(raw: unknown): string {
	const m = String(raw ?? "").match(/\d+(?:\.\d+)?/);
	if (!m) throw new AgendaError(`Missing or invalid id "${String(raw ?? "")}". Use an id like 2 or 2.1 from the agenda.`);
	return m[0];
}

function find(items: Item[], id: string): { item: Item; parent?: Item } | undefined {
	for (const m of items) {
		if (m.id === id) return { item: m };
		for (const t of m.children) if (t.id === id) return { item: t, parent: m };
	}
	return undefined;
}

function leaves(items: Item[]): Array<{ item: Item; parent?: Item }> {
	const out: Array<{ item: Item; parent?: Item }> = [];
	for (const m of items) {
		if (m.children.length === 0) out.push({ item: m });
		else for (const t of m.children) out.push({ item: t, parent: m });
	}
	return out;
}

/** The single item being worked on ("doing" leaf) and its milestone. */
export function activePath(s: MicroState): { milestone?: Item; task?: Item } {
	for (const { item, parent } of leaves(s.agenda)) {
		if (item.status === "doing") return parent ? { milestone: parent, task: item } : { milestone: item, task: item };
	}
	return {};
}

/** Every step that is worked on directly (tasks, and milestones without tasks), in order. */
export function leafItems(s: MicroState): Item[] {
	return leaves(s.agenda).map((l) => l.item);
}

export function openItems(s: MicroState): Item[] {
	return leaves(s.agenda)
		.map((l) => l.item)
		.filter((i) => i.status === "todo" || i.status === "doing");
}

function syncMilestones(items: Item[]): void {
	for (const m of items) {
		if (!m.children.length) continue;
		if (m.children.some((c) => c.status === "doing")) m.status = "doing";
		else if (m.status === "doing") m.status = "todo";
	}
}

function startLeaf(items: Item[], leaf: Item): void {
	for (const { item } of leaves(items)) if (item !== leaf && item.status === "doing") item.status = "todo";
	leaf.status = "doing";
	syncMilestones(items);
}

/** Start the first open leaf when nothing is active. Returns it, if any. */
function autoAdvance(items: Item[]): Item | undefined {
	const all = leaves(items);
	if (all.some((l) => l.item.status === "doing")) return undefined;
	const next = all.find((l) => l.item.status === "todo");
	if (!next) return undefined;
	startLeaf(items, next.item);
	return next.item;
}

/** Close a milestone whose tasks are all finished. Returns true if it closed. */
function closeIfFinished(m: Item): boolean {
	if (m.children.length === 0 || m.status === "done") return false;
	if (m.children.every((c) => c.status === "done" || c.status === "blocked")) {
		m.status = "done";
		const blocked = m.children.filter((c) => c.status === "blocked").map((c) => c.id);
		m.note = blocked.length ? `done except blocked ${blocked.join(", ")}` : m.note ?? "all tasks done";
		return true;
	}
	return false;
}

function cleanTexts(items: unknown): string[] {
	const arr = Array.isArray(items) ? items : typeof items === "string" ? items.split(/\n|;/) : [];
	return arr.map((t) => clip(String(t).replace(/^\s*(?:[-*]|\d+[.)])\s*/, ""), 160)).filter(Boolean);
}

export const MAX_PLAN_ITEMS = 6;

/** Step text compared loosely: case, spacing and end punctuation do not make two steps different. */
function sameText(t: string): string {
	return t.toLowerCase().replace(/\s+/g, " ").replace(/[\s.;:!]+$/, "").trim();
}

function renumber(item: Item, id: string): void {
	item.id = id;
	item.children.forEach((c, i) => renumber(c, `${id}.${i + 1}`));
}

export function applyOp(s: MicroState, op: AgendaOp): OpResult {
	const agenda = cloneItems(s.agenda);
	const state: MicroState = { ...s, agenda };
	let progress = false;
	let milestoneDone = false;
	let note = "";

	switch (op.op) {
		case "show":
			break;
		case "plan":
		case "add": {
			const texts = op.op === "plan" ? cleanTexts(op.items ?? op.text) : cleanTexts([op.text ?? ""]);
			if (texts.length === 0) throw new AgendaError(`"${op.op}" needs ${op.op === "plan" ? "items: [\"step one\", \"step two\"]" : "text"}.`);
			if (texts.length > MAX_PLAN_ITEMS) {
				throw new AgendaError(
					`KISS: at most ${MAX_PLAN_ITEMS} steps per plan, got ${texts.length}. Merge steps; detail one later with op=plan parent=<id> when you reach it.`,
				);
			}
			if (op.parent !== undefined && op.parent !== "") {
				const pid = normalizeId(op.parent);
				const hit = find(agenda, pid);
				if (!hit || hit.parent) throw new AgendaError(`Parent ${pid} is not a milestone. Milestones have ids like 1, 2, 3.`);
				for (const text of texts) {
					hit.item.children.push({ id: `${pid}.${hit.item.children.length + 1}`, text, status: "todo", children: [] });
				}
				if (hit.item.status === "done") hit.item.status = "todo";
				if (hit.item.status === "doing" && !hit.item.children.some((c) => c.status === "doing")) {
					const first = hit.item.children.find((c) => c.status === "todo");
					if (first) startLeaf(agenda, first);
				}
			} else {
				// A new plan replaces the steps not started yet; steps begun or finished stay. Seen live (iceberg-4701, dev):
				// a re-plan without its finished first step was appended, and the agenda listed the same three steps twice.
				if (op.op === "plan") {
					for (let i = agenda.length - 1; i >= 0; i--) if (agenda[i].status === "todo") agenda.splice(i, 1);
					agenda.forEach((item, i) => renumber(item, String(i + 1)));
				}
				const kept = new Set(agenda.map((item) => sameText(item.text)));
				for (const text of texts) {
					if (op.op === "plan" && kept.has(sameText(text))) continue;
					agenda.push({ id: String(agenda.length + 1), text, status: "todo", children: [] });
				}
			}
			progress = true;
			break;
		}
		case "start": {
			const id = normalizeId(op.id);
			const hit = find(agenda, id);
			if (!hit) throw new AgendaError(`No agenda item ${id}.`);
			if (hit.item.children.length) {
				const first = hit.item.children.find((c) => c.status === "todo" || c.status === "doing");
				if (!first) throw new AgendaError(`Milestone ${id} has no open tasks.`);
				startLeaf(agenda, first);
			} else {
				startLeaf(agenda, hit.item);
			}
			progress = true;
			break;
		}
		case "done":
		case "block": {
			// The harness knows which item is NOW: small models often omit the id.
			const now = leaves(agenda).find((l) => l.item.status === "doing")?.item.id;
			if ((op.id === undefined || String(op.id).trim() === "") && !now) throw new AgendaError(`No item is NOW. Give the id to ${op.op}.`);
			const id = op.id === undefined || String(op.id).trim() === "" ? (now as string) : normalizeId(op.id);
			const hit = find(agenda, id);
			if (!hit) throw new AgendaError(`No agenda item ${id}.`);
			if (op.op === "block" && !op.note?.trim()) throw new AgendaError(`"block" needs a note saying why ${id} is blocked.`);
			const open = hit.item.children.filter((c) => c.status === "todo" || c.status === "doing");
			if (open.length) {
				throw new AgendaError(`Milestone ${id} still has open tasks: ${open.map((c) => c.id).join(", ")}. Finish or block them first.`);
			}
			hit.item.status = op.op === "done" ? "done" : "blocked";
			if (op.note?.trim()) hit.item.note = clip(op.note, 200);
			if (op.op === "done" && !hit.parent) milestoneDone = true;
			if (hit.parent && closeIfFinished(hit.parent)) {
				milestoneDone = true;
				note = ` Milestone ${hit.parent.id} complete.`;
			}
			syncMilestones(agenda);
			progress = true;
			break;
		}
		default:
			throw new AgendaError(`Unknown op "${String((op as { op: unknown }).op)}". Use plan, add, start, done, block or show.`);
	}

	const started = autoAdvance(agenda);
	if (started) note += ` Now working on ${started.id}.`;
	const now = activePath(state).task;
	const tail = now ? `\nNOW: ${now.id} ${now.text}` : openItems(state).length ? "" : "\nAll agenda items are closed.";
	return { state, message: `${renderAgenda(state, "full")}${tail}${note ? `\n${note.trim()}` : ""}`, progress, milestoneDone };
}

const MARK: Record<Status, string> = { todo: "[ ]", doing: "[>]", done: "[x]", blocked: "[!]" };

/**
 * full: every item. compact: the hierarchical view used after compaction — finished
 * milestones collapse to one line, the active milestone expands, future ones show titles.
 */
export function renderAgenda(s: MicroState, mode: "full" | "compact"): string {
	if (s.agenda.length === 0) return "(no agenda yet)";
	const lines: string[] = [];
	for (const m of s.agenda) {
		const note = m.note ? ` — ${m.note}` : "";
		const collapse = mode === "compact" && m.children.length > 0 && (m.status === "done" || m.status === "todo");
		const count = collapse && m.status === "todo" ? ` (${m.children.length} tasks)` : "";
		lines.push(`${MARK[m.status]} ${m.id} ${m.text}${note}${count}${m.status === "doing" && !m.children.length ? "   <- NOW" : ""}`);
		if (collapse) continue;
		for (const t of m.children) {
			const tn = t.note ? ` — ${t.note}` : "";
			lines.push(`    ${MARK[t.status]} ${t.id} ${t.text}${tn}${t.status === "doing" ? "   <- NOW" : ""}`);
		}
	}
	return lines.join("\n");
}

/** Rebuild state from the last persisted snapshot; tolerant of older or partial shapes. */
export function restoreState(data: unknown): MicroState {
	const d = (data ?? {}) as Partial<MicroState>;
	const fix = (items: unknown): Item[] =>
		Array.isArray(items)
			? items.map((i: Partial<Item>) => ({
					id: String(i.id ?? ""),
					text: String(i.text ?? ""),
					status: (["todo", "doing", "done", "blocked"] as const).includes(i.status as Status) ? (i.status as Status) : "todo",
					...(typeof i.note === "string" ? { note: i.note } : {}),
					children: fix(i.children),
				}))
			: [];
	return {
		goal: typeof d.goal === "string" ? d.goal : "",
		instructions: Array.isArray(d.instructions) ? d.instructions.map(String) : [],
		agenda: fix(d.agenda),
		failed: Array.isArray(d.failed) ? d.failed.map(String) : [],
		...(d.brief && typeof d.brief.summary === "string" && Array.isArray(d.brief.criteria)
			? {
					brief: {
						summary: d.brief.summary,
						criteria: d.brief.criteria.map(String),
						assumptions: Array.isArray(d.brief.assumptions) ? d.brief.assumptions.map(String) : [],
						check: typeof d.brief.check === "string" ? d.brief.check : "",
						by: d.brief.by === "user" ? "user" : "headless",
						...(Array.isArray(d.brief.decisions) ? { decisions: d.brief.decisions.map(String) } : {}),
					} as Brief,
				}
			: {}),
		...(Array.isArray(d.answers)
			? {
					answers: d.answers
						.filter((a) => a && (SLOTS as readonly string[]).includes(String(a.slot)))
						.map((a) => ({ slot: a.slot, question: String(a.question ?? ""), answer: String(a.answer ?? "") }) as Answer),
				}
			: {}),
	};
}
