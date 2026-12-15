/**
 * The project's check, run by the harness itself. Progress is decided by this result, not by
 * guessing from the model's commands: which command "looks like" a test, whether its output
 * "looks like" a failure, whether "work" happened. Each of those guesses misfired on a small
 * model's legitimate behaviour and cost turns.
 */
import { runInSandbox } from "./sandbox.ts";

export interface CheckResult {
	ok: boolean;
	code: number | null;
	/** The end of the output: what the model needs to see to act. */
	tail: string;
	ms: number;
	/** The whole output (its last 100 kB), for reading where it failed. */
	output?: string;
}

export type CheckRunner = (command: string, cwd: string, timeoutMs?: number) => Promise<CheckResult>;

const TAIL_LINES = 15;
const TAIL_CHARS = 1500;
export const MAX_CHECK_MS = 120_000;
const MIN_CHECK_MS = 30_000;

/**
 * How long the next check may run. A check that runs 5x longer than any finished one is hung, not slow
 * (seen live: a test blocked on a server that never answered cost 120 s per change, 11 minutes in one run).
 */
export function checkTimeout(slowestMs: number): number {
	return slowestMs > 0 ? Math.min(MAX_CHECK_MS, Math.max(MIN_CHECK_MS, slowestMs * 5)) : MAX_CHECK_MS;
}

export function summarize(code: number | null, output: string, ms: number, timeoutMs = MAX_CHECK_MS): CheckResult {
	const lines = output.split("\n").filter((l) => l.trim());
	let tail = lines.slice(-TAIL_LINES).join("\n");
	if (tail.length > TAIL_CHARS) tail = `…${tail.slice(-TAIL_CHARS)}`;
	if (code === null) {
		tail = `${tail}\n(stopped: no result after ${Math.round(timeoutMs / 1000)} s, so something waits forever: a server that never answers, a blocking read without a timeout, an endless loop. Give every socket and blocking wait in the tests a timeout; with pytest, \`-o faulthandler_timeout=10\` prints where each thread is stuck.)`.trim();
	}
	return { ok: code === 0, code, tail: tail || "(no output)", ms, output: output.slice(-100_000) };
}

/** Runs in the same sandbox as the model's own commands: no network, only the workspace writable. */
export const sandboxRunner: CheckRunner = async (command, cwd, timeoutMs = MAX_CHECK_MS) => {
	const t0 = Date.now();
	const r = await runInSandbox({ workspace: cwd, readOnly: [] }, ["bash", "-c", `${command} 2>&1`], { timeoutMs });
	return summarize(r.code, `${r.stdout.toString("utf8")}${r.stderr}`, Date.now() - t0, timeoutMs);
};

/** One line for the pin. */
export function checkLine(command: string, r: CheckResult | undefined): string {
	if (!r) return `CHECK \`${command}\`: not run yet`;
	if (r.ok) return `CHECK \`${command}\`: passing`;
	const last = r.tail.split("\n").pop() ?? "";
	return `CHECK \`${command}\`: FAILING (exit ${r.code}) — ${last.slice(0, 160)}`;
}
