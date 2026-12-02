/**
 * pi-micro: harness layers that keep small local models on task.
 *
 *   anchor    goal + the phase's one instruction pinned to the end of every LLM call (ephemeral)
 *   flow      the process as fixed phases (lib/flow.ts): understand -> plan -> per step
 *             test -> build -> review; the harness moves between them from measured facts
 *   watchdog  runaway thinking (budget or loop): with a UI, abort and resume with a decisive
 *             steer; headless (-p, RPC), queue the steer so the same run continues with it
 *   aging     clips old tool outputs in what the model sees (cache-friendly steps)
 *   compact   agenda-structured checkpoints: virtual mid-run cuts + persisted compaction
 *   gates     phase gates, read-before-edit, no lost work, no-repeat
 *
 * Every layer fails open and can be switched off for A/B runs: PI_MICRO_OFF=anchor,gates
 *
 * Timing note: pi awaits the context/tool_call/tool_result hooks but NOT message_* or
 * turn_end/agent_end handlers. Anything that must reach the model is therefore either put in
 * the context hook (pin) or a tool result (check outcome), or queued while the turn is still running.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { complete, StringEnum, Type } from "@mariozechner/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { convertToLlm, estimateTokens, serializeConversation } from "@mariozechner/pi-coding-agent";
import {
	type AgendaOp,
	activePath,
	addFailed,
	addInstruction,
	applyOp,
	emptyState,
	type MicroState,
	clip,
	openItems,
	renderAgenda,
	restoreState,
	setGoal,
} from "./lib/agenda.ts";
import {
	ageToolResults,
	appendToTail,
	applyCut,
	boundaryAt,
	baseTokens,
	buildSummary,
	cutForBudget,
	cutValid,
	estimateAll,
	makeCut,
	measureRoom,
	notesPrompt,
	type VirtualCut,
} from "./lib/compact.ts";
import { type Layer, loadConfig } from "./lib/config.ts";
import { briefProblem, CONFIRM, proseWords, REPLY_WORDS, renderBrief, writesFiles, type Brief } from "./lib/brief.ts";
import { type CheckResult, type CheckRunner, checkTimeout, sandboxRunner } from "./lib/check.ts";
import { checkpoint, type Exec, listCheckpoints } from "./lib/checkpoint.ts";
import { addLessons, type Knowledge, knowledgePath, knowledgePrompt, lessonsIn, readKnowledge, writeKnowledge } from "./lib/knowledge.ts";
import { runInSandbox } from "./lib/sandbox.ts";
import { audit, auditBlock, readManifests } from "./lib/yagni.ts";
import { type FlowFacts, filterTools, hasTestFiles, isCodePath, isTestPath, nativeToolCall, type Phase, phaseLine, phaseOf, reviewList, textToolCall, writeTargets } from "./lib/flow.ts";
import { GateTracker } from "./lib/gates.ts";

const STATE_ENTRY = "pi-micro-state";
const THINK_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
const LOOP_PROBE = 240;
/** Server-side cap on one reply's thinking (tokens). Runaway thinking used to eat the whole 16k reply. */
const THINK_TOKENS = 4096;

let checkRunner: CheckRunner = sandboxRunner;
/** The harness's own sandboxed commands (git checkpoints, the YAGNI audit). */
let sandboxExec: Exec = (argv, cwd, opts) => runInSandbox({ workspace: cwd, readOnly: [] }, argv, opts);
/** Tests run them on the host in a temp folder; returns the restore function. */
export function useSandboxExec(e: Exec): () => void {
	const prev = sandboxExec;
	sandboxExec = e;
	return () => {
		sandboxExec = prev;
	};
}
const LESSON_ASK = "\nIf something cost you time that a later session should know, end your answer with one line: LESSON: <it>.";
/** Tests swap the sandbox for a stub; returns the restore function. */
export function useCheckRunner(r: CheckRunner): () => void {
	const prev = checkRunner;
	checkRunner = r;
	return () => {
		checkRunner = prev;
	};
}

/** Code changes the TEST phase refuses before letting one through (a weak tool-caller is never stuck). */
const TEST_BLOCKS = 3;
/** Follow-ups per request when a headless run stops before the work is done. */
const MAX_NUDGES = 2;
/** Follow-ups for a call that did not run (written as text or markup), in a row without a real call. Not stops: separate cap. */
const MAX_UNRUN = 3;
/** Where a headless stop follow-up goes; bin/headless.mjs listens (same string there). */
export const FOLLOW_UP = "pi-micro:follow-up";
/** bin/headless.mjs says it drives this session: an aborted reply no longer ends a headless run. */
export const RUNNER = "pi-micro:runner";
/** Text chars before any tool call that mean the reply is writing code as text (seen live: 34k chars, cut at the output limit). */
const TEXT_CAP = 4000;
const CODE_AS_TEXT = "the reply was writing code as text";
/** Chars of a stopped reply's reasoning handed back: pi drops a stopped reply, conclusion included. */
const THINK_TAIL = 1000;
/** Spaces and tabs in a row that no code or prose needs (seen live: Gemma emitted 10k spaces after an apostrophe). */
const BLANK_RUN = 200;
const BLANK = "the reply turned into blank space";
const LOOPING = "thinking is repeating itself";
const BLANK_RE = new RegExp(`[ \\t]{${BLANK_RUN}}`);

/** The request payload with a thinking cap, or undefined to leave it as it is. */
export function withThinkingCap(model: unknown, payload: unknown): Record<string, unknown> | undefined {
	const m = model as { api?: string; baseUrl?: string; reasoning?: boolean } | undefined;
	if (!m?.reasoning || m.api !== "openai-completions" || !/\/\/(?:127\.0\.0\.1|localhost)[:/]/.test(m.baseUrl ?? "")) return undefined;
	const p = payload as Record<string, unknown> | undefined;
	if (!p || typeof p !== "object" || "thinking_budget_tokens" in p) return undefined;
	return { ...p, thinking_budget_tokens: THINK_TOKENS };
}

type Msg = { role: string; content?: unknown; timestamp?: number; toolCallId?: string; stopReason?: string };

function thinkingOf(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((c: { type?: string }) => c?.type === "thinking")
		.map((c: { thinking?: string }) => c.thinking ?? "")
		.join("\n");
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c: { type?: string }) => c?.type === "text")
		.map((c: { text?: string }) => c.text ?? "")
		.join("\n");
}

export default function piMicro(pi: ExtensionAPI) {
	const cfg = loadConfig();
	const on = (layer: Layer) => !cfg.off.has(layer);

	let state: MicroState = emptyState();
	let gates = new GateTracker(process.cwd());
	let sessionId = "";

	// flow facts (lib/flow.ts)
	/** The harness's own last run of the brief's check command. */
	let lastCheck: CheckResult | undefined;
	let hasTests = false;
	let reviewed = false;
	let manifests = new Map<string, string | null>();
	let knowledgeFile = "";
	let knowledge: Knowledge = { lessons: [] };
	let redStreak = 0;
	let nudges = 0;
	let changedSinceNudge = false; // the cap counts stops in a row without a file change
	let unrunNudges = 0; // follow-ups for calls that did not run, since the last real one
	/** This request tried to change files before the brief: it is a build request, not a question. */
	let wantedChange = false;
	let checking: Promise<unknown> = Promise.resolve();

	// compaction bookkeeping
	let cut: VirtualCut | undefined;
	let boundaryCallId = "";
	let workAfterCut = 0; // hysteresis: a cut must not re-trigger on the next call

	let truncatedSeen: unknown;

	// brevity: replies are capped at REPLY_WORDS (UI sessions: aborted and resumed)
	let reply = "";
	let replyTripped = false;
	let brevityTrips = 0;
	let resumeWith = "";

	// thinking watchdog
	let thinking = "";
	let textChars = 0; // text in this reply before any tool call
	let blankRun = 0; // spaces and tabs in a row at the end of this reply's stream
	let toolStarted = false;
	let runner = false; // bin/headless.mjs drives this session
	pi.events.on(RUNNER, () => {
		runner = true;
	});
	let nextLoopProbe = LOOP_PROBE * 4;
	let tripped = ""; // hard: aborted, resume after agent_end
	let quiet = false; // watchdog already fired for this message
	let pendingGate = ""; // follow-up queued at turn_end, not yet seen delivered
	let trips = 0;
	// Watchdog stops since the last tool result. Each one doubles the next thinking budget (up to 4x): a limit that
	// trips again and again with no action in between is too small for the problem (seen live: 19 stops in a row on
	// Redis, each one just as the reasoning reached its answer).
	let stalls = 0;
	let stoppedAt = ""; // the end of the stopped reply's reasoning, for the resume
	let savedThinking: (typeof THINK_LEVELS)[number] | undefined;

	function log(event: string, data: Record<string, unknown> = {}): void {
		if (!cfg.logDir || !sessionId) return;
		try {
			mkdirSync(cfg.logDir, { recursive: true });
			appendFileSync(join(cfg.logDir, `${sessionId}.jsonl`), `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`);
		} catch {
			/* logging never breaks the agent */
		}
	}

	function persist(): void {
		pi.appendEntry(STATE_ENTRY, state);
	}

	function facts(): FlowFacts {
		return { check: lastCheck, stepTests: gates.stepTests, hasTests, reviewed, redStreak };
	}

	function phase(): Phase | null {
		return on("gates") ? phaseOf(state, facts()) : null;
	}

	function status(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		const { task } = activePath(state);
		ctx.ui.setStatus("pi-micro", `micro: ${phase() ?? "no goal"} · ${task ? `step ${task.id}` : "no step"}`);
	}

	/** Run the brief's check in the sandbox and remember the result (the only proof that counts). Runs one at a time. */
	/** The longest finished run of the current check command: what a hung run is measured against. */
	let slowest = { command: "", ms: 0 };
	function runCheck(cwd: string, why: string): Promise<CheckResult | undefined> {
		const run = checking.then(async () => {
			const command = state.brief?.check;
			if (!command) return undefined;
			gates.dirty = false;
			if (command !== slowest.command) slowest = { command, ms: 0 };
			try {
				lastCheck = await checkRunner(command, cwd, checkTimeout(slowest.ms));
				if (lastCheck.code !== null) slowest.ms = Math.max(slowest.ms, lastCheck.ms);
			} catch (e) {
				lastCheck = { ok: false, code: null, tail: `the harness could not run the check: ${(e as Error).message}`, ms: 0 };
			}
			hasTests = hasTestFiles(cwd, command);
			// Knowledge: the check command that really passed here, for the next session.
			if (lastCheck.ok && knowledge.check !== command) {
				knowledge.check = command;
				saveKnowledge();
			}
			log("check", { why, ok: lastCheck.ok, code: lastCheck.code, ms: lastCheck.ms });
			return lastCheck;
		});
		checking = run.catch(() => undefined);
		return run;
	}

	function markProgress(): void {
		gates.onProgress();
	}

	/**
	 * A step closed (by the model or the harness): reset step facts, save a git checkpoint when it
	 * closed green, and say what comes next (the REVIEW list carries the measured YAGNI findings).
	 */
	async function afterStepClosed(cwd: string, closed?: { id?: string; text?: string }): Promise<string> {
		gates.onStep();
		redStreak = 0;
		let saved = "";
		if (closed && lastCheck?.ok) {
			const cp = await checkpoint(sandboxExec, cwd, `pi-micro: step ${closed.id ?? ""} «${clip(closed.text ?? "", 80)}», check passing (${state.brief?.check ?? ""})`);
			log("checkpoint", { sha: cp.sha, note: cp.note });
			if (cp.note.startsWith("checkpoint")) saved = ` Git ${cp.note}.`;
		}
		const next = phase();
		if (next === "review") {
			const findings = await audit(sandboxExec, cwd, manifests, state.brief?.check ?? "");
			log("yagni", { findings: findings.length });
			return `${saved}\n${reviewList(state)}${auditBlock(findings)}${on("knowledge") ? LESSON_ASK : ""}`;
		}
		return `${saved}${next ? `\nNEXT: ${phaseLine(next, state, facts(), false)}` : ""}`;
	}

	function saveKnowledge(): void {
		if (!on("knowledge") || !knowledgeFile) return;
		try {
			writeKnowledge(knowledgeFile, gates.cwd, knowledge);
		} catch {
			/* knowledge never breaks the agent */
		}
	}

	function resetFlow(): void {
		lastCheck = undefined;
		hasTests = false;
		reviewed = false;
		redStreak = 0;
		gates.onStep();
	}

	// ---------------------------------------------------------------- session lifecycle

	pi.on("session_start", async (_event, ctx) => {
		state = emptyState();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === STATE_ENTRY) state = restoreState(entry.data);
		}
		sessionId = ctx.sessionManager.getSessionId();
		gates = new GateTracker(ctx.cwd);
		cut = undefined;
		workAfterCut = 0;
		resetFlow();
		hasTests = hasTestFiles(ctx.cwd, state.brief?.check);
		manifests = readManifests(ctx.cwd);
		knowledgeFile = knowledgePath(ctx.cwd);
		knowledge = readKnowledge(knowledgeFile);
		log("session_start", { goal: state.goal.slice(0, 200), agenda: state.agenda.length, off: [...cfg.off] });
		status(ctx);
	});

	// ---------------------------------------------------------------- goal capture + skills

	pi.on("input", async (event) => {
		const text = event.text.trim();
		if (event.source === "extension" || !text || text.startsWith("/")) return;
		if (!state.goal) {
			if (text.split(/\s+/).length < 3) return;
			state = setGoal(state, text);
			resetFlow();
			log("goal", { goal: state.goal.slice(0, 300) });
		} else {
			state = addInstruction(state, text);
		}
		persist();
	});

	pi.on("before_agent_start", async (event) => {
		nudges = 0;
		changedSinceNudge = false;
		unrunNudges = 0;
		wantedChange = false;
		trips = 0;
		stalls = 0;
		brevityTrips = 0;
		if (savedThinking) {
			pi.setThinkingLevel(savedThinking);
			savedThinking = undefined;
		}
		// Re-read each request: another session, or the user, may have changed it.
		if (knowledgeFile) knowledge = readKnowledge(knowledgeFile);
		const known = on("knowledge") ? knowledgePrompt(knowledge) : "";
		if (known) return { systemPrompt: `${event.systemPrompt}\n\n${known}` };
	});

	// ---------------------------------------------------------------- agenda tool + commands

	pi.registerTool({
		name: "agenda",
		label: "Agenda",
		description:
			"The plan: op=plan items=[2-6 steps]; op=done note=<outcome> closes the current step; op=block note=<why> gives it up; op=show prints the plan. " +
			"The harness closes a step itself once its check passes.",
		promptSnippet: "agenda: the plan (plan / done / block / show)",
		parameters: Type.Object({
			op: StringEnum(["plan", "add", "start", "done", "block", "show"] as const, { description: "What to do" }),
			items: Type.Optional(
				Type.Union(
					[
						// Small models often send [{id, text}] instead of strings: accept both.
						Type.Array(Type.Union([Type.String(), Type.Object({ text: Type.String() }, { additionalProperties: true })])),
						Type.String(),
					],
					{ description: "op=plan: the steps, in order (strings)" },
				),
			),
			text: Type.Optional(Type.String({ description: "op=add: the new item" })),
			id: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: "Item id such as 2 or 2.1" })),
			parent: Type.Optional(Type.Union([Type.String(), Type.Number()], { description: "Milestone id to put new items under" })),
			note: Type.Optional(Type.String({ description: "op=done: outcome in a few words; op=block: the reason" })),
		}),
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const command = state.brief?.check;
			if (params.op === "done" && on("gates") && command) {
				if (gates.dirty || !lastCheck) await runCheck(ctx.cwd, "close");
				if (lastCheck && !lastCheck.ok) {
					log("gate_block", { tool: "agenda", reason: "check failing" });
					throw new Error(
						`[pi-micro gate] Not closed: the check \`${command}\` fails (the harness ran it):\n${lastCheck.tail}\n` +
							"Make it pass first. If this step cannot be finished, close it with op=block and the reason.",
					);
				}
				if (phase() === "test" && !gates.stepTests) {
					log("gate_block", { tool: "agenda", reason: "no test" });
					throw new Error(
						"[pi-micro gate] Not closed: TEST comes first. Write a test that fails until this step works; the harness closes the step when it passes. " +
							"If this step cannot have a test, close it with op=block and the reason.",
					);
				}
			}
			const items = Array.isArray(params.items) ? params.items.map((i) => (typeof i === "string" ? i : i.text)) : params.items;
			const op = {
				...params,
				items,
				id: params.id === undefined ? undefined : String(params.id),
				parent: params.parent === undefined ? undefined : String(params.parent),
			} as AgendaOp;
			const closing = activePath(state).task; // the step op=done closes, for its checkpoint
			const result = applyOp(state, op); // AgendaError -> tool error result with the message
			state = result.state;
			if (op.op === "block" && op.note) state = addFailed(state, `${op.id ?? "step"}: ${op.note}`);
			if (result.progress) {
				markProgress();
				persist();
			}
			if (result.milestoneDone) boundaryCallId = toolCallId;
			const next = ["plan", "done", "block", "start"].includes(op.op) && on("gates") ? await afterStepClosed(ctx.cwd, op.op === "done" ? closing : undefined) : "";
			log("agenda", { op: op.op, id: op.id, milestoneDone: result.milestoneDone });
			status(ctx);
			return { content: [{ type: "text", text: result.message + next }], details: { op: op.op } };
		},
	});

	pi.registerTool({
		name: "brief",
		label: "Brief",
		description:
			"What you will build, before anything changes: summary (at most 100 words), criteria (2-12 testable checks, one per requirement), " +
			"check (the command that runs the tests; exit code 0 = passing), assumptions (what the request leaves open). A user present confirms it.",
		promptSnippet: "brief: what you will build, with testable criteria and the test command",
		parameters: Type.Object({
			summary: Type.String({ description: "The request in your own words, at most 100 words" }),
			criteria: Type.Union([Type.Array(Type.String()), Type.String()], { description: "2-12 testable acceptance checks, one per requirement" }),
			assumptions: Type.Optional(Type.Union([Type.Array(Type.String()), Type.String()], { description: "What the request leaves open and what you assume" })),
			check: Type.String({ description: "The shell command that runs the project's tests, e.g. python3 -m pytest -q" }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const list = (v: unknown) =>
				(Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(/\n+/) : []).map((x) => x.replace(/^\s*(?:[-*]|C?\d+[.)])\s*/, "").trim()).filter(Boolean);
			const draft: Brief = {
				summary: params.summary.trim(),
				criteria: list(params.criteria),
				assumptions: list(params.assumptions),
				check: String(params.check ?? "").trim(),
				by: ctx.hasUI ? "user" : "headless",
			};
			const problem = briefProblem(draft.summary, draft.criteria, draft.check);
			if (problem) throw new Error(`[pi-micro] Brief not accepted: ${problem}`);
			if (ctx.hasUI) {
				const choice = await ctx.ui.select(`pi-micro: is this what you want?\n\n${renderBrief(draft)}`, [...CONFIRM], { timeout: 600_000, signal });
				if (choice !== CONFIRM[0]) {
					const fix = choice === CONFIRM[1] ? await ctx.ui.input("What is wrong or missing?", "", { timeout: 600_000, signal }) : undefined;
					log("brief", { confirmed: false, corrected: !!fix?.trim() });
					return {
						content: [
							{
								type: "text",
								text: fix?.trim()
									? `The user did not confirm the brief. Their correction: «${fix.trim()}». If anything is still unclear, ask (at most 3 questions, under 100 words) and stop; otherwise call brief again with the correction.`
									: "The user did not confirm the brief. Ask what is wrong (at most 3 short questions, under 100 words), then stop and wait for the answer.",
							},
						],
						details: { confirmed: false },
					};
				}
			}
			state = { ...state, brief: draft };
			resetFlow();
			persist();
			log("brief", { confirmed: draft.by === "user", criteria: draft.criteria.length, assumptions: draft.assumptions.length });
			// The starting point, measured: a bug fix shows its failing test here.
			const r = on("gates") ? await runCheck(ctx.cwd, "brief") : undefined;
			const now = phase();
			return {
				content: [
					{
						type: "text",
						text:
							`Brief ${draft.by === "user" ? "confirmed by the user" : "recorded (no user to confirm: your assumptions stand)"}.` +
							(r ? `\nCHECK now: ${r.ok ? "passing" : `FAILING (exit ${r.code})\n${r.tail}`}` : "") +
							(now ? `\nNEXT: ${phaseLine(now, state, facts(), ctx.hasUI)}` : ""),
					},
				],
				details: { confirmed: true },
			};
		},
	});

	pi.registerCommand("goal", {
		description: "Show or replace the goal pi-micro anchors the model to",
		handler: async (args, ctx) => {
			if (args.trim()) {
				state = setGoal(state, args);
				persist();
				log("goal", { goal: state.goal.slice(0, 300), via: "command" });
			}
			ctx.ui.notify(state.goal ? `Goal: ${state.goal}` : "No goal yet: your first request becomes the goal, or use /goal <text>", "info");
			status(ctx);
		},
	});

	pi.registerCommand("checkpoints", {
		description: "List the git checkpoints pi-micro saved after each green step",
		handler: async (_args, ctx) => {
			ctx.ui.notify(await listCheckpoints(sandboxExec, ctx.cwd), "info");
		},
	});

	pi.registerCommand("knowledge", {
		description: "Show what pi-micro carries over to the next session in this project",
		handler: async (_args, ctx) => {
			const text = knowledgePrompt(knowledge);
			ctx.ui.notify(text ? `${text}\n(${knowledgeFile})` : `Nothing learned yet for this project (${knowledgeFile}).`, "info");
		},
	});

	pi.registerCommand("agenda", {
		description: "Show the agenda; /agenda clear empties it",
		handler: async (args, ctx) => {
			if (args.trim() === "clear") {
				state = { ...state, agenda: [], failed: [] };
				persist();
			}
			ctx.ui.notify(`${renderAgenda(state, "full")}\n${state.failed.length ? `Failed: ${state.failed.join(" | ")}` : ""}`.trim(), "info");
			status(ctx);
		},
	});

	// ---------------------------------------------------------------- per-call context shaping

	pi.on("context", async (event, ctx) => {
		let messages = event.messages as unknown as Msg[];

		if (on("aging")) ageToolResults(messages, cfg.agingKeep);

		// Sizes as the server counts them. budget = window minus the reply reserve; the fixed part
		// (system prompt + tools) is subtracted, so thresholds apply to what a cut can change.
		const window = ctx.model?.contextWindow ?? 0;
		const budget = window ? Math.max(window * 0.5, window - (ctx.model?.maxTokens ?? 0)) : 0;
		const est = estimateTokens as (m: Msg) => number;
		const base = baseTokens(messages, est) ?? 0;
		let room = measureRoom(messages, est, budget, base);

		if (on("compact") && budget) {
			const full = messages;
			if (cut && !cutValid(full, cut)) cut = undefined;
			if (cut) room = measureRoom((messages = applyCut(full, cut)), est, budget, base);
			const scaled = (m: Msg) => est(m) * room.scale;
			const nearOverflow = room.fill >= 0.9;
			let index = -1;
			let reason = "";
			if (boundaryCallId && room.work >= Math.max(cfg.compactAtMilestone, workAfterCut + 0.15)) {
				index = boundaryAt(full, boundaryCallId);
				reason = "milestone";
			}
			if (index <= (cut?.index ?? 0) && (nearOverflow || room.work >= Math.max(cfg.compactAt, workAfterCut + 0.2))) {
				index = cutForBudget(full, scaled, Math.floor(room.area * 0.25));
				reason = nearOverflow ? "overflow" : "threshold";
			}
			boundaryCallId = "";
			if (index > (cut?.index ?? 0)) {
				cut = makeCut(full, index, buildSummary(state, gates.fileOps(), ""));
				messages = applyCut(full, cut);
				// The kept replies still carry pre-cut usage, so size the new view by estimate.
				workAfterCut = estimateAll(messages, scaled) / room.area;
				log("virtual_cut", { reason, fill: Number(room.fill.toFixed(2)), work: Number(room.work.toFixed(2)), base: Math.round(base), after: Number(workAfterCut.toFixed(2)), firstKept: index });
			}
		}

		// Files changed since the last check: run it now, so the model (and every gate) sees the real state.
		if (on("gates") && gates.dirty && state.brief?.check) await runCheck(ctx.cwd, "changed");
		const parts: string[] = [];
		// A reply cut off at the output limit carries a broken tool call (typically a write without its path).
		const last = [...messages].reverse().find((m) => m.role === "assistant");
		if (on("watchdog") && last?.stopReason === "length" && last !== truncatedSeen) {
			truncatedSeen = last;
			log("truncated", {});
			parts.push(
				"[pi-micro watchdog] Your last reply hit the output limit and was cut off, so its tool call was incomplete and nothing was done. " +
					"Do not send it again in one piece: write at most about 120 lines per write call, then add the rest with `cat >> FILE << 'EOF'` or edit. Keep your reasoning short.",
			);
		}
		if (!state.goal) {
			if (parts.length) appendToTail(messages, parts.join("\n\n"));
			return { messages: messages as never };
		}
		const now = phase();
		if (on("anchor")) {
			const refused = gates.blocks >= 3 ? " · Several calls were refused: do what this line says, or agenda op=block with the reason." : "";
			parts.push(`[pi-micro] GOAL: «${clip(state.goal, 160)}»${now ? ` · ${phaseLine(now, state, facts(), ctx.hasUI)}${refused}` : ""}`);
		}
		if (parts.length) appendToTail(messages, parts.join("\n\n"));
		return { messages: messages as never };
	});

	// ---------------------------------------------------------------- thinking watchdog

	// Thinking is capped where it happens: llama.cpp ends the reasoning block after this many
	// tokens (per-request `thinking_budget_tokens`). Only local OpenAI-style servers get it.
	// The phase also decides which tools the model is shown.
	pi.on("before_provider_request", async (event, ctx) => {
		const capped = on("watchdog") ? withThinkingCap(ctx.model, event.payload) : undefined;
		const payload = capped ?? event.payload;
		return filterTools(payload, phase()) ?? capped;
	});

	pi.on("message_start", async (event) => {
		const m = event.message as Msg & { customType?: string };
		if (m.role === "custom" && m.customType === "pi-micro-gate") pendingGate = "";
		if (m.role !== "assistant") return;
		reply = "";
		replyTripped = false;
		quiet = false;
		thinking = "";
		textChars = 0;
		blankRun = 0;
		toolStarted = false;
		nextLoopProbe = LOOP_PROBE * 4;
	});

	pi.on("message_update", async (event, ctx) => {
		const ev = event.assistantMessageEvent as { type: string; delta?: string };
		if (ev.type === "toolcall_start") toolStarted = true;
		if (ev.type === "text_delta" && ev.delta) textChars += ev.delta.length;
		if (ev.type === "thinking_delta" && ev.delta) thinking += ev.delta;
		if ((ev.type === "text_delta" || ev.type === "thinking_delta") && ev.delta) {
			// The run carried over from earlier chunks, then this chunk: a run may span chunks or end inside one.
			const seen = " ".repeat(Math.min(blankRun, BLANK_RUN)) + ev.delta;
			blankRun = /[ \t]*$/.exec(seen)?.[0].length ?? 0;
			if (BLANK_RE.test(seen) && on("watchdog") && !tripped && !quiet) {
				trip(ctx, BLANK, thinking.length);
				return;
			}
		}
		// Code typed as text never runs and is lost, and it runs on to the output limit (minutes each).
		if (ev.type === "text_delta" && on("watchdog") && !toolStarted && textChars > TEXT_CAP && !tripped && !quiet) {
			trip(ctx, CODE_AS_TEXT, textChars);
			return;
		}
		if (ev.type === "text_delta" && ev.delta && on("gates") && !replyTripped) {
			reply += ev.delta;
			if (proseWords(reply) > REPLY_WORDS) {
				replyTripped = true;
				// Only a user reads replies: headless runs just record it.
				const hard = ctx.hasUI && brevityTrips < 2 && !tripped;
				log("long_reply", { words: proseWords(reply), mode: hard ? "abort" : "log" });
				if (hard) {
					brevityTrips++;
					resumeWith =
						`[pi-micro] Your reply passed ${REPLY_WORDS} words and was stopped. Say it again in at most ${REPLY_WORDS} words: ` +
						"the essential point first; if you need something from the user, at most 3 short questions. Details belong in files, not in chat.";
					ctx.abort();
				}
			}
			return;
		}
		if (!on("watchdog") || tripped || quiet) return;
		if (ev.type !== "thinking_delta" || !ev.delta) return;
		let reason = "";
		const budget = cfg.thinkBudget * 2 ** Math.min(stalls, 2);
		if (thinking.length > budget) reason = `thinking passed ${budget} chars`;
		else if (thinking.length >= nextLoopProbe) {
			nextLoopProbe += LOOP_PROBE * 2;
			const norm = thinking.toLowerCase().replace(/\s+/g, " ");
			const probe = norm.slice(-LOOP_PROBE);
			const before = norm.slice(0, -LOOP_PROBE);
			// Seen twice before, not once: quoting code to read it and again to change it is normal (seen live:
			// 9 false stops in 13 minutes on Redis, each on a function quoted twice).
			const first = before.indexOf(probe);
			if (first >= 0 && before.includes(probe, first + 1)) reason = LOOPING;
		}
		// UI: at most 2 aborts per request (a user is waiting and can step in).
		if (!reason || (ctx.hasUI && trips >= 2)) return;
		trip(ctx, reason, thinking.length);
	});

	/**
	 * Cut a runaway reply short. With a UI or pi-micro's runner the reply is aborted and resumed after the run
	 * (agent_end). Bare print mode exits on an aborted turn, so there the steer is queued mid-stream instead:
	 * the loop delivers it after this turn even when the message has no tool calls.
	 */
	function trip(ctx: ExtensionContext, reason: string, chars: number): void {
		trips++;
		stalls++;
		const hard = ctx.hasUI || runner;
		// A loop's end is the loop itself: handing it back would feed it.
		stoppedAt = hard && reason !== CODE_AS_TEXT && reason !== LOOPING ? thinking.trimEnd().slice(-THINK_TAIL).trim() : "";
		log("watchdog", { reason, chars, mode: hard ? "abort" : "steer" });
		if (!hard) {
			quiet = true;
			pi.sendMessage({ customType: "pi-micro-watchdog", content: watchdogSteer(reason, false), display: true }, { deliverAs: "steer" });
			return;
		}
		tripped = reason;
		ctx.abort();
	}

	function watchdogSteer(reason: string, aborted: boolean): string {
		const level = pi.getThinkingLevel();
		const i = THINK_LEVELS.indexOf(level);
		if (i > 1) {
			savedThinking ??= level;
			pi.setThinkingLevel(THINK_LEVELS[i - 1]);
		}
		const { task } = activePath(state);
		const reached = aborted && stoppedAt ? `Your reasoning had got this far (a stopped reply is not kept, so here is its end):\n«…${stoppedAt}»\n` : "";
		stoppedAt = "";
		return (
			`[pi-micro watchdog] Your ${aborted ? "previous reply was stopped" : "last reasoning ran too long"}: ${reason}.\n` +
			reached +
			`Goal: «${state.goal.slice(0, 300)}»${task ? `\nCurrent task: ${task.id} ${task.text}` : ""}\n` +
			(reason === CODE_AS_TEXT
				? "Text does not run and is lost. Put code in files with the write tool; write a big file in pieces (the first part with write, the rest with edit)."
				: reached
					? `${reason === BLANK ? "Ignore the blank space. " : ""}Do not start over: take the next action that reasoning points to now (one tool call). Keep any further reasoning short.`
					: "Do not restart the same deliberation. Pick the single most likely next action and do it now (one tool call or a short answer). Keep any reasoning under 150 words.")
		);
	}

	// ---------------------------------------------------------------- gates

	/** Code files (not tests) a call would change; [] when it changes none or only tests. */
	function codeTargets(tool: string, input: Record<string, unknown>): string[] {
		const paths = tool === "write" || tool === "edit" ? [String(input.path ?? "")] : tool === "bash" ? writeTargets(String(input.command ?? "")) : [];
		return paths.filter((p) => isCodePath(p) && !isTestPath(p, state.brief?.check));
	}

	pi.on("tool_call", async (event, ctx) => {
		const input = event.input as Record<string, unknown>;
		const changes = event.toolName === "write" || event.toolName === "edit" || (event.toolName === "bash" && writesFiles(String(input.command ?? "")));
		const now = phase();
		// The phase decides what may change: nothing before the brief and the plan, only tests until one fails.
		let reason = "";
		if (changes && now === "understand") wantedChange = true;
		if (changes && (now === "understand" || now === "plan")) {
			reason = `[pi-micro gate] Nothing can change yet. ${phaseLine(now, state, facts(), ctx.hasUI)} Reading files and read-only commands are allowed.`;
		} else if (changes && now === "test" && gates.testBlocks < TEST_BLOCKS) {
			const code = codeTargets(event.toolName, input);
			if (code.length) {
				gates.testBlocks++;
				reason =
					`[pi-micro gate] Not changed: ${code.join(", ")} is code, and this step has no failing test yet. ` +
					"Write the test first, in a test file (tests/test_x.py, test_x.py, x.test.ts); the harness runs the check and opens code changes once it fails.";
			}
		}
		if (reason) {
			gates.blocks++;
			log("gate_block", { tool: event.toolName, phase: now, reason: reason.slice(0, 160) });
			return { block: true, reason };
		}
		if (on("gates")) {
			const blocked = gates.check(event.toolName, input);
			if (blocked) {
				log("gate_block", { tool: event.toolName, reason: blocked.slice(0, 160) });
				return { block: true, reason: blocked };
			}
		}
		gates.recordCall(event.toolName, input);
	});

	pi.on("tool_result", async (event, ctx) => {
		stalls = 0;
		unrunNudges = 0;
		const text = textOf(event.content);
		const input = event.input as Record<string, unknown>;
		const before = phase();
		if (gates.onResult(event.toolName, input, event.isError, text)) changedSinceNudge = true;
		if (event.toolName === "bash" && gates.errorStreak >= 2) {
			state = addFailed(state, `\`${String(input.command ?? "").slice(0, 90)}\` -> ${text.trim().split("\n").pop()?.slice(0, 60) ?? "error"}`);
		}
		if (!on("gates") || !gates.dirty || !state.brief?.check || !before || before === "understand" || before === "plan") return;
		const paths = event.toolName === "bash" ? writeTargets(String(input.command ?? "")) : [String(input.path ?? "")];
		if (paths.some((p) => isTestPath(p, state.brief?.check))) gates.stepTests = true;
		// The change is measured right away: its result is part of what the model sees for this call.
		const r = await runCheck(ctx.cwd, "changed");
		if (!r) return;
		let note: string;
		if (r.ok && before === "build") {
			const { task } = activePath(state);
			state = applyOp(state, { op: "done", note: "check passes (closed by the harness)" } as AgendaOp).state;
			markProgress();
			persist();
			log("step_done", { id: task?.id });
			note = `CHECK passing. Step ${task?.id ?? ""} «${clip(task?.text ?? "", 100)}» is done (closed by the harness).${await afterStepClosed(ctx.cwd, task)}`;
			status(ctx);
		} else if (r.ok) {
			note =
				before === "test" && gates.stepTests
					? "CHECK passing, so your test does not fail yet. If this step already works, close it with agenda op=done; otherwise make the test check what this step adds."
					: "CHECK passing.";
		} else {
			if (before === "build") redStreak++;
			const after = phase();
			note = `CHECK FAILING (exit ${r.code}):\n${r.tail}${after && after !== before ? `\nNEXT: ${phaseLine(after, state, facts(), ctx.hasUI)}` : ""}`;
		}
		return { content: [...(event.content as never[]), { type: "text", text: `\n[pi-micro] ${note}` }] as never };
	});

	// ---------------------------------------------------------------- turn / run end

	pi.on("turn_end", async (event, ctx) => {
		const msg = event.message as Msg;
		if (!on("gates") || event.toolResults.length > 0 || msg.role !== "assistant" || msg.stopReason !== "stop") return;
		if (quiet) return; // the watchdog already queued a steer for this reply: the run goes on with it
		const now = phase();
		if (!now) return;
		if ((now === "review" || now === "done") && on("knowledge")) {
			const added = addLessons(knowledge, lessonsIn(textOf(msg.content)));
			if (added) {
				saveKnowledge();
				log("lesson", { added });
			}
		}
		if (now === "review") reviewed = true;
		const reply = textOf(msg.content);
		const questions = (reply.match(/\?/g) ?? []).length;
		const native = nativeToolCall(reply) ?? nativeToolCall(thinkingOf(msg.content));
		const asText = native ? null : textToolCall(reply);
		let nudge = "";
		if (native) {
			const where = nativeToolCall(reply) ? "reply" : "reasoning";
			nudge = `[pi-micro] Your ${native.name} call is inside your ${where} as markup, so it did not run: ${native.call}\nMake it now as a real ${native.name} tool call.`;
		} else if (asText) {
			// Small models often print the call instead of making it: nothing ran.
			nudge = `[pi-micro] Your reply contains a ${asText} call written as text. Text does not run: make the ${asText} tool call itself.`;
		} else if (now === "done" || now === "review") {
			if (lastCheck && !lastCheck.ok) nudge = `[pi-micro] The check \`${state.brief?.check}\` FAILS (the harness ran it), so the work is not done:\n${lastCheck.tail}`;
		} else if (now === "understand" && !wantedChange && !(ctx.hasUI && questions > 3)) {
			// Nothing was attempted: an answered question is a finished request (print mode prints this reply).
		} else if (ctx.hasUI) {
			// A user is there: a question is a legitimate stop, within limits.
			if (questions > 3) nudge = "[pi-micro] At most 3 questions: ask only the 3 that change the result most.";
			else if (questions === 0) nudge = `[pi-micro] Not finished. ${phaseLine(now, state, facts(), true)}`;
		} else {
			nudge = `[pi-micro] Not finished.${questions ? " Nobody can answer questions in this run: decide, note it, continue." : ""} ${phaseLine(now, state, facts(), false)}`;
		}
		// A model that changed files since the last follow-up is working, not stuck: the cap starts again.
		if (changedSinceNudge) nudges = 0;
		if (!nudge) return;
		// A call that did not run is an attempt, not a stop: it has its own cap and leaves the stop cap alone.
		if (native || asText) {
			if (unrunNudges >= MAX_UNRUN) return;
			unrunNudges++;
		} else {
			if (nudges >= (ctx.hasUI ? 1 : MAX_NUDGES)) return;
			nudges++;
			changedSinceNudge = false;
		}
		log("gate_followup", { phase: now, nudge: nudge.slice(0, 160) });
		pendingGate = nudge;
		// Headless: pi does not wait for this handler, so a follow-up queued here could miss the stopping run.
		// The run's end hands it to pi-micro's runner instead (agent_end below, bin/headless.mjs).
		if (ctx.hasUI) pi.sendMessage({ customType: "pi-micro-gate", content: nudge, display: true }, { deliverAs: "followUp" });
	});

	/** Start a new turn once the finished run has unwound (UI sessions only; print mode has exited). */
	function sendWhenIdle(ctx: ExtensionContext, customType: string, content: string): void {
		const send = (tries: number) => {
			if (!ctx.isIdle() && tries > 0) {
				setTimeout(() => send(tries - 1), 50);
				return;
			}
			pi.sendMessage({ customType, content, display: true }, { triggerTurn: true, deliverAs: "followUp" });
		};
		setTimeout(() => send(100), 0);
	}

	pi.on("agent_end", async (_event, ctx) => {
		if (resumeWith) {
			const content = resumeWith;
			resumeWith = "";
			sendWhenIdle(ctx, "pi-micro-brevity", content);
			return;
		}
		if (tripped) {
			const content = watchdogSteer(tripped, true);
			tripped = "";
			if (ctx.hasUI) sendWhenIdle(ctx, "pi-micro-watchdog", content);
			else pi.events.emit(FOLLOW_UP, content); // the runner resumes the run with it
			return;
		}
		if (!pendingGate) return;
		const nudge = pendingGate;
		pendingGate = "";
		// UI: the loop stopped before our turn_end follow-up was queued (handlers are not awaited).
		if (ctx.hasUI) sendWhenIdle(ctx, "pi-micro-gate", nudge);
		// Headless: the runner sends it once pi has finished every handler for this run.
		else pi.events.emit(FOLLOW_UP, nudge);
	});

	// ---------------------------------------------------------------- persisted compaction

	pi.on("session_before_compact", async (event, ctx) => {
		if (!on("compact") || !state.goal) return; // pi's default summary
		const { preparation, signal } = event;
		let notes = "";
		if (cfg.compactNotes && ctx.model) {
			try {
				const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
				if (auth.ok) {
					const convo = serializeConversation(convertToLlm([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]));
					const res = await complete(
						ctx.model,
						{ messages: [{ role: "user", content: [{ type: "text", text: notesPrompt(state, convo) }], timestamp: Date.now() }] },
						{ apiKey: auth.apiKey, headers: auth.headers, maxTokens: 600, signal },
					);
					notes = textOf(res.content);
				}
			} catch (e) {
				log("compact_notes_failed", { error: String(e).slice(0, 200) });
			}
		}
		const files = gates.fileOps();
		for (const f of preparation.fileOps.read) files.read.add(f);
		for (const f of preparation.fileOps.written) files.written.add(f);
		for (const f of preparation.fileOps.edited) files.edited.add(f);
		log("compact", { tokensBefore: preparation.tokensBefore, notes: notes.length });
		return {
			compaction: {
				summary: buildSummary(state, files, notes),
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: { piMicro: true, readFiles: [...files.read], modifiedFiles: [...files.written, ...files.edited] },
			},
		};
	});

	pi.on("session_compact", async () => {
		cut = undefined; // the persisted summary now carries the checkpoint
		workAfterCut = 0;
	});
}
