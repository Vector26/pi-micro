/** Shared test harness: a real pi AgentSession driven by pi's faux model. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import {
	AuthStorage,
	createAgentSession,
	createCodingTools,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRegistry,
	SessionManager,
	SettingsManager,
} from "@mariozechner/pi-coding-agent";
import piMicro, { useCheckRunner } from "../extensions/pi-micro.ts";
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

export async function harness(
	t: { after: (fn: () => void) => void },
	opts: { contextWindow?: number; env?: Record<string, string>; ui?: boolean | object; factories?: ExtensionFactory[]; check?: CheckRunner } = {},
) {
	const logDir = mkdtempSync(join(tmpdir(), "pim-log-"));
	const saved = { ...process.env };
	Object.assign(process.env, { PI_MICRO_COMPACT_NOTES: "0", PI_MICRO_SEED: "test", PI_MICRO_LOG_DIR: logDir, ...opts.env });
	const provider = `faux-${++seq}`;
	const faux = registerFauxProvider({
		provider,
		models: [{ id: "small", reasoning: true, contextWindow: opts.contextWindow ?? 32000, maxTokens: 2048 }],
		tokenSize: { min: 20, max: 40 },
	});
	const cwd = mkdtempSync(join(tmpdir(), "pim-cwd-"));
	const agentDir = mkdtempSync(join(tmpdir(), "pim-agent-"));
	const authStorage = AuthStorage.inMemory({ [provider]: { type: "api_key", key: "x" } } as never);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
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
	const restoreCheck = useCheckRunner(async (command, dir) => {
		checks.push(command);
		return opts.check ? opts.check(command, dir) : summarize(0, "ok", 1);
	});
	const errors: string[] = [];
	const ui = opts.ui === true ? fakeUI() : opts.ui;
	await session.bindExtensions({
		onError: (e) => errors.push(`${e.event}: ${e.error}`),
		...(ui ? { uiContext: ui as never } : {}),
	});
	t.after(() => {
		assert.deepEqual(errors, [], "extension handlers threw");
		session.dispose();
		restoreCheck();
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
	return { session, faux, cwd, events, checks };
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
