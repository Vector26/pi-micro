/** Shared test harness: a real pi AgentSession driven by pi's faux model. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import {
	AuthStorage,
	createAgentSession,
	createEventBus,
	createCodingTools,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRegistry,
	SessionManager,
	SettingsManager,
} from "@mariozechner/pi-coding-agent";
import { drive } from "../bin/headless.mjs";
import piMicro, { useCheckRunner, useSandboxExec } from "../extensions/pi-micro.ts";
import type { Exec } from "../extensions/lib/checkpoint.ts";
import { type CheckRunner, summarize } from "../extensions/lib/check.ts";

const SKILLS = join(import.meta.dirname, "..", "skills");
let seq = 0;

export type Step = Parameters<ReturnType<typeof registerFauxProvider>["setResponses"]>[0][number];

export function seen(ctx: Context, index = -1): string {
	const m = ctx.messages.at(index);
	if (!m) return "";
	if (typeof m.content === "string") return m.content;
	return m.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

export function allSeen(ctx: Context): string {
	return ctx.messages.map((_, i) => seen(ctx, i)).join("\n---\n");
}

/** A UI that shows nothing and answers dialogs from `answers` (else undefined); makes ctx.hasUI true. */
export function fakeUI(answers: Record<string, (...a: unknown[]) => unknown> = {}) {
	return new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : (answers[key as string] ?? (() => undefined))) });
}

/** Runs the harness's sandbox commands on the host instead (tests only; temp folders). */
export function hostExec(log: string[][] = []): Exec {
	return async (argv, cwd) => {
		log.push(argv);
		const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" };
		const r = spawnSync(argv[0], argv.slice(1), { cwd, env, encoding: "buffer", timeout: 60_000 });
		return { code: r.status, stdout: r.stdout ?? Buffer.alloc(0), stderr: (r.stderr ?? Buffer.alloc(0)).toString().trim() };
	};
}

export async function harness(
	t: { after: (fn: () => void) => void },
	opts: { contextWindow?: number; env?: Record<string, string>; ui?: boolean | object; runner?: boolean; streamed?: boolean; factories?: ExtensionFactory[]; check?: CheckRunner; exec?: Exec } = {},
) {
	const logDir = mkdtempSync(join(tmpdir(), "pim-log-"));
	const saved = { ...process.env };
	Object.assign(process.env, {
		PI_MICRO_COMPACT_NOTES: "0",
		PI_MICRO_MUTANTS: "0",
		PI_MICRO_SCIP: "0",
		PI_MICRO_EMBED_CACHE: mkdtempSync(join(tmpdir(), "pim-emb-")),
		PI_MICRO_OFF: "plain",
		PI_MICRO_SEED: "test",
		PI_MICRO_LOG_DIR: logDir,
		PI_MICRO_KNOWLEDGE_DIR: mkdtempSync(join(tmpdir(), "pim-know-")),
		...opts.env,
	});
	const provider = `faux-${++seq}`;
	const faux = registerFauxProvider({
		provider,
		models: [{ id: "small", reasoning: true, contextWindow: opts.contextWindow ?? 32000, maxTokens: 2048 }],
		tokenSize: { min: 20, max: 40 },
		// streamed: chunks arrive over time, so a stop lands mid-reply as with a real server (default: all at once).
		...(opts.streamed ? { tokensPerSecond: 20_000 } : {}),
	});
	const cwd = mkdtempSync(join(tmpdir(), "pim-cwd-"));
	const agentDir = mkdtempSync(join(tmpdir(), "pim-agent-"));
	const authStorage = AuthStorage.inMemory({ [provider]: { type: "api_key", key: "x" } } as never);
	const bus = createEventBus();
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		eventBus: bus,
		noExtensions: true,
		noSkills: true,
		extensionFactories: opts.factories ?? [piMicro],
		additionalSkillPaths: [SKILLS],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		thinkingLevel: "medium",
		tools: createCodingTools(cwd),
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 256, keepRecentTokens: 400 } }),
		authStorage,
		modelRegistry: ModelRegistry.inMemory(authStorage),
	});
	// The harness's check runs a stub here (passing unless a test says otherwise), never Docker.
	const checks: string[] = [];
	const restoreCheck = useCheckRunner(async (command, dir, timeoutMs) => {
		checks.push(command);
		return opts.check ? opts.check(command, dir, timeoutMs) : summarize(0, "ok", 1);
	});
	// The harness's own commands (git checkpoints, the YAGNI audit) run on the host in the temp folder, never Docker.
	const execs: string[][] = [];
	const restoreExec = useSandboxExec(opts.exec ?? hostExec(execs));
	const errors: string[] = [];
	const ui = opts.ui === true ? fakeUI() : opts.ui;
	// Headless sessions run through the same runner as `pi-micro -p` (runner: false = pi's bare print-mode loop).
	if (!ui && opts.runner !== false) {
		const prompt = session.prompt.bind(session);
		session.prompt = (async (text: string, o?: unknown) => (o === undefined ? void (await drive(session, bus, text, prompt)) : prompt(text, o as never))) as never;
	}
	await session.bindExtensions({
		onError: (e) => errors.push(`${e.event}: ${e.error}`),
		...(ui ? { uiContext: ui as never } : {}),
	});
	t.after(() => {
		assert.deepEqual(errors, [], "extension handlers threw");
		session.dispose();
		restoreCheck();
		restoreExec();
		faux.unregister();
		process.env = saved;
	});
	const events = () => {
		const file = join(logDir, `${session.sessionManager.getSessionId()}.jsonl`);
		try {
			return readFileSync(file, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
		} catch {
			return [];
		}
	};
	return { session, faux, cwd, events, checks, execs };
}

export async function until(cond: () => boolean, ms = 3000) {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out waiting for condition");
		await new Promise((r) => setTimeout(r, 10));
	}
}

export const call = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args));
export const say = (text: string) => fauxAssistantMessage(fauxText(text));
