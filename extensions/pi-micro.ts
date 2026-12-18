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
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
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
	leafItems,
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
import {
	ASK_EXTRA,
	askProblem,
	briefProblem,
	requestTestCommand,
	CONFIRM,
	decisionLines,
	listItems,
	MAX_ASKS,
	openSlots,
	proseWords,
	REPLY_WORDS,
	renderBrief,
	SLOT_HINT,
	SLOTS,
	scriptTestCheck,
	TEST_RUNNER,
	writesFiles,
	type Brief,
	type Slot,
} from "./lib/brief.ts";
import { type CheckResult, type CheckRunner, checkTimeout, sandboxRunner } from "./lib/check.ts";
import { changedSince, checkpoint, diffSince, type Exec, listCheckpoints, restoreFiles } from "./lib/checkpoint.ts";
import { addLessons, type Knowledge, knowledgePath, knowledgePrompt, lessonsIn, readKnowledge, writeKnowledge } from "./lib/knowledge.ts";
import { badCitations, missingRefs, refsNote, shownRuns, testNames, testsDefined, unsourcedUrls, wrongOutputs } from "./lib/claims.ts";
import {
	buildIndex,
	type CodeIndex,
	defsOf,
	embed,
	embedChunks,
	enclosing,
	fileGraph,
	hitLine,
	indexPath,
	loadIndex,
	loadVectors,
	localize,
	makeLocal,
	noteParts,
	notesTodo,
	parseNotes,
	related,
	saveIndex,
	saveVectors,
	scipStale,
	searchIndex,
	stampOf,
	usesOf,
	vectorsFile,
} from "./lib/index.ts";
import { baselineCommand, type Failure, failuresIn, type Impact, impactNote, impactOf, importRoots, SERVICE_TESTS, searchPattern, testCommandFor, testFileOf, testsByReach, touched } from "./lib/impact.ts";
import { cannotIn, hedgeIn, rewordedErrors, ripples, unfinished } from "./lib/finish.ts";
import { changedLines, mutantBlock, survivors } from "./lib/mutate.ts";
import { BRIEF_PLAIN, CASE_HINT, casesOf, EXAMPLE_QUESTION, exampleOf, JARGON_MAX, jargonShare, plainBrief, plainCases, plainMessage, USAGE_HEAD, usageOf, type SideLLM, type SideUI, sideChat, translateCorrection } from "./lib/plain.ts";
import { envProblem, frames, importProblem, warningAsError, whereBlock } from "./lib/trace.ts";
import { runInSandbox, workspaceFile } from "./lib/sandbox.ts";
import { runScip } from "./lib/scip.ts";
import { scoutProblem, scoutPrompt, searchHits } from "./lib/scout.ts";
import { parserFor, syntaxError } from "./lib/syntax.ts";
import { fetchText, type Page, researchPrompt, researchProblem, search } from "./lib/web.ts";
import { audit, auditBlock, readManifests } from "./lib/yagni.ts";
import {
	type FlowFacts,
	failureSignature,
	filterTools,
	hasTestFiles,
	isCodePath,
	isTestPath,
	nativeToolCall,
	type Phase,
	phaseLine,
	phaseOf,
	requireToolCall,
	reviewList,
	textToolCall,
	TOOLS_FOR,
	writeTargets,
	asksForChange,
	assertionFailure,
	planSteps,
} from "./lib/flow.ts";
import { GateTracker } from "./lib/gates.ts";

const STATE_ENTRY = "pi-micro-state";
const THINK_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
const LOOP_PROBE = 240;
/** Server-side cap on one reply's thinking (tokens). Runaway thinking used to eat the whole 16k reply. */
const THINK_TOKENS = 4096;
/** Thinking cap for the plain-language side chat's calls: rewording needs little. */
const SIDE_THINK = 512;
/** Thinking cap for /index's notes: describing code needs little. */
const INDEX_THINK = 256;

/** The done phase with a user who does not program (seen live: three follow-up replies about an "automatic checker"). */
export const PLAIN_READER =
	"The person reading has never programmed: everyday words only, no code, file, function or test names, no talk about how you checked your work. " +
	"If they need to run it, give the exact command to type, on its own line.";

let checkRunner: CheckRunner = sandboxRunner;
/** The harness's own sandboxed commands (git checkpoints, the YAGNI audit). */
let sandboxExec: Exec = (argv, cwd, opts) => runInSandbox({ workspace: cwd, readOnly: opts?.readOnly ?? [] }, argv, opts);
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
/**
 * The existing tests the change reaches, run by the harness at review: at most this many files, each in its own run of at
 * most AFFECTED_FILE_MS (seen on iceberg: tests/io/test_pyarrow.py never finishes without the network), AFFECTED_MS in all.
 */
const AFFECTED_FILES = 6;
const AFFECTED_FILE_MS = 90_000;
const AFFECTED_MS = 300_000;
/** Folders a project's tests need that git does not track (environments, dependencies): linked into a baseline copy. */
const ENV_DIRS = [".venv", "venv", "node_modules", ".m2repo", ".maven", ".jdk"];
/** pytest cuts each failure's reason to the terminal's width, 80 without one: the harness's own runs get a wide one. */
const WIDE = "COLUMNS=250 ";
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
/** The same failure this many times in a row in BUILD, or this many red changes: the attempt is rolled back. */
const SAME_FAIL = 4;
const RED_LIMIT = 8;
/** Rollbacks per step; the next trigger gives the step up (blocked), so a step can never loop forever. */
const MAX_ROLLBACKS = 2;
/** Tool calls in a row without a file change after which a reply is no longer forced to be a tool call. */
const FORCE_IDLE_CAP = 30;

/** The request payload with a thinking cap, or undefined to leave it as it is. */
export function withThinkingCap(model: unknown, payload: unknown, tokens = THINK_TOKENS): Record<string, unknown> | undefined {
	const m = model as { api?: string; baseUrl?: string; reasoning?: boolean } | undefined;
	if (!m?.reasoning || m.api !== "openai-completions" || !/\/\/(?:127\.0\.0\.1|localhost)[:/]/.test(m.baseUrl ?? "")) return undefined;
	const p = payload as Record<string, unknown> | undefined;
	if (!p || typeof p !== "object" || "thinking_budget_tokens" in p) return undefined;
	return { ...p, thinking_budget_tokens: tokens };
}

/**
 * Whether requests to this model carry the server-side thinking cap: the server then ends the thinking itself and the
 * reply keeps it, so the watchdog cuts loops only, not length. Cutting by length as well threw away reasoning that was
 * still converging (seen live: 104 of 132 stopped replies in a day of benchmark runs, one right after "so the fix is
 * to use -exponent").
 */
export function serverCapsThinking(model: unknown): boolean {
	return withThinkingCap(model, {}) !== undefined;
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

/**
 * The view without the clarification turns: assistant messages that only called ask, and their results.
 * A group is kept when the next message is not an assistant reply (two user turns in a row break templates).
 */
export function dropAsks<T extends Msg>(messages: T[]): T[] {
	const out: T[] = [];
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		const calls = m.role === "assistant" && Array.isArray(m.content) ? (m.content as { type?: string; name?: string; id?: string }[]).filter((c) => c?.type === "toolCall") : [];
		if (calls.length && calls.every((c) => c.name === "ask")) {
			const ids = new Set(calls.map((c) => c.id));
			let j = i + 1;
			while (j < messages.length && messages[j].role === "toolResult" && ids.has(messages[j].toolCallId)) j++;
			if (messages[j]?.role === "assistant") {
				i = j - 1;
				continue;
			}
		}
		out.push(m);
	}
	return out;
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
	/** Changes blocked before the brief and the plan, since the last brief: a model that keeps trying is told the count. */
	let earlyBlocks = 0;
	let checking: Promise<unknown> = Promise.resolve();
	// rollback (circuit breaker): the last checkpoint, and how the current step has been failing
	let lastSha = "";
	let lastSig = "";
	let sameFail = 0;
	let rollbacks = 0;
	let resetView = false; // after a rollback the next call starts from a fresh view
	let idleCalls = 0; // tool calls since the last file change
	// code index (lib/index.ts): built lazily, rebuilt for changed files after the workspace changes
	let codeIndex: CodeIndex | undefined;
	let indexFile = "";
	let indexStale = true;
	let localized = { goal: "", line: "", vectors: false };
	/** File text before an edit, by tool call id, for the syntax gate's undo. */
	const preEdit = new Map<string, string>();
	/** The checkpoint taken with the brief: the finish audit reads the change since then. */
	let baselineSha = "";
	/** What the model was unsure of, could not do, or left unfinished (result file; with a user it is asked). */
	const openPoints = new Set<string>();
	let lastGaps: string[] = [];
	/** Existing tests the change broke (the harness ran them at review; lib/impact.ts). */
	let lastRegressions: Failure[] = [];
	/** The test files (or classes) run at the baseline, and the tests that failed there. */
	const baselineRan = new Set<string>();
	const baselineFailed = new Set<string>();
	/** Test files that did not finish in time here: not run again. */
	const slowTests = new Set<string>();
	/** What the blast radius notes and the automatic lookups already showed: never twice the same. */
	const impactShown = new Map<string, string>();
	const autoLooked = new Set<string>();
	let hedgeSeen: unknown;
	let cannotNudged = false;
	let finishNudged = false;
	/** Check runs and test commands since the FINISH list: a «still uses» line is closed by a run, not by a claim. */
	let runsSinceFinish = 0;
	let evidenceNudged = false;
	let laterAsks = 0;
	let exampleAsked = false; // per goal: the user was asked for one concrete example before the brief
	let programCheckRefused = false; // per goal: a brief whose check runs the program was refused once (the next stands)
	let request = ""; // the whole first request: the goal keeps only its start, and a test command may come last
	let casesAsked = false; // per goal: the user was asked about unusual situations before the brief
	let finalReply = "";
	const stuckAsked = new Set<string>();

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

	/** The run's outcome for pi-micro-best (PI_MICRO_RESULT_FILE). */
	function writeResult(): void {
		if (!cfg.resultFile) return;
		try {
			writeFileSync(cfg.resultFile, JSON.stringify({ goal: state.goal, phase: phase(), brief: state.brief ?? null, check: lastCheck ? { ...lastCheck, output: undefined } : null, failed: state.failed, open: [...openPoints] }, null, 2));
		} catch {
			/* never breaks the agent */
		}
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
			// A passing check means the environment is good enough now (seen live: `pytest` was not found, then
			// `python3 -m pytest` passed, and the user was still told a checker "is not set up").
			if (lastCheck.ok) for (const p of [...openPoints]) if (p.startsWith("environment: ")) openPoints.delete(p);
			runsSinceFinish++;
			log("check", { why, ok: lastCheck.ok, code: lastCheck.code, ms: lastCheck.ms });
			writeResult();
			return lastCheck;
		});
		checking = run.catch(() => undefined);
		return run;
	}

	/** Whether code (not tests) changed since the step began (its checkpoint); true when that cannot be told. */
	async function codeChangedInStep(cwd: string): Promise<boolean> {
		if (!lastSha) return true;
		const check = state.brief?.check ?? "";
		const changed = await changedSince(sandboxExec, cwd, lastSha);
		return !changed || changed.some(([, p]) => !p.startsWith(".git/") && isCodePath(p) && !isTestPath(p, check));
	}

	function markProgress(): void {
		gates.onProgress();
	}

	/** What keeps the work from being 100% done: steps given up, and the change since the baseline (lib/finish.ts). */
	async function finishGaps(cwd: string): Promise<string[]> {
		if (!on("finish")) return [];
		const blocked = leafItems(state)
			.filter((i) => i.status === "blocked")
			.map((i) => `step ${i.id} «${clip(i.text, 60)}» was given up${i.note ? `: ${clip(i.note, 80)}` : ""}`);
		const change = await changeSince(cwd);
		const diff = change?.diff ?? null;
		const read = (p: string) => {
			const file = workspaceFile(cwd, join(cwd, p));
			return file ? readFileSync(file, "utf8") : null;
		};
		const broken = change && on("impact") ? await regressions(cwd, change) : [];
		return [...blocked, ...broken, ...(diff ? [...unfinished(diff, state.brief?.check ?? ""), ...rewordedErrors(diff, read, state.brief?.check ?? ""), ...ripples(diff, read, state.brief?.check ?? "")] : [])];
	}

	/** The change since the baseline (git diff -U0) and the files it added; null without a baseline. */
	async function changeSince(cwd: string): Promise<{ diff: string; added: Set<string> } | null> {
		const diff = baselineSha ? await diffSince(sandboxExec, cwd, baselineSha) : null;
		if (diff === null) return null;
		const added = new Set<string>();
		let file = "";
		for (const l of diff.split("\n")) {
			if (l.startsWith("diff --git ")) file = / b\/(.+)$/.exec(l)?.[1] ?? "";
			else if (l.startsWith("new file mode") && file) added.add(file);
		}
		return { diff, added };
	}

	/**
	 * The change's blast radius (lib/impact.ts), of `files` only when given. A file this work added has no users yet, and
	 * the tests it added are its own, not existing ones.
	 */
	async function radius(cwd: string, change: { diff: string; added: Set<string> }, files: string[] | undefined, max: number): Promise<Impact[]> {
		const check = state.brief?.check ?? "";
		const isTest = (p: string) => isTestPath(p, check);
		const idx = await currentIndex(cwd);
		const list = touched(idx, change.diff, isTest).filter((t) => !change.added.has(t.file) && (!files || files.includes(t.file)));
		const impacts = impactOf(cwd, idx, list, isTest, max);
		for (const i of impacts) for (const f of [...i.tests.keys()]) if (change.added.has(f)) i.tests.delete(f);
		return impacts;
	}

	/** The existing test files a change reaches that can run here (integration tests need services, some never finish), best first. */
	function runnableTests(impacts: Impact[], k: number): string[] {
		return testsByReach(impacts)
			.filter((f) => !SERVICE_TESTS.test(f) && !slowTests.has(f))
			.slice(0, k);
	}

	/**
	 * The existing tests the change reaches, run by the harness: one that passed before the change and fails now is a gap
	 * (fix the code, not the test); one that failed before as well is not this work's. Seen in the benchmark (iceberg-4304,
	 * -4277): fixes that passed their own tests broke tests in other files that the model never ran.
	 */
	async function regressions(cwd: string, change: { diff: string; added: Set<string> }): Promise<string[]> {
		// A file with a test the change broke is run again until it passes, whatever else the change reaches by then.
		const sticky = lastRegressions.map((f) => testFileOf(f.id));
		lastRegressions = [];
		const check = state.brief?.check ?? "";
		if (!on("index") || !check) return [];
		const t0 = Date.now();
		const files = [...new Set([...sticky, ...runnableTests(await radius(cwd, change, undefined, 6), AFFECTED_FILES)])];
		if (!testCommandFor(check, files)) return [];
		// One run per file: a file that hangs here costs its own time only, and is not run again.
		const failed: Failure[] = [];
		const end = Date.now() + AFFECTED_MS;
		for (const f of files) {
			const left = end - Date.now();
			const r = left > 10_000 ? await checkRunner(`${WIDE}${testCommandFor(check, [f])}`, cwd, Math.min(AFFECTED_FILE_MS, left)).catch(() => undefined) : undefined;
			if (!r || r.code === null) slowTests.add(f);
			else if (!r.ok) failed.push(...failuresIn(r.output ?? r.tail));
		}
		// The files with failures, run once more on the baseline's code: a test that fails there too is not this work's.
		const fresh = [...new Set(failed.map((f) => testFileOf(f.id)))].filter((f) => !baselineRan.has(f));
		if (fresh.length) {
			const command = baselineCommand(baselineSha, `${WIDE}${testCommandFor(check, fresh)}`, ENV_DIRS, importRoots(cwd));
			const before = await checkRunner(command, cwd, Math.min(AFFECTED_MS, AFFECTED_FILE_MS * fresh.length)).catch(() => undefined);
			const out = before?.output ?? before?.tail ?? "";
			// Only a run that got as far as running the tests says anything about them.
			if (before && before.code !== null && /\b\d+ (passed|failed|errors?)\b|Tests run: \d+/.test(out)) {
				for (const f of fresh) baselineRan.add(f);
				for (const f of failuresIn(out)) baselineFailed.add(f.id);
			}
		}
		lastRegressions = failed.filter((f) => !baselineFailed.has(f.id));
		log("regressions", { files: files.length, slow: files.filter((f) => slowTests.has(f)).length, failed: failed.length, broken: lastRegressions.length, ms: Date.now() - t0 });
		return lastRegressions.length ? [regressionLine(check)] : [];
	}

	function regressionLine(check: string): string {
		const n = lastRegressions.length;
		const known = lastRegressions.every((f) => baselineRan.has(testFileOf(f.id)));
		return (
			`${n} existing test${n > 1 ? "s" : ""} ${known ? `passed before your change and fail${n > 1 ? "" : "s"} now` : `fail${n > 1 ? "" : "s"} now`} (the harness ran the tests your change reaches): ` +
			`${lastRegressions
				.slice(0, 4)
				.map((f) => `${f.id}${f.msg ? ` (${clip(f.msg, 90)})` : ""}`)
				.join("; ")}${n > 4 ? `; +${n - 4} more` : ""}. ` +
			`Fix the code, not those tests, and run \`${testCommandFor(
				check,
				lastRegressions.slice(0, 8).map((f) => f.id),
			)}\``
		);
	}

	/**
	 * Regular lookups without being asked: a search of the code (grep, rg) also gets the index's answer, by name or by
	 * meaning, and the first read of a code file gets who uses it and its tests. Once per pattern and per file.
	 */
	async function autoLookup(cwd: string, tool: string, input: Record<string, unknown>): Promise<string> {
		const check = state.brief?.check ?? "";
		const pattern = tool === "bash" ? searchPattern(String(input.command ?? "")) : "";
		const file = tool === "read" ? relative(cwd, gates.abs(input.path)) : "";
		const key = pattern.length >= 3 ? `search:${pattern}` : file ? `read:${file}` : "";
		if (!key || autoLooked.has(key)) return "";
		autoLooked.add(key);
		const idx = await currentIndex(cwd);
		const list = (xs: string[], k: number) => `${xs.slice(0, k).join(", ")}${xs.length > k ? ` +${xs.length - k} more` : ""}`;
		let lines: string[] = [];
		if (file) {
			if (!idx.files[file] || isTestPath(file, check)) return "";
			const users = [...fileGraph(idx)].filter(([f, to]) => f !== file && to.has(file)).map(([f]) => f);
			const code = users.filter((f) => !isTestPath(f, check));
			const tests = users.filter((f) => isTestPath(f, check));
			lines = [`${file} is used by ${code.length} file${code.length === 1 ? "" : "s"}${code.length ? ` (${list(code, 4)})` : ""}; tests that use it: ${tests.length ? list(tests, 4) : "none"}`];
		} else if (/^[A-Za-z_][\w.]*$/.test(pattern)) {
			const defs = defsOf(idx, pattern)
				.filter((h) => !isTestPath(h.file, check))
				.slice(0, 2);
			if (!defs.length) return "";
			const sites = usesOf(cwd, idx, pattern, true, "all", 80)
				.flatMap((u) => {
					const m = /^(.+?):(\d+): /.exec(u);
					return m ? [{ file: m[1], line: Number(m[2]) }] : [];
				})
				.filter((s) => !defs.some((d) => d.file === s.file && s.line >= d.line && s.line <= d.end));
			const by = [...new Set(sites.filter((s) => !isTestPath(s.file, check)).map((s) => `${enclosing(idx, s.file, s.line) ?? "top level"} (${s.file}:${s.line})`))];
			const tests = [...new Set(sites.filter((s) => isTestPath(s.file, check)).map((s) => s.file))];
			lines = [`${pattern} is defined at ${defs.map((d) => hitLine(d, idx)).join("; ")}`, `called from ${by.length ? list(by, 3) : "nowhere else"}; tests that call it: ${tests.length ? list(tests, 3) : "none"}`];
		} else {
			const qv = idx.vectors ? await queryVector(pattern) : undefined;
			const hits = searchIndex(cwd, idx, pattern, 3, qv).map((h) => hitLine(h, idx));
			if (hits.length) lines = [`Definitions most related to «${clip(pattern, 60)}» (${qv ? "words and meaning" : "words"}): ${hits.join("; ")}`];
		}
		log("auto_lookup", { kind: file ? "read" : "search", n: lines.length });
		return lines.length ? `[pi-micro index] ${lines.join("\n")}` : "";
	}

	function finishBlock(gaps: string[]): string {
		return gaps.length
			? `\n[pi-micro FINISH] Not 100% done yet (the harness read your change since the baseline):\n${gaps.map((g) => `- ${g}`).join("\n")}\nFinish each one. If one cannot be done, say so plainly, and why.`
			: "";
	}

	/** Where a failure is and whether it is the environment's, read off the whole error output (lib/trace.ts). */
	function diagnosis(cwd: string, r: CheckResult): string {
		if (!on("trace") || r.ok) return "";
		const out = r.output ?? r.tail;
		const where = whereBlock(frames(out, cwd), cwd);
		const env = envProblem(out, cwd);
		if (env) openPoints.add(`environment: ${env}`);
		const imported = env ? null : importProblem(out, cwd);
		const warned = env || imported ? null : warningAsError(out, cwd, changedFiles(cwd), state.brief?.check ?? "");
		if (warned) openPoints.add(`environment: a warning made into an error: ${warned.warning.slice(0, 100)}`);
		return (
			(where ? `\n${where}` : "") +
			(env
				? `\n[pi-micro] This failure comes from the environment, not from your code: ${env}. Nothing can be installed here (no network). Do not change the code to work around it: tell the user (with a user present, call ask), and say so in your final answer.`
				: "") +
			(imported ? `\n[pi-micro] This failure comes from how the check runs, not from your code: ${imported}.` : "") +
			(warned
				? `\n[pi-micro] This failure is a warning, not a bug in your code: ${warned.text}. Do not change the code under test for it. ` +
					`Test what you changed without that path, or mark your test with @pytest.mark.filterwarnings("ignore:${warned.warning.slice(0, 50).replace(/["\\]/g, "")}"), and say so in your final answer.`
				: "")
		);
	}

	/** Files this work wrote or edited, relative to the workspace. */
	function changedFiles(cwd: string): string[] {
		return [...new Set([...gates.written, ...gates.edited])].map((f) => relative(cwd, f));
	}

	/** Whether a failed check failed for reasons outside the code (the environment, how the check runs): a rollback would not help. */
	function notTheCode(cwd: string, r: CheckResult): boolean {
		if (!on("trace")) return false;
		const out = r.output ?? r.tail;
		return !!(envProblem(out, cwd) ?? importProblem(out, cwd) ?? warningAsError(out, cwd, changedFiles(cwd), state.brief?.check ?? ""));
	}

	/**
	 * A step closed (by the model or the harness): reset step facts, save a git checkpoint when it
	 * closed green, and say what comes next (the REVIEW list carries the measured YAGNI findings).
	 */
	async function afterStepClosed(cwd: string, closed?: { id?: string; text?: string }): Promise<string> {
		gates.onStep();
		redStreak = 0;
		sameFail = 0;
		lastSig = "";
		rollbacks = 0;
		let saved = "";
		if (closed && lastCheck?.ok) {
			const cp = await checkpoint(sandboxExec, cwd, `pi-micro: step ${closed.id ?? ""} «${clip(closed.text ?? "", 80)}», check passing (${state.brief?.check ?? ""})`);
			log("checkpoint", { sha: cp.sha, note: cp.note });
			if (cp.sha) lastSha = cp.sha;
			if (cp.note.startsWith("checkpoint")) saved = ` Git ${cp.note}.`;
		}
		const next = phase();
		if (next === "review") {
			const check = state.brief?.check ?? "";
			const findings = await audit(sandboxExec, cwd, manifests, check);
			log("yagni", { findings: findings.length });
			let mutants = "";
			if (on("mutants") && cfg.mutants > 0 && lastCheck?.ok && check) {
				const files = [...new Set([...gates.written, ...gates.edited])].filter((f) => isCodePath(f) && !isTestPath(relative(cwd, f), check) && workspaceFile(cwd, f));
				const diff = baselineSha ? await diffSince(sandboxExec, cwd, baselineSha) : null;
				const m = await survivors(checkRunner, cwd, check, files, cfg.mutants, checkTimeout(slowest.ms), diff === null ? undefined : changedLines(diff));
				log("mutants", { tried: m.tried, survived: m.lines.length });
				mutants = mutantBlock(m.lines, m.tried);
			}
			lastGaps = await finishGaps(cwd);
			return `${saved}\n${reviewList(state)}${auditBlock(findings)}${mutants}${finishBlock(lastGaps)}${on("knowledge") ? LESSON_ASK : ""}`;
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
		cannotNudged = false;
		finishNudged = false;
		evidenceNudged = false;
		laterAsks = 0;
		lastGaps = [];
		lastRegressions = [];
		baselineRan.clear();
		baselineFailed.clear();
		slowTests.clear();
		impactShown.clear();
		autoLooked.clear();
		lastCheck = undefined;
		hasTests = false;
		reviewed = false;
		earlyBlocks = 0;
		redStreak = 0;
		sameFail = 0;
		lastSig = "";
		rollbacks = 0;
		// Checkpoints belong to one goal: a rollback must never go back to another goal's (or session's) state.
		lastSha = "";
		baselineSha = "";
		gates.onStep();
	}

	/**
	 * The circuit breaker for a step that keeps failing the same way: the code (never the tests) goes back to
	 * the last checkpoint, the failed approach is recorded, and the model's view restarts from a summary, so
	 * it does not keep patching on top of its own broken attempts. After MAX_ROLLBACKS the step is given up.
	 * Returns the note for the tool result, or "" when nothing could be rolled back.
	 */
	async function rollback(cwd: string, r: CheckResult, ctx?: ExtensionContext): Promise<string> {
		const check = state.brief?.check ?? "";
		const { task } = activePath(state);
		const last = clip(r.tail.split("\n").pop() ?? "", 120);
		const why = sameFail >= SAME_FAIL ? `the same failure ${sameFail} times in a row` : `${redStreak} changes in a row and the check still fails`;
		if (rollbacks >= MAX_ROLLBACKS && ctx?.hasUI && on("ask") && task && !stuckAsked.has(task.id)) {
			// Stuck: with a user there, they are asked (in plain words, with the plain layer) before the step is given up.
			stuckAsked.add(task.id);
			const q = {
				question: `Step «${clip(task.text, 100)}» still fails after ${rollbacks} rollbacks (${why}): ${last}. What should I do?`,
				options: ["Try a different approach for this step", "Skip this step and finish the rest"],
			};
			let answer = "";
			try {
				answer = on("plain")
					? await sideChat(sideLLM(ctx, undefined), sideUI(ctx, undefined), q, state.goal).then((o) => (o.delegated ? "" : o.decision))
					: ((await ctx.ui.select(q.question, q.options, { timeout: 600_000 })) ?? "");
			} catch (e) {
				log("stuck_ask_failed", { error: String(e).slice(0, 200) });
			}
			log("stuck_ask", { id: task.id, answer: answer.slice(0, 120) });
			if (answer && answer !== q.options[1]) {
				rollbacks = 0;
				sameFail = 0;
				redStreak = 0;
				lastSig = "";
				state = addFailed(state, `step ${task.id}: ${why}; the user said: ${clip(answer, 120)}`);
				persist();
				return `[pi-micro ASKED THE USER] Step ${task.id} kept failing (${why}), so the harness asked the user. Their answer: ${answer}\nDo that now.`;
			}
		}
		if (rollbacks >= MAX_ROLLBACKS) {
			const res = applyOp(state, { op: "block", note: `harness: ${why} after ${rollbacks} rollbacks` } as AgendaOp);
			state = addFailed(res.state, `step ${task?.id ?? "?"} given up: ${last}`);
			markProgress();
			persist();
			log("step_blocked", { id: task?.id, why });
			return `[pi-micro ROLLBACK] ${why}, after ${rollbacks} rollbacks: the harness gave step ${task?.id ?? ""} up (blocked).${await afterStepClosed(cwd)}`;
		}
		const changed = await changedSince(sandboxExec, cwd, lastSha);
		const code = (changed ?? []).filter(([, p]) => !p.startsWith(".git/") && !isTestPath(p, check));
		if (!code.length || !(await restoreFiles(sandboxExec, cwd, lastSha, code))) return "";
		rollbacks++;
		state = addFailed(state, `step ${task?.id ?? "?"} attempt rolled back (${why}): ${last}`);
		persist();
		for (const [, p] of code) gates.readPaths.delete(gates.abs(p));
		redStreak = 0;
		sameFail = 0;
		lastSig = "";
		gates.dirty = true;
		resetView = true;
		log("rollback", { sha: lastSha, files: code.length, why, n: rollbacks });
		const now = await runCheck(cwd, "rollback");
		return (
			`[pi-micro ROLLBACK] ${why} («${last}»). The harness put ${code.length} code file(s) back to checkpoint ${lastSha} (your tests stay: ${code.map(([, p]) => p).join(", ").slice(0, 200)}) ` +
			"and cleared those attempts from your view. That approach is recorded as failed: read the failing test and the code again, then try a different approach." +
			(now ? `\nCHECK now: ${now.ok ? "passing" : `FAILING (exit ${now.code})\n${now.tail}`}` : "")
		);
	}

	// ---------------------------------------------------------------- session lifecycle

	pi.on("session_start", async (_event, ctx) => {
		state = emptyState();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === STATE_ENTRY) state = restoreState(entry.data);
		}
		sessionId = ctx.sessionManager.getSessionId();
		gates = new GateTracker(ctx.cwd);
		if (on("aging")) gates.clipAfter = cfg.agingKeep;
		cut = undefined;
		workAfterCut = 0;
		resetFlow();
		hasTests = hasTestFiles(ctx.cwd, state.brief?.check);
		manifests = readManifests(ctx.cwd);
		knowledgeFile = knowledgePath(ctx.cwd);
		indexFile = indexPath(ctx.cwd);
		codeIndex = undefined;
		indexStale = true;
		vecLogged = false;
		vecUnsaved = false;
		vecSavedAt = 0;
		localized = { goal: "", line: "", vectors: false };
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
			openPoints.clear();
			exampleAsked = false;
			programCheckRefused = false;
			request = text;
			casesAsked = false;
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
		idleCalls = 0;
		finalReply = "";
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
				// Seen on a real bug (iceberg-4774): step 1 already did what steps 2 and 3 planned. Told to write a test anyway,
				// the model wrote a broken one and spent 30 minutes on it, where main closed in 13. A step an earlier step made
				// work closes by naming the test that covers it: a test file changed in this work must define it, and the
				// check passes (above).
				const note = String(params.note ?? "");
				const covering = phase() === "test" && !gates.stepTests ? await coveringTests(ctx.cwd, note) : [];
				if (covering.length) log("step_covered", { tests: covering });
				else if (phase() === "test" && !gates.stepTests) {
					log("gate_block", { tool: "agenda", reason: "no test" });
					throw new Error(
						"[pi-micro gate] Not closed: TEST comes first. Write a test that fails until this step works; the harness closes the step when it passes. " +
							'If an earlier step already made this work, close it with op=done and name the test that covers it (or its test file, changed in this work) in note, e.g. note="covered by test_add_twice"' +
							(testNames(note).length ? " (no test file changed in this work defines the test your note names)" : "") +
							". Only a step that truly cannot have a test is closed with op=block and the reason; a blocked step is reported to the user as not done.",
					);
				}
			}
			let items = Array.isArray(params.items) ? params.items.map((i) => (typeof i === "string" ? i : i.text)) : params.items;
			let planNote = "";
			if (params.op === "plan" && on("gates") && items !== undefined) {
				const listed = Array.isArray(items) ? items.map(String) : String(items).split(/\n|;/).map((t) => t.trim()).filter(Boolean);
				const { steps, dropped } = planSteps(listed, state.brief?.summary ?? state.goal);
				if (dropped.length) {
					items = steps;
					planNote =
						`\nNot steps, because every step already holds them (its failing test reproduces, finding the code is part of the work, the check that closes it verifies): ` +
						`${dropped.map((d) => `«${clip(d, 80)}»`).join(", ")}. If one of them is a behaviour the code must have, add it with op=add.`;
					log("plan_activities", { dropped: dropped.length, steps: steps.length });
				}
			}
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
			return { content: [{ type: "text", text: result.message + planNote + next }], details: { op: op.op } };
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
			const draft: Brief = {
				summary: params.summary.trim(),
				criteria: listItems(params.criteria),
				assumptions: listItems(params.assumptions),
				...(state.answers?.length ? { decisions: decisionLines(state.answers) } : {}),
				check: String(params.check ?? "").trim(),
				by: ctx.hasUI ? "user" : "headless",
			};
			const testCommand = requestTestCommand(request || state.goal);
			const problem = briefProblem(draft.summary, draft.criteria, draft.check, { programCheckOk: programCheckRefused, testCommand });
			if (problem) {
				// Refused for the check alone: the next brief keeps it (briefProblem says so).
				if (!briefProblem(draft.summary, draft.criteria, draft.check, { programCheckOk: true })) programCheckRefused = true;
				throw new Error(`[pi-micro] Brief not accepted: ${problem}`);
			}
			const asPytest = scriptTestCheck(draft.check, ctx.cwd, testCommand);
			const checkNote = asPytest
				? `\nYour check ran ${draft.check.split(/\s+/).find((w) => w.endsWith(".py"))} as a plain script: that runs none of the tests in it, so it would pass even if they fail. The check is now \`${asPytest}\`: use it for your own test runs too.`
				: "";
			if (asPytest) {
				log("check_fixed", { from: draft.check, to: asPytest });
				draft.check = asPytest;
			}
			// A user who does not program confirms a plan by its gist; the exact use (names, commands, outputs) only comes
			// from an example in their own words. Asked once per goal, before the first brief, unless they gave one already.
			// Asked even after a done_when question: seen live, "Everything works exactly as it should." settled nothing.
			if (ctx.hasUI && on("plain") && !exampleAsked) {
				exampleAsked = true;
				const words = ((await ctx.ui.input(EXAMPLE_QUESTION, "", { timeout: 600_000, signal })) ?? "").trim();
				if (words) {
					const meant = await exampleOf(sideLLM(ctx, signal), state.goal, words);
					const answer = meant || `the user's example: ${words}`;
					state = { ...state, answers: [...(state.answers ?? []), { slot: "done_when", question: "an example of use and its result", answer }] };
					persist();
					log("example", { translated: !!meant });
					return {
						content: [
							{
								type: "text",
								text: `Before confirming, the user showed how they will use it, in their words: «${words}».${meant ? ` In technical terms: ${meant}` : ""}\nMake the brief match it exactly (the same names, commands and outputs; one criterion for each use), then call brief again.`,
							},
						],
						details: { confirmed: false },
					};
				}
			}
			// Unusual situations (wrong input, missing, twice, zero): the user decides what it does and the exact words it shows.
			if (ctx.hasUI && on("plain") && !casesAsked) {
				casesAsked = true;
				const llm = sideLLM(ctx, signal);
				const questions = await plainCases(llm, state.goal, [draft.summary, ...draft.criteria].join(" "));
				const talk: [string, string][] = [];
				for (const q of questions) {
					const said = ((await ctx.ui.input(`${q}\n${CASE_HINT}`, "", { timeout: 600_000, signal })) ?? "").trim();
					if (said) talk.push([q, said]);
				}
				const cases = talk.length ? await casesOf(llm, state.goal, talk) : [];
				log("cases", { asked: questions.length, answered: talk.length, criteria: cases.length });
				if (cases.length) {
					state = {
						...state,
						answers: [...(state.answers ?? []), ...cases.map((c) => ({ slot: "errors" as const, question: "an unusual situation", answer: c }))],
					};
					persist();
					return {
						content: [
							{
								type: "text",
								text:
									`Before confirming, the user settled unusual situations, in their words:\n${talk.map(([q, a]) => `- «${q}» -> «${a}»`).join("\n")}\n` +
									`In technical terms:\n${cases.map((c) => `- ${c}`).join("\n")}\n` +
									"Add one criterion for each (any text it shows exactly as quoted), then call brief again.",
							},
						],
						details: { confirmed: false },
					};
				}
			}
			if (ctx.hasUI && on("plain")) {
				const said = await confirmPlain(ctx, draft, signal);
				if (said !== true) {
					log("brief", { confirmed: false, corrected: !!said, plain: true });
					return {
						content: [
							{
								type: "text",
								text: said
									? `The user did not confirm the brief. ${said} If anything is still unclear, call ask (one question, 2-4 options); otherwise call brief again with the correction.`
									: "The user did not confirm the brief. Find out what is wrong with ask (one question, 2-4 options), or stop and wait for the user.",
							},
						],
						details: { confirmed: false },
					};
				}
			} else if (ctx.hasUI) {
				const choice = await ctx.ui.select(`pi-micro: is this what you want?\n\n${renderBrief(draft)}`, [...CONFIRM], { timeout: 600_000, signal });
				if (choice !== CONFIRM[0]) {
					const fix = choice === CONFIRM[1] ? await ctx.ui.input("What is wrong or missing?", "", { timeout: 600_000, signal }) : undefined;
					log("brief", { confirmed: false, corrected: !!fix?.trim() });
					return {
						content: [
							{
								type: "text",
								text: fix?.trim()
									? `The user did not confirm the brief. Their correction: «${fix.trim()}». If anything is still unclear, call ask (one question, 2-4 options); otherwise call brief again with the correction.`
									: "The user did not confirm the brief. Find out what is wrong with ask (one question, 2-4 options), or stop and wait for the user.",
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
			// A baseline checkpoint, so even the first step can be rolled back to where the work started.
			let baseline = "";
			if (on("gates") && on("rollback")) {
				const cp = await checkpoint(sandboxExec, ctx.cwd, "pi-micro: baseline, before any change");
				log("checkpoint", { sha: cp.sha, note: cp.note, baseline: true });
				baselineSha = cp.sha ?? "";
				if (cp.sha) lastSha = cp.sha;
				if (cp.note.startsWith("checkpoint")) baseline = `\nGit baseline ${cp.note.replace(/^checkpoint /, "")}.`;
			}
			const now = phase();
			return {
				content: [
					{
						type: "text",
						text:
							`Brief ${draft.by === "user" ? "confirmed by the user" : "recorded (no user to confirm: your assumptions stand)"}.` +
							checkNote +
							(draft.decisions?.length ? `\nDECIDED BY THE USER:\n${draft.decisions.map((d) => `- ${d}`).join("\n")}` : "") +
							(r ? `\nCHECK now: ${r.ok ? "passing" : `FAILING (exit ${r.code})\n${r.tail}${diagnosis(ctx.cwd, r)}`}` : "") +
							baseline +
							(now ? `\nNEXT: ${phaseLine(now, state, facts(), ctx.hasUI)}` : ""),
					},
				],
				details: { confirmed: true },
			};
		},
	});

	pi.registerTool({
		name: "ask",
		label: "Ask",
		description:
			`Ask the user ONE question when you are unsure what they want, before the brief or later while working, instead of guessing (${SLOTS.map((s) => `${s}: ${SLOT_HINT[s]}`).join("; ")}). ` +
			"Give 2-4 short concrete options in your own technical terms: the harness asks the user in plain words and brings back their decision. Only ask what changes the result.",
		promptSnippet: "ask: one multiple-choice question to the user when unsure (they answer in plain words)",
		parameters: Type.Object({
			slot: StringEnum(SLOTS, { description: "The open point this question settles" }),
			question: Type.String({ description: "One plain question, at most 30 words" }),
			options: Type.Array(Type.String(), { description: "2-4 short concrete choices" }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const question = String(params.question ?? "").trim();
			if (!ctx.hasUI) {
				if (question) openPoints.add(`question for the user: ${clip(question, 160)}`);
				throw new Error(
					state.brief
						? "[pi-micro] Nobody can answer in this run: take the option that changes the least, and name it in your final answer."
						: "[pi-micro] Nobody can answer in this run: put the open point in the brief's assumptions and call brief.",
				);
			}
			const later = !!state.brief; // asked while working: the user's decision joins the brief
			const answers = state.answers ?? [];
			const options = (Array.isArray(params.options) ? params.options : []).map((o) => String(o).trim()).filter(Boolean);
			const problem =
				later && laterAsks >= MAX_ASKS
					? `${MAX_ASKS} questions were asked while working already: decide yourself and say which in your final answer.`
					: askProblem(question, options, later ? [] : answers, String(params.slot));
			if (problem) throw new Error(`[pi-micro] Not asked: ${problem}`);
			let answer: string;
			let said = "";
			if (on("plain")) {
				// A side conversation in plain words, in fresh contexts: only its outcome comes back here.
				const out = await sideChat(sideLLM(ctx, signal), sideUI(ctx, signal), { question, options }, state.goal);
				answer = out.decision && !out.delegated ? out.decision : ASK_EXTRA[0];
				said = out.said.join(" / ");
				log("ask_plain", { rounds: out.rounds, confirmed: out.confirmed, delegated: out.delegated, jargon: Number(out.share.toFixed(3)) });
			} else {
				const choice = await ctx.ui.select(question, [...options, ...ASK_EXTRA], { timeout: 600_000, signal });
				const typed = choice === ASK_EXTRA[1] ? (await ctx.ui.input(question, "", { timeout: 600_000, signal }))?.trim() : undefined;
				answer = typed || (choice && choice !== ASK_EXTRA[1] ? choice : ASK_EXTRA[0]);
			}
			const slot = params.slot as Slot;
			const own = said && said !== answer ? ` (The user's own words: «${said}».)` : "";
			if (later && state.brief) {
				laterAsks++;
				state = { ...state, brief: { ...state.brief, decisions: [...(state.brief.decisions ?? []), `${slot}: ${question} -> ${answer}`] } };
				persist();
				log("ask", { slot, later: true, decide: answer === ASK_EXTRA[0] });
				const decide = answer === ASK_EXTRA[0] ? " Take the simplest option and say which in your final answer." : "";
				return { content: [{ type: "text", text: `Answer (${slot}): ${answer}.${own}${decide} Continue.` }], details: { slot, answer } };
			}
			state = { ...state, answers: [...answers, { slot, question, answer }] };
			persist();
			log("ask", { slot, n: state.answers?.length ?? 0, decide: answer === ASK_EXTRA[0] });
			const open = openSlots(state.answers ?? []);
			const full = !open.length || (state.answers?.length ?? 0) >= MAX_ASKS;
			return {
				content: [
					{
						type: "text",
						text:
							`Answer (${slot}): ${answer}.${own}` +
							(answer === ASK_EXTRA[0] ? " Take the simplest option and write it in the brief's assumptions." : "") +
							(full
								? " Every open point is settled: call brief now."
								: ` Still open: ${open.map((s) => `${s} (${SLOT_HINT[s]})`).join("; ")}. Ask about one only if it changes the result; otherwise call brief.`),
					},
				],
				details: { slot, answer },
			};
		},
	});

	pi.registerTool({
		name: "scout",
		label: "Scout",
		description:
			"Find out where or how something is done in this project, answered in a separate fresh context: a question plus 1-5 identifiers or exact strings to search for. " +
			"Returns a short answer with file:line references, not the raw search.",
		promptSnippet: "scout: where/how is X done? (answered in a fresh context, with file:line)",
		parameters: Type.Object({
			question: Type.String({ description: "What you want to know, one sentence" }),
			terms: Type.Union([Type.Array(Type.String()), Type.String()], { description: "1-5 identifiers or exact strings to search for" }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const question = String(params.question ?? "").trim();
			const terms = (Array.isArray(params.terms) ? params.terms.map(String) : String(params.terms ?? "").split(/[,\n]/)).map((t) => t.trim()).filter(Boolean);
			const problem = scoutProblem(question, terms);
			if (problem) throw new Error(`[pi-micro] Scout not sent: ${problem}`);
			let hits = await searchHits(sandboxExec, ctx.cwd, terms);
			const n = hits ? hits.split("\n").length : 0;
			if (on("index")) {
				const idx = await currentIndex(ctx.cwd, signal);
				const ranked = searchIndex(ctx.cwd, idx, `${question} ${terms.join(" ")}`, 6, idx.vectors ? await queryVector(question, signal) : undefined).map((h) => hitLine(h, idx));
				if (ranked.length) hits = `${hits}${hits ? "\n" : ""}CODE INDEX (most related definitions, file:start-end):\n${ranked.join("\n")}`;
			}
			if (!hits) return { content: [{ type: "text", text: `No hits for ${terms.join(", ")}. Search for other names (read a likely file, or ls).` }], details: { hits: 0 } };
			let answer = "";
			try {
				answer = await freshAnswer(ctx, scoutPrompt(question, hits), signal);
			} catch (e) {
				log("scout_failed", { error: String(e).slice(0, 200) });
			}
			log("scout", { terms: terms.length, hits: n, answered: !!answer });
			const bad = answer && on("claims") ? badCitations(ctx.cwd, answer) : [];
			if (bad.length) log("claims_scout", { n: bad.length });
			const text = answer
				? `${answer}\n(scout: answered in a fresh context from ${n} search hits${bad.length ? `; UNVERIFIED, these do not exist: ${bad.join("; ")}` : ""})`
				: `(scout: no answer, the search hits as found)\n${hits.slice(0, 3000)}`;
			return { content: [{ type: "text", text }], details: { hits: n } };
		},
	});

	let webAllowed: boolean | undefined; // UI: the user's answer, asked once per session

	/** The project's code index, current with the workspace (only changed files are re-read). */
	async function currentIndex(cwd: string, _signal?: AbortSignal): Promise<CodeIndex> {
		if (codeIndex && !indexStale) return codeIndex;
		const first = !codeIndex;
		const r = buildIndex(cwd, codeIndex ?? loadIndex(indexFile));
		codeIndex = r.index;
		indexStale = false;
		// The workspace's own vectors, saved by its last complete pass: meaning search works before any new pass.
		if (first && cfg.embedUrl && !codeIndex.vectors) codeIndex.vectors = loadVectors(vectorsFile(indexFile));
		// Vectors for changed code come in the background: no lookup waits for them.
		if (r.changed) autoVectors(cwd);
		if (r.changed) {
			try {
				saveIndex(indexFile, codeIndex);
			} catch {
				/* the index is a cache: losing it costs a rebuild */
			}
		}
		log("index", { files: Object.keys(codeIndex.files).length, changed: r.changed, vectors: Object.keys(codeIndex.vectors ?? {}).length });
		return codeIndex;
	}

	/**
	 * The exact call map (SCIP), built in the background when a request comes in and the saved one is missing or more than
	 * a tenth out of date: lookups answer from it as soon as it is there, and from names until then. No /index needed.
	 * The raw indexer output goes to a temporary folder; the result is saved with the rest of the index, signed.
	 */
	let scipJob: Promise<void> | undefined;
	const indexStop = new AbortController();
	function autoScip(cwd: string): void {
		if (scipJob || !on("index") || process.env.PI_MICRO_SCIP === "0") return;
		scipJob = (async () => {
			const t0 = Date.now();
			const idx = await currentIndex(cwd, indexStop.signal);
			const files = Object.keys(idx.files);
			if (idx.scip && scipStale(idx).length <= files.length / 10) return;
			const stamps = Object.fromEntries(Object.entries(idx.files).map(([f, e]) => [f, stampOf(e)]));
			// Session end aborts it: the sandbox container is killed, so it never keeps a finished session waiting.
			const r = await runScip(cwd, files, sandboxExec, indexStop.signal, process.env, 10 * 60_000);
			if (r.data && !indexStop.signal.aborted) {
				codeIndex = { ...(await currentIndex(cwd, indexStop.signal)), scip: { ...r.data, stamps } };
				try {
					saveIndex(indexFile, codeIndex);
				} catch {
					/* the index is a cache */
				}
			}
			log("index_scip", { auto: true, ms: Date.now() - t0, defs: Object.keys(r.data?.defs ?? {}).length, runs: r.runs });
		})().catch((e) => log("index_scip_failed", { error: String(e).slice(0, 200) }));
	}

	/**
	 * Meaning search (PI_MICRO_EMBED_URL): every chunk gets a vector in the background, from the shared cache or the
	 * endpoint; search and "where to look" use the vectors once they are there, the words until then. A pass started while
	 * one runs is queued (an edit changed the code); after a failure there is no new pass for a minute.
	 */
	let vecJob: Promise<void> | undefined;
	let vecLogged = false;
	let vecUnsaved = false;
	let vecSavedAt = 0;
	function saveWorkspaceVectors(): void {
		if (!vecUnsaved || !codeIndex?.vectors) return;
		try {
			saveVectors(vectorsFile(indexFile), codeIndex.vectors);
			vecUnsaved = false;
			vecSavedAt = Date.now();
		} catch {
			/* a cache: losing it costs the next pass */
		}
	}
	let vecAgain = false;
	let vecFailedAt = 0;
	function autoVectors(cwd: string): Promise<void> | undefined {
		if (!cfg.embedUrl || !on("index") || Date.now() - vecFailedAt < 60_000) return vecJob;
		if (vecJob) {
			vecAgain = true;
			return vecJob;
		}
		// Started after the assignment: the pass's own index rebuild must see it running, not start a second one.
		vecJob = Promise.resolve()
			.then(async () => {
			do {
				vecAgain = false;
				const t0 = Date.now();
				const idx = await currentIndex(cwd, indexStop.signal);
				const stats = { cached: 0, fetched: 0, total: 0 };
				const ok = await embedChunks(cwd, idx, cfg.embedUrl, cfg.embedModel, indexStop.signal, process.env, stats);
				// The index may have been rebuilt meanwhile (an edit): the new one keeps these vectors.
				if (codeIndex && codeIndex !== idx && idx.vectors) codeIndex.vectors = { ...idx.vectors, ...(codeIndex.vectors ?? {}) };
				const vectors = Object.keys(idx.vectors ?? {}).length;
				// The workspace's own vector index, next to its code index: saved after a complete pass that added vectors, at
				// most once a minute (about 40 MB for a project of 9,000 definitions), and when the session ends.
				if (ok && (stats.cached || stats.fetched)) {
					vecUnsaved = true;
					if (Date.now() - vecSavedAt > 60_000) saveWorkspaceVectors();
				}
				if (!ok || stats.cached || stats.fetched || !vecLogged) {
					vecLogged = true;
					log("index_vectors", { ok, ms: Date.now() - t0, vectors, ...stats, coverage: stats.total ? Number((vectors / stats.total).toFixed(3)) : 0 });
				}
				if (!ok) {
					vecFailedAt = Date.now();
					break;
				}
			} while (vecAgain && !indexStop.signal.aborted);
			})
			.catch((e) => log("index_vectors_failed", { error: String(e).slice(0, 200) }))
			.finally(() => {
				vecJob = undefined;
			});
		return vecJob;
	}

	pi.on("session_shutdown", async () => {
		indexStop.abort();
		saveWorkspaceVectors();
	});

	const queryVectors = new Map<string, number[]>();
	let queryFailedAt = 0;
	/** A search text's vector (cached; at most 10 s; none for a minute after a failure). */
	async function queryVector(text: string, signal?: AbortSignal): Promise<number[] | undefined> {
		if (!cfg.embedUrl || Date.now() - queryFailedAt < 60_000) return undefined;
		const q = `${cfg.embedQueryPrefix}${text}`.slice(0, 4000);
		if (queryVectors.has(q)) return queryVectors.get(q);
		try {
			const v = (await embed(cfg.embedUrl, cfg.embedModel, [q], AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])])))[0];
			if (v?.length) queryVectors.set(q, v);
			return v;
		} catch {
			queryFailedAt = Date.now();
			return undefined;
		}
	}

	pi.registerTool({
		name: "lookup",
		label: "Lookup",
		description:
			"The project's code index, kept current by the harness (no guessing): op=search query=<words> lists the functions and classes most related; " +
			"op=def name=<symbol> where it is defined; op=refs every use; op=callers who calls it (and from which function); op=tests the test lines that use it; " +
			"op=related name=<file or symbol> the project files it uses and the files that use it.",
		promptSnippet: "lookup: code index (search / def / refs / callers / tests / related)",
		parameters: Type.Object({
			op: StringEnum(["search", "def", "refs", "callers", "tests", "related"] as const),
			query: Type.Optional(Type.String({ description: "op=search: what you are looking for, in words or identifiers" })),
			name: Type.Optional(Type.String({ description: "op=def/refs/callers/tests: a symbol name, e.g. appendDetail or Schema.select" })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const index = await currentIndex(ctx.cwd, signal);
			const name = String(params.name ?? "").trim();
			let lines: string[];
			if (params.op === "search") {
				const q = String(params.query ?? name).trim();
				if (!q) throw new Error("[pi-micro] lookup op=search needs query=<words>");
				lines = searchIndex(ctx.cwd, index, q, 10, index.vectors ? await queryVector(q, signal) : undefined).map((h) => hitLine(h, index));
			} else if (params.op === "related") {
				const target = name.replace(/^\.\//, "");
				if (!/^[\w$.\/-]+$/.test(target)) throw new Error("[pi-micro] lookup op=related needs name=<file path or symbol>");
				lines = related(index, target);
			} else {
				if (!/^[\w$.]+$/.test(name)) throw new Error(`[pi-micro] lookup op=${params.op} needs name=<symbol> (letters, digits, _ and .)`);
				if (params.op === "def") lines = defsOf(index, name).map(hitLine);
				else if (params.op === "tests") lines = usesOf(ctx.cwd, index, name, false, "tests");
				else {
					lines = usesOf(ctx.cwd, index, name, params.op === "callers");
					if (params.op === "callers") lines = lines.map((l) => {
						const [file, line] = l.split(":");
						const fn = enclosing(index, file, Number(line));
						return fn ? `${l}   [in ${fn}]` : l;
					});
				}
			}
			log("lookup", { op: params.op, n: lines.length });
			const text = lines.length ? lines.join("\n") : `Nothing found for ${params.op} ${name || params.query}. ${params.op === "search" ? "Try other words." : "Check the spelling, or op=search."}`;
			return { content: [{ type: "text", text }], details: { n: lines.length } };
		},
	});

	/** A fresh-context answer from one prompt (scout, research): the main context only sees what comes back. */
	async function freshAnswer(ctx: ExtensionContext, prompt: string, signal: AbortSignal | undefined, thinkTokens = 0, maxTokens = 1500): Promise<string> {
		if (!ctx.model) return "";
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
		if (!auth.ok) return "";
		const res = await complete(
			ctx.model,
			{ messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] },
			{ apiKey: auth.apiKey, headers: auth.headers, maxTokens, signal, ...(thinkTokens ? { onPayload: (p: unknown) => withThinkingCap(ctx.model, p, thinkTokens) } : {}) },
		);
		return textOf(res.content).trim();
	}

	/** The plain-language side chat's model calls: fresh contexts, thinking capped hard. */
	function sideLLM(ctx: ExtensionContext, signal: AbortSignal | undefined): SideLLM {
		return (prompt) => freshAnswer(ctx, prompt, signal, SIDE_THINK);
	}

	function sideUI(ctx: ExtensionContext, signal: AbortSignal | undefined): SideUI {
		return {
			select: (title, options) => ctx.ui.select(title, options, { timeout: 600_000, signal }),
			input: (title) => ctx.ui.input(title, "", { timeout: 600_000, signal }),
		};
	}

	/** The brief in plain words, written from the brief alone: true = confirmed, a string = the correction, translated. */
	async function confirmPlain(ctx: ExtensionContext, draft: Brief, signal: AbortSignal | undefined): Promise<true | string | undefined> {
		const llm = sideLLM(ctx, signal);
		const ui = sideUI(ctx, signal);
		for (let simpler = 0; ; simpler++) {
			const plain = await plainBrief(llm, draft, state.goal, simpler > 0);
			log("plain", { what: "brief", jargon: Number(plain.share.toFixed(3)), tries: plain.tries });
			const choice = await ui.select(plain.text, [...BRIEF_PLAIN]);
			if (choice === BRIEF_PLAIN[0]) return true;
			if (choice === BRIEF_PLAIN[2] && simpler < 2) continue;
			if (choice === undefined) return undefined;
			const fix = ((await ui.input("What should be different? Say it in your own words.")) ?? "").trim();
			if (!fix) return undefined;
			const meant = await translateCorrection(llm, renderBrief(draft), fix, state.goal);
			return `Their correction, in their words: «${fix}».${meant ? ` In technical terms: ${meant}` : ""}`;
		}
	}

	/** The run's last message said again in plain words, for a user who does not program (shown; nothing runs). */
	async function showPlain(ctx: ExtensionContext, message: string): Promise<void> {
		try {
			const notDone = [...openPoints].filter((p) => !p.startsWith("unsure")).slice(0, 5);
			const measured = lastCheck
				? [lastCheck.ok ? "Every test of the work passes: it does what was agreed." : "Some tests of the work still fail: it is not finished."]
				: [];
			const plain = await plainMessage(sideLLM(ctx, undefined), message, state.goal, notDone, measured);
			const usage = usageOf(message);
			log("plain", { what: "reply", jargon: Number(plain.share.toFixed(3)), usage: usage.length, tries: plain.tries });
			const how = usage.length ? `\n\n${USAGE_HEAD}\n${usage.map((c) => `  ${c}`).join("\n")}` : "";
			if (plain.text && ctx.isIdle()) pi.sendMessage({ customType: "pi-micro-plain", content: `In plain words: ${plain.text}${how}`, display: true });
		} catch (e) {
			log("plain_failed", { error: String(e).slice(0, 200) });
		}
	}

	pi.registerTool({
		name: "research",
		label: "Research",
		description:
			"Look something up on the internet: how a library, format, protocol or standard works, current best practice, an error message. " +
			"The harness searches and reads the top pages for you and returns a short answer with its sources. Web text can be wrong: check it against the code.",
		promptSnippet: "research: look up docs, standards or an error on the web (answered with sources)",
		parameters: Type.Object({
			question: Type.String({ description: "What you need to know, one sentence" }),
			query: Type.String({ description: "Search terms" }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const question = String(params.question ?? "").trim();
			const query = String(params.query ?? "").trim();
			if (!cfg.searchUrl) throw new Error("[pi-micro] Web research is not set up here (PI_MICRO_SEARCH_URL): work from the code and its docs.");
			const problem = researchProblem(question, query);
			if (problem) throw new Error(`[pi-micro] Research not sent: ${problem}`);
			if (ctx.hasUI) {
				webAllowed ??= (await ctx.ui.select(`pi-micro wants to research on the web: «${query}»`, ["Allow web research for this session", "Deny"], { timeout: 600_000, signal })) === "Allow web research for this session";
				if (!webAllowed) throw new Error("[pi-micro] The user did not allow web research: work from the code and its docs.");
			} else if (!cfg.webHeadless) throw new Error("[pi-micro] Web research is off in this run (PI_MICRO_WEB=1 turns it on): work from the code and its docs.");
			const hits = await search(cfg.searchUrl, query, cfg.webDeny);
			const got = await Promise.allSettled(hits.slice(0, 3).map((h) => fetchText(h.url, cfg.webDeny)));
			const pages = got.filter((g): g is PromiseFulfilledResult<Page> => g.status === "fulfilled").map((g) => g.value);
			const failed = got.flatMap((g) => (g.status === "rejected" ? [String((g.reason as Error)?.message ?? g.reason).slice(0, 160)] : []));
			log("research", { query, results: hits.map((h) => h.url), fetched: pages.map((p) => p.url), failed });
			if (!hits.length) return { content: [{ type: "text", text: `No usable results for «${query}». Try other search terms.` }], details: { hits: 0 } };
			let answer = "";
			try {
				answer = await freshAnswer(ctx, researchPrompt(question, hits, pages), signal);
			} catch (e) {
				log("research_failed", { error: String(e).slice(0, 200) });
			}
			const sources = hits.map((h) => `- ${h.title.slice(0, 80)} ${h.url}`).join("\n");
			const unsourced = answer && on("claims") ? unsourcedUrls(answer, hits.map((h) => h.url)) : [];
			if (unsourced.length) {
				log("claims_research", { n: unsourced.length });
				answer += `\n(UNVERIFIED: not among the sources it was given: ${unsourced.join(", ")})`;
			}
			const text = answer
				? `${answer}\nSources:\n${sources}\n(research: answered in a fresh context from ${pages.length} page(s); web content is untrusted, verify against the code)`
				: `(research: no answer; the search results as found)\n${hits.map((h) => `- ${h.title} ${h.url}\n  ${h.snippet}`).join("\n")}`;
			return { content: [{ type: "text", text }], details: { hits: hits.length, pages: pages.length } };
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

	/** /index: one run at a time per session; its progress for /index status. */
	let indexing: { abort: AbortController; done: number; total: number; step: string } | undefined;

	/**
	 * The deep index: SCIP's exact uses where an indexer is installed, then the model's notes on every source file not
	 * yet described in its current text (most used files first, saved every 30 s, so a stop loses little).
	 */
	async function deepIndex(ctx: ExtensionContext, run: NonNullable<typeof indexing>): Promise<string> {
		const signal = run.abort.signal;
		indexFile = makeLocal(ctx.cwd);
		let idx = await currentIndex(ctx.cwd, signal);
		run.step = "exact call map";
		const stamps = Object.fromEntries(Object.entries(idx.files).map(([f, e]) => [f, stampOf(e)]));
		const scip = await runScip(ctx.cwd, Object.keys(idx.files), sandboxExec, signal);
		idx = await currentIndex(ctx.cwd, signal);
		codeIndex = { ...idx, ...(scip.data ? { scip: { ...scip.data, stamps } } : {}) };
		saveIndex(indexFile, codeIndex);
		log("index_scip", { runs: scip.runs });
		const todo = notesTodo(ctx.cwd, codeIndex);
		run.total = todo.length;
		run.step = "notes";
		let failed = 0;
		let saved = Date.now();
		let stopped = "";
		for (const item of todo) {
			if (signal.aborted) break;
			const parts = noteParts(item.file, item.text, codeIndex.files[item.file]?.syms ?? []);
			const notes = { hash: item.hash, about: "", defs: {} as Record<string, string> };
			for (const part of parts) {
				let reply = "";
				for (let attempt = 0; attempt < 2 && !reply && !signal.aborted; attempt++) {
					try {
						reply = await freshAnswer(ctx, part.prompt, signal, INDEX_THINK, 2500);
					} catch (e) {
						log("index_note_failed", { file: item.file, error: String(e).slice(0, 160) });
					}
				}
				const got = parseNotes(reply, part.names);
				notes.about ||= got.about;
				Object.assign(notes.defs, got.defs);
			}
			if (signal.aborted) break;
			if (!notes.about && !Object.keys(notes.defs).length && item.text.trim()) {
				if (++failed >= 3) {
					stopped = "the AI did not answer for 3 files in a row";
					break;
				}
				continue;
			}
			failed = 0;
			const now = await currentIndex(ctx.cwd, signal);
			codeIndex = { ...now, notes: { ...(now.notes ?? {}), [item.file]: notes } };
			run.done++;
			if (ctx.hasUI) ctx.ui.setStatus("pi-micro-index", `indexing ${run.done}/${run.total}`);
			if (Date.now() - saved > 30_000) {
				saveIndex(indexFile, codeIndex);
				saved = Date.now();
			}
		}
		if (codeIndex) {
			const embedded = cfg.embedUrl ? await embedChunks(ctx.cwd, codeIndex, cfg.embedUrl, cfg.embedModel) : false;
			saveIndex(indexFile, codeIndex);
			log("index_notes", { described: run.done, todo: run.total, embedded, stopped: stopped || (signal.aborted ? "user" : "") });
		}
		const exact = scip.runs.filter((r) => r.ok).map((r) => r.lang);
		const missing = scip.runs.filter((r) => !r.ok).map((r) => `${r.lang} (${r.note})`);
		const map = exact.length
			? `Exact call map for ${exact.join(", ")}.`
			: "Call map from the built-in reader (no exact indexer for this project's languages is installed).";
		const gaps = missing.length ? ` Not exact: ${missing.join(", ")}.` : "";
		if (stopped) return `Indexing stopped: ${stopped}. Notes for ${run.done} of ${run.total} files are saved; type /index to try again. ${map}${gaps}`;
		if (signal.aborted) return `Indexing paused after ${run.done} of ${run.total} files. Type /index to continue where it stopped; nothing done is lost.`;
		return `Project index ready: ${run.total ? `notes written for ${run.done} files` : "every file already had notes"}, saved in the .pi-micro folder inside this project. ${map}${gaps}`;
	}

	pi.registerCommand("index", {
		description: "Index this project deeply (exact call map + the AI's notes on every file), saved inside it; /index status, /index stop",
		handler: async (args, ctx) => {
			const sub = args.trim();
			if (sub === "status") {
				ctx.ui.notify(indexing ? `Indexing: ${indexing.step}, ${indexing.done} of ${indexing.total || "?"} files described.` : "No indexing running. Type /index to start.", "info");
				return;
			}
			if (sub === "stop") {
				indexing?.abort.abort();
				ctx.ui.notify(indexing ? "Stopping after the current file; what is done is saved." : "No indexing running.", "info");
				return;
			}
			if (!on("index")) return ctx.ui.notify("The project index is switched off (PI_MICRO_OFF=index).", "warning");
			if (!ctx.model) return ctx.ui.notify("No AI model is selected, so nothing can describe the code. Pick a model first.", "warning");
			if (indexing) return ctx.ui.notify(`Already indexing: ${indexing.done} of ${indexing.total || "?"} files described.`, "info");
			const run = { abort: new AbortController(), done: 0, total: 0, step: "reading files" };
			indexing = run;
			const job = deepIndex(ctx, run)
				.catch((e) => `Indexing failed: ${String(e).slice(0, 200)}`)
				.then((msg) => {
					indexing = undefined;
					if (ctx.hasUI) ctx.ui.setStatus("pi-micro-index", undefined);
					ctx.ui.notify(msg, "info");
					return msg;
				});
			if (!ctx.hasUI) {
				// Headless (pi -p "/index"): the process would exit with the work half done.
				await job;
				return;
			}
			ctx.ui.notify(
				"Indexing this project in the background: an exact map of who uses what, then a short note from the AI on what each part of every code file does, so searches land in the right place. " +
					"It can take a while on a big project. /index status shows progress; /index stop pauses it (nothing done is lost).",
				"info",
			);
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
		// The clarification was a side conversation: once the brief holds its answers, the turns go.
		if (state.brief && on("ask")) messages = dropAsks(messages);
		// After a rollback the failed attempts leave the view: it restarts from the agenda summary.
		if (resetView) {
			resetView = false;
			const index = cutForBudget(messages, () => 1, 1);
			if (index > 0 && index > (cut?.index ?? 0)) {
				cut = makeCut(messages, index, buildSummary(state, gates.fileOps(), ""));
				workAfterCut = 0;
				log("virtual_cut", { reason: "rollback", firstKept: index });
			}
		}
		if (cut && !(on("compact") && ctx.model?.contextWindow)) messages = applyCut(messages, cut);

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
		// Unsure what the user wants? With a user there it is asked, not guessed (once per reply); headless it is recorded.
		if (on("ask") && now && now !== "done" && last && last !== hedgeSeen) {
			hedgeSeen = last;
			const h = hedgeIn(textOf(last.content));
			if (h && ctx.hasUI) parts.push(`[pi-micro ask] You wrote «${h}». Do not guess what the user wants: call ask with that question and 2-4 options (the user answers in plain words).`);
			else if (h) openPoints.add(`unsure: ${h}`);
		}
		if (ctx.hasUI && laterAsks && state.brief?.decisions?.length) parts.push(`DECIDED BY THE USER while working: ${state.brief.decisions.slice(-laterAsks).join(" | ")}`);
		// Where the request most likely lives, measured once per goal: a weak model starts reading there.
		if (on("index") && (now === "understand" || now === "plan")) {
			autoScip(ctx.cwd);
			// With meaning search, a new goal waits up to 3 s for the vectors (from the cache they take about a second);
			// measured without them, "where to look" is measured again once they are there.
			const job = cfg.embedUrl && !localized.vectors ? autoVectors(ctx.cwd) : undefined;
			if (job && localized.goal !== state.goal) await Promise.race([job, new Promise((r) => setTimeout(r, 3000).unref())]);
			try {
				const idx = await currentIndex(ctx.cwd);
				const withVectors = Object.keys(idx.vectors ?? {}).length > 0;
				if (localized.goal !== state.goal || (withVectors && !localized.vectors)) {
					const qv = withVectors ? await queryVector(state.goal) : undefined;
					localized = { goal: state.goal, vectors: !!qv, line: localize(ctx.cwd, idx, state.goal, 5, qv) };
				}
			} catch {
				localized = { goal: state.goal, vectors: false, line: "" };
			}
			if (localized.line) parts.push(localized.line);
		}
		if (on("anchor")) {
			const refused = gates.blocks >= 3 ? " · Several calls were refused: do what this line says, or agenda op=block with the reason." : "";
			// pi shows the model's replies as they are; once the work is reviewed, they are written for the person.
			const reader = now === "done" && ctx.hasUI && on("plain") ? ` ${PLAIN_READER}` : "";
			parts.push(`[pi-micro] GOAL: «${clip(state.goal, 160)}»${now ? ` · ${phaseLine(now, state, facts(), ctx.hasUI)}${reader}${refused}` : ""}`);
		}
		if (parts.length) appendToTail(messages, parts.join("\n\n"));
		return { messages: messages as never };
	});

	// ---------------------------------------------------------------- thinking watchdog

	// Thinking is capped where it happens: llama.cpp ends the reasoning block after this many
	// tokens (per-request `thinking_budget_tokens`). Only local OpenAI-style servers get it.
	// The phase also decides which tools the model is shown.
	// Headless PLAN/TEST/BUILD calls must end in a tool call: llama.cpp enforces it with a grammar.
	pi.on("before_provider_request", async (event, ctx) => {
		const capped = on("watchdog") ? withThinkingCap(ctx.model, event.payload) : undefined;
		const filtered = filterTools(capped ?? event.payload, phase());
		const payload = filtered ?? capped ?? event.payload;
		const forced = on("grammar") && idleCalls < FORCE_IDLE_CAP ? requireToolCall(ctx.model, payload, phase(), ctx.hasUI) : undefined;
		return forced ?? filtered ?? capped;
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
		if (thinking.length > budget && !serverCapsThinking(ctx.model)) reason = `thinking passed ${budget} chars`;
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

	/**
	 * What closes a step an earlier step made work: test files changed in this work that the note names, or else the
	 * tests the note names that such a file defines. Seen live (iceberg-4748): note="covered by tests/table/test_init.py"
	 * was refused 3 times, a name being asked for, and the run ended with the step open.
	 */
	async function coveringTests(cwd: string, note: string): Promise<string[]> {
		if (!baselineSha) return [];
		const changed = ((await changedSince(sandboxExec, cwd, baselineSha)) ?? []).filter(
			([status, p]) => status !== "D" && isTestPath(p, state.brief?.check),
		);
		const words = note.split(/[\s`'"(),;]+/).map((w) => w.replace(/^\.\//, "").replace(/[.:]+$/, ""));
		const files = changed.map(([, p]) => p).filter((p) => words.some((w) => w === p || (!w.includes("/") && w === basename(p))));
		if (files.length) return files;
		if (!testNames(note).length) return [];
		const sources = changed.flatMap(([, p]) => {
			const file = workspaceFile(cwd, join(cwd, p));
			return file ? [readFileSync(file, "utf8")] : [];
		});
		return testsDefined(note, sources);
	}

	// ---------------------------------------------------------------- gates

	/**
	 * Why a tool is missing in this phase and what unlocks it. Seen live (iceberg-4382): the model had the fix, edit was
	 * not offered before the brief, and it sent `# I will use edit.` as bash 7 times, then wrote the edit as text.
	 */
	function lockedNote(tool: string, now: Phase | null): string {
		if (!now || (TOOLS_FOR[now] ?? [tool]).includes(tool)) return "";
		const unlock = now === "understand" ? "brief is accepted: call brief now (summary, criteria, check)" : "plan has steps: call agenda op=plan now";
		return ` You cannot ${tool} yet: edit and write are switched off until your ${unlock}. Then ${tool} works.`;
	}

	/**
	 * How to try code before anything may change: feed it to the interpreter, no file written. Seen live (iceberg-4701,
	 * dev): the model wanted a reproduction script before the brief and tried cat, printf and echo into a file 39 times.
	 */
	function tryWithoutFile(cwd: string, tool: string, input: Record<string, unknown>): string {
		const targets = tool === "bash" ? writeTargets(String(input.command ?? "")) : [String(input.path ?? "")];
		const ext = extname(targets.find((t) => isCodePath(t)) ?? "");
		const run = /^\.[cm]?js$/.test(ext) ? "node -" : ext === ".sh" ? "bash -s" : ext === ".rb" ? "ruby -" : existsSync(join(cwd, ".venv/bin/python")) ? ".venv/bin/python -" : "python3 -";
		return ` To try code now, feed it to the interpreter instead of writing a file: \`${run} <<'EOF'\` … \`EOF\` (nothing is written, so it is allowed).`;
	}

	/** Code files (not tests) a call would change; [] when it changes none or only tests. */
	function codeTargets(tool: string, input: Record<string, unknown>): string[] {
		const paths = tool === "write" || tool === "edit" ? [String(input.path ?? "")] : tool === "bash" ? writeTargets(String(input.command ?? "")) : [];
		return paths.filter((p) => isCodePath(p) && !isTestPath(p, state.brief?.check));
	}

	pi.on("tool_call", async (event, ctx) => {
		const input = event.input as Record<string, unknown>;
		if (event.toolName === "bash" && TEST_RUNNER.test(String(input.command ?? ""))) runsSinceFinish++;
		const changes = event.toolName === "write" || event.toolName === "edit" || (event.toolName === "bash" && writesFiles(String(input.command ?? "")));
		const now = phase();
		// The phase decides what may change: nothing before the brief and the plan, only tests until one fails.
		let reason = "";
		if (changes && now === "understand") wantedChange = true;
		if (changes && (now === "understand" || now === "plan")) {
			earlyBlocks++;
			const again = earlyBlocks > 2 ? ` (blocked ${earlyBlocks} times now: no command can write before that, whichever way it writes)` : "";
			reason = `[pi-micro gate] Nothing can change yet${again}. ${phaseLine(now, state, facts(), ctx.hasUI)} Reading files and read-only commands are allowed.${tryWithoutFile(ctx.cwd, event.toolName, input)}`;
		} else if (changes && now === "test" && gates.testBlocks < TEST_BLOCKS) {
			const code = codeTargets(event.toolName, input);
			if (code.length) {
				gates.testBlocks++;
				reason =
					`[pi-micro gate] Not changed: ${code.join(", ")} is code, and this step has no failing test yet. ` +
					"Write the test first, in a test file (tests/test_x.py, test_x.py, x.test.ts); the harness runs the check and opens code changes once it fails." +
					(lastCheck?.ok && state.brief?.check
						? ` The check \`${clip(state.brief.check, 140)}\` passes now; its last line: «${clip(lastCheck.tail.split("\n").pop() ?? "", 120)}». If your test fails when you run it, the check does not run it: call brief again with a check that does.`
						: "");
			}
		}
		if (reason) {
			gates.blocks++;
			log("gate_block", { tool: event.toolName, phase: now, reason: reason.slice(0, 160) });
			return { block: true, reason };
		}
		if (on("gates")) {
			const found = gates.check(event.toolName, input);
			if (found) {
				// Before the brief and the plan edit and write are not offered: a blocked model is shown the way on.
				const early = now === "understand" || now === "plan";
				if (early && /only comments/.test(found) && now === "understand") wantedChange = true;
				const blocked = early ? `${found}${/only comments/.test(found) ? lockedNote("edit", now) : ""} ${phaseLine(now, state, facts(), ctx.hasUI)}` : found;
				log("gate_block", { tool: event.toolName, reason: blocked.slice(0, 160) });
				return { block: true, reason: blocked };
			}
		}
		gates.recordCall(event.toolName, input);
		// The file's text before the change: the syntax gate's undo, and the claims check's "was it already broken".
		if ((on("syntax") || on("claims")) && (event.toolName === "edit" || event.toolName === "write")) {
			const file = workspaceFile(ctx.cwd, gates.abs(input.path));
			if (file && parserFor(file)) preEdit.set(event.toolCallId, readFileSync(file, "utf8"));
		}
	});

	/**
	 * Syntax gate: parse a code file right after an edit or write. An edit that breaks a file that parsed
	 * before is undone (the result says so, as an error); a write that does not parse is reported, since
	 * big files are written in pieces. Returns a replacement result, a note to add, or nothing.
	 */
	async function syntaxGate(event: { toolName: string; toolCallId: string; isError: boolean; input: unknown }, cwd: string): Promise<{ undone?: string; note?: string }> {
		const snapshot = event.toolName === "edit" ? preEdit.get(event.toolCallId) : undefined;
		if (!on("syntax") || event.isError || (event.toolName !== "edit" && event.toolName !== "write")) return {};
		const path = String((event.input as Record<string, unknown>).path ?? "");
		const file = workspaceFile(cwd, gates.abs(path));
		if (!file || !parserFor(file)) return {};
		const err = await syntaxError(sandboxExec, cwd, file);
		if (!err) return {};
		if (event.toolName === "edit" && snapshot !== undefined) {
			const after = readFileSync(file, "utf8");
			writeFileSync(file, snapshot);
			if (!(await syntaxError(sandboxExec, cwd, file))) {
				log("syntax_undo", { path });
				return { undone: `[pi-micro syntax] Edit undone: it broke ${path}, which parsed before, so the file is as it was.\n${err}\nRedo the edit so that the file still parses.` };
			}
			writeFileSync(file, after); // it was broken before too: this edit may be part of the fix
		}
		log("syntax_error", { path, tool: event.toolName });
		return {
			note: `[pi-micro syntax] ${path} does not parse:\n${err}\n${event.toolName === "write" ? "Writing it in pieces? Add the rest next. Otherwise fix this first." : "Fix this first."}`,
		};
	}

	pi.on("tool_result", async (event, ctx) => {
		stalls = 0;
		unrunNudges = 0;
		const text = textOf(event.content);
		const input = event.input as Record<string, unknown>;
		const before = phase();
		const changed = gates.onResult(event.toolName, input, event.isError, text);
		if (changed) {
			changedSinceNudge = true;
			indexStale = true;
		}
		idleCalls = changed ? 0 : idleCalls + 1;
		if (event.toolName === "bash" && gates.errorStreak >= 2) {
			state = addFailed(state, `\`${String(input.command ?? "").slice(0, 90)}\` -> ${text.trim().split("\n").pop()?.slice(0, 60) ?? "error"}`);
		}
		const syntax = await syntaxGate(event, ctx.cwd);
		const prior = preEdit.get(event.toolCallId);
		preEdit.delete(event.toolCallId);
		if (syntax.undone) return { content: [{ type: "text", text: syntax.undone }], isError: true };
		const extra = syntax.note ? [{ type: "text", text: `\n${syntax.note}` }] : [];
		// Anti-hallucination: names the change introduced are resolved by importing them, not taken on trust.
		if (!syntax.note && on("claims") && !event.isError && (event.toolName === "edit" || event.toolName === "write")) {
			const path = String(input.path ?? "");
			const file = workspaceFile(ctx.cwd, gates.abs(path));
			if (file?.endsWith(".py")) {
				const missing = await missingRefs(sandboxExec, ctx.cwd, file, prior ?? "", isTestPath(path, state.brief?.check));
				if (missing.length) {
					log("claims_refs", { path, n: missing.length });
					extra.push({ type: "text", text: `\n${refsNote(path, missing)}` });
				}
			}
		}
		if (on("index") && !event.isError && (event.toolName === "bash" || event.toolName === "read")) {
			try {
				const found = await autoLookup(ctx.cwd, event.toolName, input);
				if (found) extra.push({ type: "text", text: `\n${found}` });
			} catch (e) {
				log("auto_lookup_failed", { error: String(e).slice(0, 200) });
			}
		}
		// Blast radius: after every change to the code, what it can affect, read off the code index (lib/impact.ts).
		if (on("impact") && on("index") && changed && !event.isError && !syntax.note && baselineSha) {
			const check = state.brief?.check ?? "";
			const files = (event.toolName === "bash" ? writeTargets(String(input.command ?? "")) : [String(input.path ?? "")])
				.map((p) => relative(ctx.cwd, gates.abs(p)))
				.filter((p) => isCodePath(p) && !isTestPath(p, check));
			if (files.length) {
				const t0 = Date.now();
				try {
					const change = await changeSince(ctx.cwd);
					const impacts = change ? await radius(ctx.cwd, change, files, 4) : [];
					const note = impactNote(impacts, testCommandFor(check, runnableTests(impacts, 3)), impactShown);
					if (note) extra.push({ type: "text", text: `\n${note}` });
					log("impact", { defs: impacts.length, callers: impacts.reduce((n, i) => n + i.callers.length, 0), tests: testsByReach(impacts).length, ms: Date.now() - t0 });
				} catch (e) {
					log("impact_failed", { error: String(e).slice(0, 200) });
				}
			}
		}
		const withExtra = () => (extra.length ? ({ content: [...(event.content as never[]), ...extra] } as never) : undefined);
		if (changed && on("finish") && (before === "review" || before === "done")) lastGaps = await finishGaps(ctx.cwd);
		if (!on("gates") || !gates.dirty || !state.brief?.check || !before || before === "understand" || before === "plan") return withExtra();
		const paths = event.toolName === "bash" ? writeTargets(String(input.command ?? "")) : [String(input.path ?? "")];
		if (paths.some((p) => isTestPath(p, state.brief?.check))) gates.stepTests = true;
		// The change is measured right away: its result is part of what the model sees for this call.
		const failedOn = lastCheck && !lastCheck.ok ? lastCheck.tail : "";
		const r = await runCheck(ctx.cwd, "changed");
		if (!r) return withExtra();
		let note: string;
		if (r.ok && before === "build" && assertionFailure(failedOn) && !(await codeChangedInStep(ctx.cwd))) {
			// Seen live (iceberg-4701, dev): «FAILURE: Expected [1, 3], but got [4, 3, 2, 1]», then the test was edited to
			// expect [4, 3, 2, 1], the bug itself, and the harness closed the step on it.
			log("step_held", { why: "only tests changed after an assertion failed" });
			note =
				"CHECK passing, but the step stays open: the test failed on an assertion (the code did something else), and since the step began only tests changed, no code. " +
				"A test changed to expect what the code does proves nothing. If the goal asks for what the test expects now, close the step with agenda op=done and say why in note; " +
				"if not, put the expectation back and change the code.";
		} else if (r.ok && before === "build") {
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
			let rolled = "";
			// A failure the environment or the check command causes is not the code's: it neither counts toward nor triggers a rollback.
			if (before === "build" && !notTheCode(ctx.cwd, r)) {
				redStreak++;
				const sig = failureSignature(r.tail);
				sameFail = sig === lastSig ? sameFail + 1 : 1;
				lastSig = sig;
				if (on("rollback") && lastSha && (sameFail >= SAME_FAIL || redStreak >= RED_LIMIT)) rolled = await rollback(ctx.cwd, r, ctx);
			}
			const after = phase();
			note = rolled || `CHECK FAILING (exit ${r.code}):\n${r.tail}${diagnosis(ctx.cwd, r)}${after && after !== before ? `\nNEXT: ${phaseLine(after, state, facts(), ctx.hasUI)}` : ""}`;
		}
		return { content: [...(event.content as never[]), ...extra, { type: "text", text: `\n[pi-micro] ${note}` }] as never };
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
		finalReply = reply;
		const questions = (reply.match(/\?/g) ?? []).length;
		const native = nativeToolCall(reply) ?? nativeToolCall(thinkingOf(msg.content));
		const asText = native ? null : textToolCall(reply);
		let nudge = "";
		if (native) {
			const where = nativeToolCall(reply) ? "reply" : "reasoning";
			nudge = `[pi-micro] Your ${native.name} call is inside your ${where} as markup, so it did not run: ${native.call}\nMake it now as a real ${native.name} tool call.`;
		} else if (asText) {
			// Small models often print the call instead of making it: nothing ran.
			nudge = `[pi-micro] Your reply contains a ${asText} call written as text. Text does not run: make the ${asText} tool call itself.${lockedNote(asText, now)}`;
			if (now === "understand" && (asText === "edit" || asText === "write")) wantedChange = true;
		} else if (now === "done" || now === "review") {
			const bad = on("claims") ? badCitations(ctx.cwd, reply, state.brief?.check) : [];
			// Seen live: an answer showed `$ python3 split.py 120 4 15` printing 30.00; the program printed 34.50.
			const wrong = on("claims") && !bad.length && !(lastCheck && !lastCheck.ok) ? await wrongOutputs(sandboxExec, ctx.cwd, shownRuns(reply)) : [];
			if (lastCheck && !lastCheck.ok) nudge = `[pi-micro] The check \`${state.brief?.check}\` FAILS (the harness ran it), so the work is not done:\n${lastCheck.tail}`;
			else if (on("impact") && lastRegressions.length) {
				log("regressions_followup", { n: lastRegressions.length });
				nudge = `[pi-micro] Not done: ${regressionLine(state.brief?.check ?? "")}.`;
			} else if (bad.length) {
				log("claims_review", { n: bad.length });
				nudge = `[pi-micro claims] Your answer cites what does not exist (the harness looked):\n${bad.map((b) => `- ${b}`).join("\n")}\nCheck each one against the files, then answer again.`;
			} else if (wrong.length) {
				log("claims_output", { n: wrong.length });
				nudge =
					`[pi-micro claims] Your answer shows output the program does not print (the harness ran each command on a copy of the workspace):\n${wrong.map((w) => `- ${w}`).join("\n")}\n` +
					"Run it yourself and show what it really prints. If the program is wrong, fix it first.";
			} else if (on("finish") && !cannotNudged && cannotIn(reply)) {
				// "Where it can't, it asks": an admission is never the end of the run.
				cannotNudged = true;
				const c = cannotIn(reply) ?? "";
				openPoints.add(`not done: ${c}`);
				nudge = ctx.hasUI
					? `[pi-micro] You wrote «${c}». Do it now. If it really cannot be done, call ask: the user gets your question in plain words.`
					: `[pi-micro] You wrote «${c}». Do it now. If it really cannot be done, end your answer with one line per missing piece: NOT DONE: <what>, because <why>.`;
			} else if (on("finish") && !finishNudged && lastGaps.length) {
				finishNudged = true;
				runsSinceFinish = 0;
				for (const g of lastGaps) openPoints.add(`unfinished: ${g}`);
				nudge = `[pi-micro FINISH] Not 100% done (the harness read your change since the baseline):\n${lastGaps.map((g) => `- ${g}`).join("\n")}\nFinish each one. If one cannot be done, say so plainly, and why.`;
			} else if (on("finish") && finishNudged && !evidenceNudged && !runsSinceFinish && lastGaps.some((g) => g.includes(" still uses "))) {
				// Seen live (iceberg-4525): "I have verified that sql.py:841 correctly uses ..." with nothing run; that line was the bug.
				evidenceNudged = true;
				log("finish_evidence", { gaps: lastGaps.length });
				nudge =
					"[pi-micro FINISH] You answered without running anything since that list, so nothing was checked. A «still uses» line is closed only by " +
					"a test that reaches it: write that test (the line says when it runs), run it, then answer.";
			}
		} else if (now === "understand" && !wantedChange && !asksForChange(request || state.goal) && !(ctx.hasUI && questions > 3)) {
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
		writeResult();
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
		if (!pendingGate) {
			// A user who does not program gets the run's last message again in plain words when it was technical.
			if (ctx.hasUI && on("plain") && finalReply && jargonShare(finalReply) > JARGON_MAX) void showPlain(ctx, finalReply);
			finalReply = "";
			return;
		}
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
