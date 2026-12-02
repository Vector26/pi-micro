/**
 * Git checkpoints: each step that closes with the check passing is committed, by the harness, to
 * the ref refs/pi-micro/checkpoints. The user's branch, index and HEAD are never touched (the tree
 * is built in a private index and committed with commit-tree), so the user's own git work stays
 * theirs. `git log refs/pi-micro/checkpoints` lists them; `git restore --source=<sha> -- .` goes back.
 * Runs in the sandbox like everything else.
 */
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunResult } from "./sandbox.ts";

export const CHECKPOINT_REF = "refs/pi-micro/checkpoints";

export type Exec = (argv: string[], cwd: string, opts?: { timeoutMs?: number }) => Promise<RunResult>;

export type CheckpointMode = { mode: "repo" | "init" } | { mode: "off"; why: string };

/** Where checkpoints can go: the workspace's own repository, a new one, or nowhere (and why). */
export function checkpointMode(ws: string): CheckpointMode {
	const git = join(ws, ".git");
	if (existsSync(git)) {
		return statSync(git).isDirectory() ? { mode: "repo" } : { mode: "off", why: "its .git is a link to a repository outside the project (worktree or submodule)" };
	}
	for (let d = dirname(ws); d !== dirname(d); d = dirname(d)) {
		if (existsSync(join(d, ".git"))) return { mode: "off", why: `it is inside the repository at ${d}, which the sandbox cannot see` };
	}
	return { mode: "init" };
}

// $1 = commit message. A fresh private index (a path that does not exist yet) never touches the user's.
const SCRIPT = `set -e
[ -d .git ] || git init -q
idx="/tmp/pi-micro-index-$$"
GIT_INDEX_FILE="$idx" git add -A
tree=$(GIT_INDEX_FILE="$idx" git write-tree)
rm -f "$idx"
parent=$(git rev-parse -q --verify ${CHECKPOINT_REF} || git rev-parse -q --verify HEAD || true)
if [ -n "$parent" ] && [ "$(git rev-parse "$parent^{tree}")" = "$tree" ]; then echo "same $(git rev-parse --short "$parent")"; exit 0; fi
c=$(git commit-tree "$tree" \${parent:+-p "$parent"} -m "$1")
git update-ref ${CHECKPOINT_REF} "$c"
echo "new $(git rev-parse --short "$c")"`;

export interface Checkpoint {
	sha?: string;
	/** One line for the model and the log. */
	note: string;
}

export async function checkpoint(exec: Exec, ws: string, message: string): Promise<Checkpoint> {
	const m = checkpointMode(ws);
	if (m.mode === "off") return { note: `no git checkpoint: ${m.why}` };
	const r = await exec(["bash", "-c", SCRIPT, "checkpoint", message], ws, { timeoutMs: 60_000 });
	const out = r.stdout.toString("utf8").trim().split("\n").pop() ?? "";
	const [kind, sha] = out.split(" ");
	if (r.code !== 0 || !sha) return { note: `git checkpoint failed: ${(r.stderr || out).split("\n").pop()?.slice(0, 160)}` };
	const created = m.mode === "init" ? " (a new git repository holds them)" : "";
	return { sha, note: kind === "same" ? `no change since checkpoint ${sha}` : `checkpoint ${sha} saved${created}` };
}

/** The last checkpoints, newest first, for /checkpoints. */
export async function listCheckpoints(exec: Exec, ws: string): Promise<string> {
	if (checkpointMode(ws).mode === "off" || !existsSync(join(ws, ".git"))) return "No checkpoints yet.";
	const r = await exec(["git", "log", "--format=%h %cr  %s", "-n", "20", CHECKPOINT_REF, "--"], ws, { timeoutMs: 30_000 });
	const text = r.stdout.toString("utf8").trim();
	return r.code === 0 && text ? `${text}\nGo back to one: git restore --source=<sha> -- .` : "No checkpoints yet.";
}
