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
}

export type CheckRunner = (command: string, cwd: string) => Promise<CheckResult>;

const TAIL_LINES = 15;
const TAIL_CHARS = 1500;
const TIMEOUT_MS = 120_000;

export function summarize(code: number | null, output: string, ms: number): CheckResult {
	const lines = output.split("\n").filter((l) => l.trim());
	let tail = lines.slice(-TAIL_LINES).join("\n");
	if (tail.length > TAIL_CHARS) tail = `…${tail.slice(-TAIL_CHARS)}`;
	if (code === null) tail = `${tail}\n(stopped: still running after ${TIMEOUT_MS / 1000} s)`.trim();
	return { ok: code === 0, code, tail: tail || "(no output)", ms };
}

/** Runs in the same sandbox as the model's own commands: no network, only the workspace writable. */
export const sandboxRunner: CheckRunner = async (command, cwd) => {
	const t0 = Date.now();
	const r = await runInSandbox({ workspace: cwd, readOnly: [] }, ["bash", "-c", `${command} 2>&1`], { timeoutMs: TIMEOUT_MS });
	return summarize(r.code, `${r.stdout.toString("utf8")}${r.stderr}`, Date.now() - t0);
};

/** One line for the pin. */
export function checkLine(command: string, r: CheckResult | undefined): string {
	if (!r) return `CHECK \`${command}\`: not run yet`;
	if (r.ok) return `CHECK \`${command}\`: passing`;
	const last = r.tail.split("\n").pop() ?? "";
	return `CHECK \`${command}\`: FAILING (exit ${r.code}) — ${last.slice(0, 160)}`;
}
