/** The headless runner (bin/headless.mjs): its loop rules on a scripted session, and its command line. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { drive, FOLLOW_UP } from "../bin/headless.mjs";

type Msg = { role: string; content?: unknown; stopReason?: string };

/**
 * A scripted stand-in for pi's AgentSession. Each run appends one assistant message and emits agent_end to
 * agent listeners at once, but to session listeners only after `lag` ms, like pi's queued extension handlers.
 * `onEnd(n)` runs just before the session sees the end of run n: what an extension's agent_end would do.
 */
function fakeSession(opts: { lag?: number; onEnd?: (run: number, s: ReturnType<typeof fakeSession>) => void; retries?: number } = {}) {
	const agentListeners: ((e: { type: string }) => void)[] = [];
	const sessionListeners: ((e: { type: string }) => void)[] = [];
	const queue: Msg[] = [];
	let retries = opts.retries ?? 0;
	let retry: Promise<void> | undefined;
	const s = {
		runs: [] as string[],
		events: new EventEmitter(),
		state: { messages: [] as Msg[] },
		isRetrying: false,
		async run(kind: string) {
			s.runs.push(kind);
			s.state.messages.push({ role: "assistant", content: [{ type: "text", text: `reply ${s.runs.length}` }], stopReason: retries > 0 ? "error" : "stop" });
			for (const l of agentListeners) l({ type: "agent_end" });
			const n = s.runs.length;
			const failed = retries > 0;
			if (failed) {
				retries--;
				s.isRetrying = true;
				retry = new Promise((r) => setTimeout(async () => {
					s.isRetrying = false;
					retry = undefined;
					await s.run("retry");
					r();
				}, 5));
			}
			setTimeout(() => {
				opts.onEnd?.(n, s);
				for (const l of sessionListeners) l({ type: "agent_end" });
			}, opts.lag ?? 0);
		},
		agent: {
			subscribe: (l: (e: { type: string }) => void) => (agentListeners.push(l), () => {}),
			hasQueuedMessages: () => queue.length > 0,
			continue: async () => {
				const m = queue.shift();
				if (m) s.state.messages.push(m);
				await s.run(m ? "continue-queued" : "continue");
			},
			followUp: (m: Msg) => queue.push(m),
		},
		subscribe: (l: (e: { type: string }) => void) => (sessionListeners.push(l), () => {}),
		waitForRetry: async () => {
			await retry;
		},
		prompt: async (t: string) => {
			s.state.messages.push({ role: "user", content: t });
			await s.run("prompt");
		},
		sendCustomMessage: async (m: { content: string }) => {
			s.state.messages.push({ role: "custom", content: m.content });
			await s.run(`follow-up: ${m.content}`);
		},
	};
	return s;
}

/** The runner subscribes with pi's EventBus shape: on(channel, handler) returns an unsubscribe function. */
const busOf = (e: EventEmitter) => ({ on: (c: string, h: (d: unknown) => void) => (e.on(c, h), () => e.off(c, h)), emit: (c: string, d: unknown) => e.emit(c, d) });

test("runner: a follow-up handed over at the run's end is sent, even when the handlers finish late", async () => {
	const s = fakeSession({ lag: 30, onEnd: (n, s) => n === 1 && s.events.emit(FOLLOW_UP, "Not finished. BUILD") });
	const last = await drive(s as never, busOf(s.events) as never, "task");
	assert.deepEqual(s.runs, ["prompt", "follow-up: Not finished. BUILD"]);
	assert.equal((last as Msg).stopReason, "stop");
});

test("runner: a message queued as the run ended is delivered, and no stale follow-up is sent after it", async () => {
	const s = fakeSession({
		onEnd: (n, s) => {
			if (n !== 1) return;
			s.agent.followUp({ role: "custom", content: "late steer" });
			s.events.emit(FOLLOW_UP, "stale");
		},
	});
	await drive(s as never, busOf(s.events) as never, "task");
	assert.deepEqual(s.runs, ["prompt", "continue-queued"]);
});

test("runner: a message already in context after the run (appended, never run) is continued from", async () => {
	const s = fakeSession({ onEnd: (n, s) => n === 1 && s.state.messages.push({ role: "custom", content: "appended" }) });
	await drive(s as never, busOf(s.events) as never, "task");
	assert.deepEqual(s.runs, ["prompt", "continue"]);
});

test("runner: waits through pi's automatic retry before deciding", async () => {
	const s = fakeSession({ retries: 1, lag: 10, onEnd: (n, s) => n === 2 && s.events.emit(FOLLOW_UP, "after retry") });
	await drive(s as never, busOf(s.events) as never, "task");
	assert.deepEqual(s.runs, ["prompt", "retry", "follow-up: after retry"]);
});

test("runner: stops when nothing is handed over", async () => {
	const s = fakeSession();
	await drive(s as never, busOf(s.events) as never, "task");
	assert.deepEqual(s.runs, ["prompt"]);
});

test("runner command line: one task after -p, run through bin/pi-micro", () => {
	const bin = join(import.meta.dirname, "..", "bin", "headless.mjs");
	const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
	for (const args of [[], ["task"], ["-p"], ["-p", "a", "b"], ["-p", "--model", "x"]]) {
		const r = run(args, { PI_MICRO_PI_PKG: "/nonexistent" });
		assert.equal(r.status, 2, `args ${JSON.stringify(args)}`);
		assert.match(r.stderr, /usage: pi-micro -p "task"/);
	}
	const env = { ...process.env };
	delete env.PI_MICRO_PI_PKG;
	const r = spawnSync(process.execPath, [bin, "-p", "task"], { encoding: "utf8", env });
	assert.equal(r.status, 2);
	assert.match(r.stderr, /through bin\/pi-micro/);
});
