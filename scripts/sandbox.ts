/**
 * Run one command in the pi-micro sandbox with the current folder as the only writable path.
 * Use it to run code the model wrote (tests, scripts) without giving that code your machine.
 *   pi-micro-sandbox python3 -m pytest -q
 * Env: PI_MICRO_SANDBOX_TIMEOUT (seconds, default none). Exit code is the command's (124 = timeout).
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInSandbox, workspaceProblem } from "../extensions/lib/sandbox.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ws = realpathSync(process.cwd());
const problem = workspaceProblem(ws, homedir(), root);
if (problem) {
	process.stderr.write(`pi-micro-sandbox: refusing ${ws}: ${problem}\n`);
	process.exit(2);
}
const argv = process.argv.slice(2);
if (!argv.length) {
	process.stderr.write("usage: pi-micro-sandbox CMD [ARGS...]\n");
	process.exit(2);
}
const timeout = Number(process.env.PI_MICRO_SANDBOX_TIMEOUT || 0);
const r = await runInSandbox({ workspace: ws, readOnly: [] }, argv, {
	cwd: ws,
	timeoutMs: timeout > 0 ? timeout * 1000 : undefined,
	onData: (d) => process.stdout.write(d),
});
process.exit(r.code ?? 124);
