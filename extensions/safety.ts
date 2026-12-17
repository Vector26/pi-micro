/**
 * pi-micro safety: always on, independent of the steering layers (PI_MICRO_OFF cannot touch it).
 *
 *   sandbox   read/write/edit/bash run in a throwaway Docker container: no network, only the
 *             workspace writable, home hidden, no sudo/capabilities, process/memory limits.
 *             No Docker = tools fail; nothing ever falls back to the host.
 *   workspace refuses to start in $HOME, system folders, or a folder containing pi-micro itself.
 *   approval  destructive actions on the user's existing work (delete, overwrite, discard
 *             uncommitted changes, rewrite history) are blocked. The model must call
 *             propose_action with a reason and an undo plan; the user sees a harness-written
 *             description and a measured dry-run impact, and must type a confirmation phrase.
 *             Default deny; timeout deny; headless deny; approval is single-use for that exact call.
 *   snapshot  the workspace is archived before the first change of a session and before every
 *             approved action, so anything the classifier misses is still recoverable.
 *   clone     the only network access: a git clone the user approves (lib/fetch.ts); headless
 *             runs only from hosts listed in PI_MICRO_CLONE_HOSTS.
 */
import { repairArgs } from "./lib/args.ts";
import { spawnSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "@mariozechner/pi-ai";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
} from "@mariozechner/pi-coding-agent";
import {
	classifyBash,
	classifyEdit,
	classifyRewrite,
	confirmPhrase,
	type Danger,
	type FsInfo,
	impactScript,
	reasonProblem,
	removedLines,
} from "./lib/danger.ts";
import { cloneArgv, cloneCard, cloneRequest, headlessAllowed } from "./lib/fetch.ts";
import { gitTraps, inWorkspace, type RunResult, runInSandbox, type SandboxSpec, sandboxOps, workspaceProblem } from "./lib/sandbox.ts";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SANDBOXED = ["read", "write", "edit", "bash"] as const;
type Sandboxed = (typeof SANDBOXED)[number];
/** Tools allowed to run at all. Anything else (grep, find, ls, other extensions) would run on the host. */
/** pi-micro's own tools are safe by construction: ask talks to the user, scout searches inside the sandbox,
 * lookup only reads the workspace's code index, research fetches public https pages through its SSRF guard. */
export const ALLOWED = new Set<string>([...SANDBOXED, "agenda", "brief", "propose_action", "clone", "ask", "scout", "lookup", "research"]);
const CLONE_TIMEOUT_MS = 300_000;

type CloneRunner = (spec: SandboxSpec, argv: string[], signal?: AbortSignal) => Promise<RunResult>;
let cloneRunner: CloneRunner = (spec, argv, signal) => runInSandbox(spec, argv, { network: true, timeoutMs: CLONE_TIMEOUT_MS, signal });
/** Tests replace the network clone; returns the restore function. */
export function useCloneRunner(r: CloneRunner): () => void {
	const prev = cloneRunner;
	cloneRunner = r;
	return () => {
		cloneRunner = prev;
	};
}

function countFiles(dir: string, cap = 100_000): number {
	let n = 0;
	const walk = (d: string) => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			if (n >= cap) return;
			if (e.name === ".git") continue;
			if (e.isDirectory()) walk(join(d, e.name));
			else n++;
		}
	};
	walk(dir);
	return n;
}
const MUTATING = new Set<string>(["write", "edit", "bash"]);
const SNAP_EXCLUDES = ["node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "target"];
const CACHE = /(^|\/)(__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)(\/|$)|\.pyc$/;
const BASELINE_MAX = 20000;
const BASH_TIMEOUT_S = 300;

interface Proposal {
	id: string;
	tool: Sandboxed;
	input: Record<string, unknown>;
	dangers: Danger[];
	fingerprint: string;
	asks: number;
}

function textOf(content: unknown): string {
	if (!Array.isArray(content)) return typeof content === "string" ? content : "";
	return content.filter((c: { type?: string }) => c?.type === "text").map((c: { text?: string }) => c.text ?? "").join("\n");
}

function snapshotDir(): string {
	return process.env.PI_MICRO_SNAPSHOT_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "pi-micro/snapshots");
}

/** Size check without archiving: lets the approval card say whether a safety net exists. */
function snapshotPlan(ws: string): { ok: boolean; note: string } {
	const max = Number(process.env.PI_MICRO_SNAPSHOT_MAX_MB || 300);
	const du = spawnSync("du", ["-sb", ...SNAP_EXCLUDES.map((e) => `--exclude=${e}`), ws], { encoding: "utf8" });
	const mb = Number(du.stdout.split("\t")[0]) / 1e6;
	if (!Number.isFinite(mb)) return { ok: false, note: "NO snapshot possible (cannot measure the workspace)" };
	if (mb > max) return { ok: false, note: `NO snapshot: workspace is ${Math.round(mb)} MB, over the ${max} MB limit` };
	return { ok: true, note: `a snapshot of the workspace is saved first, in ${snapshotDir()}` };
}

function takeSnapshot(ws: string, tag: string): string {
	const plan = snapshotPlan(ws);
	if (!plan.ok) return plan.note;
	const dir = snapshotDir();
	mkdirSync(dir, { recursive: true });
	const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
	const file = join(dir, `${basename(ws)}-${stamp}-${tag}.tgz`);
	const r = spawnSync("tar", ["-czf", file, ...SNAP_EXCLUDES.map((e) => `--exclude=${e}`), "-C", dirname(ws), basename(ws)], { encoding: "utf8" });
	if (r.status !== 0) return `snapshot FAILED: ${r.stderr.trim().slice(0, 200)}`;
	// keep the newest 40 archives this harness made
	const old = readdirSync(dir)
		.filter((f) => f.endsWith(".tgz"))
		.map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
		.sort((a, b) => b.t - a.t)
		.slice(40);
	for (const { f } of old) unlinkSync(join(dir, f));
	return `snapshot saved: ${file}`;
}

/** Paths (relative, dirs included) that existed before the model changed anything; null if too many. */
function listBaseline(ws: string): Set<string> | null {
	const seen = new Set<string>();
	const walk = (dir: string): boolean => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			if (SNAP_EXCLUDES.includes(e.name) || (e.name === ".git" && dir === ws)) continue;
			const abs = join(dir, e.name);
			seen.add(relative(ws, abs));
			if (seen.size > BASELINE_MAX) return false;
			if (e.isDirectory() && !walk(abs)) return false;
		}
		return true;
	};
	try {
		return walk(ws) ? seen : null;
	} catch {
		return null;
	}
}

export default function safety(pi: ExtensionAPI) {
	let ws = process.cwd();
	let problem: string | null = null;
	let sessionId = "";
	let baseline: Set<string> | null | undefined; // undefined = not taken yet
	let trapBaseline = new Set<string>();
	let seq = 0;
	const pending = new Map<string, Proposal>();
	const denied = new Set<string>();
	const logDir = process.env.PI_MICRO_LOG_DIR || "";

	function log(event: string, data: Record<string, unknown> = {}): void {
		if (!logDir || !sessionId) return;
		try {
			mkdirSync(logDir, { recursive: true });
			appendFileSync(join(logDir, `${sessionId}.jsonl`), `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`);
		} catch {
			/* logging never breaks the agent */
		}
	}

	const spec = (): SandboxSpec => ({ workspace: ws, readOnly: [] });

	const defsFor = (cwd: string) => {
		const ops = sandboxOps(spec());
		return {
			read: createReadToolDefinition(cwd, { operations: ops.read }),
			write: createWriteToolDefinition(cwd, { operations: ops.write }),
			edit: createEditToolDefinition(cwd, { operations: ops.edit }),
			bash: createBashToolDefinition(cwd, { operations: ops.bash }),
		};
	};

	const fsInfo: FsInfo = {
		kind(p) {
			try {
				const st = lstatSync(resolve(ws, p));
				return st.isDirectory() ? "dir" : "file";
			} catch {
				return null;
			}
		},
		harmless(p) {
			if (CACHE.test(p)) return true;
			if (/[*?[\]$`~{]/.test(p)) return false; // a glob or variable can match the user's files
			const abs = resolve(ws, p);
			const rel = inWorkspace(ws, abs);
			// Outside the workspace nothing is writable in the sandbox, except an ancestor of it.
			if (rel === null) return abs !== "/" && !ws.startsWith(`${abs}/`);
			if (rel === "." || !baseline) return false;
			if (baseline.has(rel)) return false;
			for (const b of baseline) if (b.startsWith(`${rel}/`)) return false;
			return true; // created by the model in this session
		},
	};

	function ensureBaseline(): void {
		if (baseline !== undefined) return;
		baseline = listBaseline(ws);
		trapBaseline = new Set(gitTraps(ws));
		const note = takeSnapshot(ws, "session-start");
		log("safety_snapshot", { note, baselineFiles: baseline?.size ?? "too many" });
	}

	function goalOf(ctx: ExtensionContext): string {
		let goal = "";
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type === "custom" && e.customType === "pi-micro-state") goal = String((e.data as { goal?: unknown })?.goal ?? "");
		}
		return goal;
	}

	// ------------------------------------------------------------------ session + workspace

	pi.on("session_start", async (_event, ctx) => {
		ws = ctx.cwd;
		sessionId = ctx.sessionManager.getSessionId();
		problem = workspaceProblem(ws, homedir(), HARNESS_ROOT);
		baseline = undefined;
		pending.clear();
		if (problem) {
			const msg = `pi-micro will not let the model work in ${ws}: ${problem}. Start pi-micro inside a project folder.`;
			log("safety_refused_workspace", { ws, problem });
			if (ctx.hasUI) ctx.ui.notify(msg, "error");
			else process.stderr.write(`${msg}\n`);
		}
	});

	// ------------------------------------------------------------------ sandboxed built-in tools

	const base = defsFor(process.cwd());
	for (const name of SANDBOXED) {
		const def = base[name] as unknown as Parameters<typeof pi.registerTool>[0];
		pi.registerTool({
			...def,
			prepareArguments(raw: unknown) {
				const { args, repaired } = repairArgs(raw);
				if (repaired.length) log("args_repaired", { tool: name, keys: repaired });
				const prepare = (def as { prepareArguments?: (a: unknown) => unknown }).prepareArguments;
				return (prepare ? prepare(args) : args) as never;
			},
			description:
				name === "bash"
					? `${def.description} Runs in a sandbox: no network, only the project folder is writable, installs will fail. Default timeout ${BASH_TIMEOUT_S}s.`
					: def.description,
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				if (problem) throw new Error(`pi-micro safety: no tools in ${ws}: ${problem}`);
				const p = name === "bash" ? { timeout: BASH_TIMEOUT_S, ...(params as object) } : params;
				const d = defsFor(ctx.cwd)[name] as unknown as typeof def;
				return d.execute(toolCallId, p as never, signal, onUpdate, ctx);
			},
		});
	}

	// ------------------------------------------------------------------ destructive-action gate

	function dangersOf(tool: string, input: Record<string, unknown>): Danger[] {
		if (tool === "bash") return classifyBash(String(input.command ?? ""), fsInfo);
		const path = String(input.path ?? "");
		const abs = resolve(ws, path);
		const rel = inWorkspace(ws, abs);
		if (rel === null || fsInfo.harmless(path) || fsInfo.kind(path) !== "file") return [];
		if (tool === "write") {
			const d = classifyRewrite(rel, readFileSync(abs, "utf8"), String(input.content ?? ""));
			return d ? [d] : [];
		}
		if (tool === "edit") {
			const d = classifyEdit(rel, Array.isArray(input.edits) ? (input.edits as Array<{ oldText?: string; newText?: string }>) : []);
			return d ? [d] : [];
		}
		return [];
	}

	pi.on("tool_call", async (event) => {
		if (!ALLOWED.has(event.toolName)) {
			log("safety_block", { tool: event.toolName, why: "not sandboxed" });
			return { block: true, reason: `[pi-micro safety] The ${event.toolName} tool is disabled here (it would run outside the sandbox). Use bash instead.` };
		}
		if (problem && event.toolName !== "agenda") return { block: true, reason: `[pi-micro safety] No tools: ${problem}.` };
		if (!MUTATING.has(event.toolName)) return;
		ensureBaseline();
		const input = event.input as Record<string, unknown>;
		const dangers = dangersOf(event.toolName, input);
		if (!dangers.length) return;
		const fingerprint = `${event.toolName}:${JSON.stringify(input)}`;
		if (denied.has(fingerprint)) {
			log("safety_block", { tool: event.toolName, why: "already denied" });
			return {
				block: true,
				reason: "[pi-micro safety] BLOCKED: the user already DENIED this exact action. Do not propose it again and do not reach the same result another way. Continue without it, or stop and tell the user what you need.",
			};
		}
		const id = `P${++seq}`;
		pending.set(id, { id, tool: event.toolName as Sandboxed, input: structuredClone(input), dangers, fingerprint, asks: 0 });
		log("safety_block", { tool: event.toolName, id, dangers: dangers.map((d) => d.what) });
		const rewrite = dangers.some((d) => d.what.includes("'>'")) ? " To change a file, use the edit tool instead of '>'." : "";
		return {
			block: true,
			reason:
				`[pi-micro safety] BLOCKED, nothing was run. This ${event.toolName} call destroys the user's existing work:\n` +
				dangers.map((d) => `  • ${d.what}`).join("\n") +
				`\nFirst choice: reach the goal without destroying anything (edit instead of rewrite, rename to .bak instead of delete, or leave it).${rewrite}\n` +
				`Only if it is truly necessary: call propose_action with id="${id}", reason="<why the goal needs it and why no safer way works>", undo="<how the user gets it back>". ` +
				"The user will see what is lost and decide. Never get the same result another way without approval.",
		};
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "bash" && event.toolName !== "propose_action") return;
		const fresh = gitTraps(ws).filter((t) => !trapBaseline.has(t));
		if (!fresh.length) return;
		for (const t of fresh) trapBaseline.add(t);
		log("safety_git_trap", { found: fresh });
		const msg = `pi-micro: the model created git config/hooks that run when YOU use git in ${ws}: ${fresh.join("; ")}. Review them before running git there.`;
		if (ctx.hasUI) ctx.ui.notify(msg, "warning");
		else process.stderr.write(`${msg}\n`);
	});

	// ------------------------------------------------------------------ propose_action

	async function measure(p: Proposal): Promise<{ text: string; count: number | null }> {
		if (p.tool !== "bash") {
			const abs = resolve(ws, String(p.input.path ?? ""));
			const before = readFileSync(abs, "utf8");
			const after =
				p.tool === "write"
					? String(p.input.content ?? "")
					: (p.input.edits as Array<{ oldText?: string; newText?: string }>).reduce((t, e) => t.replace(e.oldText ?? "", () => e.newText ?? ""), before);
			const gone = removedLines(before, after);
			const sample = gone.slice(0, 8).map((l) => `    - ${l.slice(0, 100)}`);
			return { text: [`• ${gone.length} line(s) removed from ${p.input.path}:`, ...sample, ...(gone.length > 8 ? ["    …"] : [])].join("\n"), count: gone.length };
		}
		const parts: string[] = [];
		let count: number | null = 0;
		for (const d of p.dangers) {
			const script = impactScript(d);
			if (!script) {
				parts.push(`• ${d.what}: cannot be measured without doing it`);
				count = null;
				continue;
			}
			const r = await runInSandbox(spec(), ["bash", "-c", script, "_", ...d.paths], { timeoutMs: 30000 });
			const out = r.stdout.toString();
			const m = out.match(/COUNT=(\d+)/);
			if (m && count !== null) count += Number(m[1]);
			else count = null;
			parts.push(out.replace(/COUNT=\d+\s*$/, "").trim() || `• dry run failed: ${r.stderr.slice(0, 160)}`);
		}
		return { text: parts.join("\n"), count };
	}

	function card(p: Proposal, why: string, undo: string, impact: string, safety: string, goal: string): string {
		const action =
			p.tool === "bash" ? String(p.input.command) : `${p.tool} ${p.input.path} (${p.tool === "write" ? "replace the whole file" : "edit"})`;
		return [
			"⚠  pi-micro: the model asks to run a DESTRUCTIVE action",
			"",
			"ACTION (runs exactly as shown, in the sandbox)",
			`  ${action.split("\n").slice(0, 6).join("\n  ")}`,
			"WHAT IT DOES (written by the harness, not the model)",
			...p.dangers.map((d) => `  • ${d.what}`),
			"IMPACT (measured by a dry run)",
			`  ${impact.split("\n").join("\n  ")}`,
			"WHY (the model's words)",
			`  ${why}`,
			"UNDO (the model's words)",
			`  ${undo || "(none given)"}`,
			`SAFETY NET  ${safety}`,
			...(goal ? [`YOUR GOAL   ${goal.slice(0, 200)}`] : []),
		].join("\n");
	}

	pi.registerTool({
		name: "propose_action",
		label: "Propose destructive action",
		description:
			"Ask the user to approve a destructive action that the harness BLOCKED (delete, overwrite, discard changes, rewrite history). " +
			"Give the id from the block message, why the goal needs it and why no safer way works, and how to undo it. Nothing runs unless the user approves.",
		promptSnippet: "propose_action: ask the user to approve a blocked destructive action (id from the block message, reason, undo)",
		parameters: Type.Object({
			id: Type.String({ description: "The proposal id from the block message, e.g. P1" }),
			reason: Type.String({ description: "Why the user's goal needs this and why a non-destructive way will not work. Full sentences." }),
			undo: Type.String({ description: "How the user could get the lost work back afterwards, or 'cannot be undone'" }),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const id = String(params.id).trim().toUpperCase().replace(/^(\d+)$/, "P$1");
			const p = pending.get(id);
			if (!p) {
				const open = [...pending.keys()];
				throw new Error(`No blocked action with id ${params.id}. ${open.length ? `Open: ${open.join(", ")}.` : "Nothing is waiting for approval."}`);
			}
			const bad = reasonProblem(params.reason);
			if (bad) throw new Error(`reason ${bad}. Say why the goal needs this and why no safer way works, then call propose_action again with id="${id}".`);
			const deny = (why: string): never => {
				pending.delete(id);
				denied.add(p.fingerprint);
				log("safety_decision", { id, decision: "deny", why });
				throw new Error(
					`DENIED (${why}). The action was NOT run. Do not run it, and do not reach the same result another way. Continue without it, or stop and tell the user what you need.`,
				);
			};
			if (!ctx.hasUI) return deny("no user is present to approve destructive actions in this mode");

			const impact = await measure(p);
			const net = snapshotPlan(ws);
			const phrase = confirmPhrase(p.dangers, impact.count);
			log("safety_proposal", { id, tool: p.tool, dangers: p.dangers.map((d) => d.what), count: impact.count, reason: String(params.reason).slice(0, 300) });
			const choice = await ctx.ui.select(
				card(p, String(params.reason).trim(), String(params.undo ?? "").trim(), impact.text, net.note, goalOf(ctx)),
				["Deny", "Approve: I have read what will be lost", "Ask the model to explain more"],
				{ timeout: 10 * 60_000, signal },
			);
			if (choice?.startsWith("Ask")) {
				if (++p.asks > 2) return deny("the user asked for explanations twice and still did not approve");
				const q = (await ctx.ui.input("What should the model explain?", "e.g. why can't you keep the old file?", { timeout: 5 * 60_000, signal }))?.trim();
				log("safety_decision", { id, decision: "ask", question: q?.slice(0, 200) });
				return {
					content: [
						{
							type: "text",
							text:
								`NOT approved yet: the user wants a clearer explanation${q ? `: «${q}»` : ""}. Nothing was run. ` +
								`Answer in plain words (what exactly is lost, why the goal needs it, why no safer way works), then call propose_action again with id="${id}".`,
						},
					],
					details: { id, decision: "ask" },
				};
			}
			if (!choice?.startsWith("Approve")) return deny(choice ? "the user said no" : "no answer before the timeout");
			const typed = (await ctx.ui.input(`To approve, type exactly:  ${phrase}`, phrase, { timeout: 3 * 60_000, signal }))?.trim().toLowerCase();
			if (typed !== phrase) return deny("the confirmation phrase did not match");

			pending.delete(id);
			const snap = net.ok ? takeSnapshot(ws, `before-${id}`) : net.note;
			log("safety_decision", { id, decision: "approve", snapshot: snap });
			const tool = defsFor(ctx.cwd)[p.tool] as unknown as { execute: (...a: unknown[]) => Promise<{ content: unknown }> };
			const res = await tool.execute(toolCallId, p.tool === "bash" ? { timeout: BASH_TIMEOUT_S, ...p.input } : p.input, signal, onUpdate, ctx);
			return {
				content: [{ type: "text", text: `APPROVED by the user and done (${snap}).\n${textOf(res.content)}` }],
				details: { id, decision: "approve" },
			};
		},
	});

	// ------------------------------------------------------------------ clone (the only network access)

	pi.registerTool({
		name: "clone",
		label: "Clone a repository",
		description:
			"Download a git repository into the project; the sandbox has no other network access. The user approves each download. " +
			"Give the https URL, optionally a new folder for it, and why the task needs it.",
		promptSnippet: "clone: download a git repository (https URL) into the project, with the user's approval",
		parameters: Type.Object({
			url: Type.String({ description: "https://host/owner/repo" }),
			dir: Type.Optional(Type.String({ description: "New folder for it, relative to the project. Default: the repository's name; '.' when the project folder is empty" })),
			reason: Type.String({ description: "Why the task needs this repository, in one sentence" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (problem) throw new Error(`[pi-micro safety] No downloads: ${problem}.`);
			const r = cloneRequest(String(params.url), params.dir === undefined ? undefined : String(params.dir), ws);
			if (typeof r === "string") throw new Error(`Not cloned: ${r}.`);
			let allowed: boolean;
			if (ctx.hasUI) {
				const choice = await ctx.ui.select(cloneCard(r, String(params.reason ?? "").trim()), ["Deny", "Allow this download"], { timeout: 10 * 60_000, signal });
				allowed = choice === "Allow this download";
			} else {
				allowed = headlessAllowed(r.host);
			}
			log("safety_clone", { url: r.url, dir: r.rel, decision: allowed ? "allow" : "deny" });
			if (!allowed) {
				throw new Error(
					ctx.hasUI
						? "DENIED by the user: nothing was downloaded. Continue without it, or ask the user for the files."
						: `DENIED: nobody can approve downloads in this run and ${r.host} is not in PI_MICRO_CLONE_HOSTS. Nothing was downloaded.`,
				);
			}
			ensureBaseline(); // taken before the download, so the cloned files count as created in this session
			const res = await cloneRunner(spec(), cloneArgv(r), signal);
			if (res.code !== 0) throw new Error(`git clone failed (exit ${res.code}): ${res.stderr.split("\n").slice(-3).join(" ").slice(0, 400)}`);
			const files = countFiles(r.dest);
			return {
				content: [{ type: "text", text: `Cloned ${r.url} into ${r.rel === "." ? "the project folder" : `./${r.rel}`} (${files} files). Read its README and tests before changing it.` }],
				details: { url: r.url, dir: r.rel, files },
			};
		},
	});
}
