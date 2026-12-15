/**
 * Best-of-N with cross-validation: trade compute for reliability when one rollout of a weak model is a coin flip.
 *
 *   pi-micro-best -n 3 "add a --json flag to report.py"
 *
 * Each of N candidates runs the whole pi-micro process (headless) in its own throwaway copy of the project.
 * A candidate's own green check proves little: the same model wrote its tests. So every candidate's code is
 * run against every candidate's tests (CodeT-style dual agreement): code that also passes the other
 * candidates' independently written tests is more likely right, and tests that wrong code passes stop
 * counting for it. The winner is the candidate whose own check passes and that passes the most test suites;
 * ties go to the smallest change. Only the winner's changes are copied into the project.
 * Env: PI_MICRO_BEST_TIMEOUT (minutes per candidate, default 40); the model settings are bin/pi-micro's.
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CheckRunner, sandboxRunner } from "../extensions/lib/check.ts";
import { isTestPath } from "../extensions/lib/flow.ts";
import { workspaceProblem } from "../extensions/lib/sandbox.ts";

/** Not the work: environments and build output, left out of diffs and of what is applied. */
const SKIP = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", ".pytest_cache", "dist", "build", "target", ".m2repo"]);
/** Copies keep the environment (a candidate's check needs its .venv or Maven repo); only caches are dropped. */
const COPY_SKIP = new Set([".git", "__pycache__", ".pytest_cache"]);

/** Every file under `dir` (relative path -> text), skipping SKIP folders. */
export function snapshot(dir: string, rel = ""): Map<string, string> {
	const out = new Map<string, string>();
	for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
		if (SKIP.has(e.name)) continue;
		const p = rel ? `${rel}/${e.name}` : e.name;
		if (e.isDirectory()) for (const [k, v] of snapshot(dir, p)) out.set(k, v);
		else if (e.isFile()) out.set(p, readFileSync(join(dir, p), "latin1"));
	}
	return out;
}

/** Files added or changed in `after` (path -> text) and files deleted from `before`. */
export function changes(before: Map<string, string>, after: Map<string, string>): { put: Map<string, string>; gone: string[] } {
	const put = new Map([...after].filter(([p, t]) => before.get(p) !== t));
	return { put, gone: [...before.keys()].filter((p) => !after.has(p)) };
}

/** Changed lines, roughly: lines in one version and not the other, over every changed file. */
export function diffSize(before: Map<string, string>, after: Map<string, string>): number {
	const { put, gone } = changes(before, after);
	let n = 0;
	for (const [p, text] of put) {
		const old = (before.get(p) ?? "").split("\n");
		const now = text.split("\n");
		const had = new Set(old);
		const has = new Set(now);
		n += now.filter((l) => !had.has(l)).length + old.filter((l) => !has.has(l)).length;
	}
	for (const p of gone) n += (before.get(p) ?? "").split("\n").length;
	return n;
}

/**
 * The winner's index, or -1. passes[i][j]: candidate i's code passes candidate j's tests and check.
 * Only candidates that pass their own check count; most suites passed wins; ties: smallest diff, then first.
 */
export function rank(passes: boolean[][], diffs: number[]): number {
	let best = -1;
	for (let i = 0; i < passes.length; i++) {
		if (!passes[i][i]) continue;
		const score = passes[i].filter(Boolean).length;
		const top = best < 0 ? -1 : passes[best].filter(Boolean).length;
		if (score > top || (score === top && diffs[i] < diffs[best])) best = i;
	}
	return best;
}

export interface Candidate {
	dir: string;
	check: string;
	files: Map<string, string>;
	tests: Map<string, string>;
}

export type RunAgent = (dir: string, task: string, resultFile: string) => Promise<void>;

export async function best(opts: { cwd: string; task: string; n: number; runAgent: RunAgent; runCheck: CheckRunner; say?: (line: string) => void }) {
	const say = opts.say ?? (() => {});
	const original = snapshot(opts.cwd);
	const work = mkdtempSync(join(tmpdir(), "pi-micro-best-"));
	const cands: Candidate[] = [];
	try {
		for (let i = 0; i < opts.n; i++) {
			const dir = join(work, `c${i}`);
			cpSync(opts.cwd, dir, { recursive: true, filter: (src) => !COPY_SKIP.has(src.split("/").pop() ?? "") });
			const resultFile = join(work, `c${i}.json`);
			say(`candidate ${i + 1}/${opts.n}: running`);
			try {
				await opts.runAgent(dir, opts.task, resultFile);
			} catch (e) {
				say(`candidate ${i + 1}: ${(e as Error).message}`);
			}
			let check = "";
			try {
				check = JSON.parse(readFileSync(resultFile, "utf8"))?.brief?.check ?? "";
			} catch {
				/* no brief: the candidate cannot be judged */
			}
			const files = snapshot(dir);
			const tests = new Map([...changes(original, files).put].filter(([p]) => isTestPath(p, check)));
			cands.push({ dir, check, files, tests });
		}
		const passes: boolean[][] = [];
		for (let i = 0; i < cands.length; i++) {
			passes.push([]);
			for (let j = 0; j < cands.length; j++) {
				const judge = cands[j];
				if (!judge.check || (i !== j && !judge.tests.size)) {
					passes[i].push(false);
					continue;
				}
				// Candidate i's code with candidate j's tests on top, in a scratch copy.
				const x = join(work, `x${i}-${j}`);
				cpSync(cands[i].dir, x, { recursive: true, filter: (src) => !COPY_SKIP.has(src.split("/").pop() ?? "") });
				for (const [p, t] of judge.tests) {
					mkdirSync(dirname(join(x, p)), { recursive: true });
					writeFileSync(join(x, p), t, "latin1");
				}
				const r = await opts.runCheck(judge.check, x);
				passes[i].push(r.ok);
				rmSync(x, { recursive: true, force: true });
			}
		}
		const diffs = cands.map((c) => diffSize(original, c.files));
		const winner = rank(passes, diffs);
		for (let i = 0; i < cands.length; i++) {
			say(`candidate ${i + 1}: own check ${passes[i][i] ? "passes" : "FAILS"}, passes ${passes[i].filter(Boolean).length}/${cands.length} test suites, ${diffs[i]} changed lines${i === winner ? "  <- chosen" : ""}`);
		}
		if (winner < 0) return { winner, passes, diffs, applied: [] as string[] };
		const { put, gone } = changes(original, cands[winner].files);
		for (const [p, t] of put) {
			mkdirSync(dirname(join(opts.cwd, p)), { recursive: true });
			writeFileSync(join(opts.cwd, p), t, "latin1");
		}
		for (const p of gone) if (existsSync(join(opts.cwd, p))) rmSync(join(opts.cwd, p));
		return { winner, passes, diffs, applied: [...put.keys(), ...gone.map((p) => `${p} (deleted)`)] };
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** One headless pi-micro run in `dir`, through bin/pi-micro. */
function agentRunner(root: string, minutes: number): RunAgent {
	return (dir, task, resultFile) =>
		new Promise((resolve, reject) => {
			const child = spawn(join(root, "bin", "pi-micro"), ["-p", task], { cwd: dir, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, PI_MICRO_RESULT_FILE: resultFile } });
			const timer = setTimeout(() => child.kill("SIGTERM"), minutes * 60_000);
			child.on("error", reject);
			child.on("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
}

async function main(argv: string[]): Promise<number> {
	let n = 3;
	const rest: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "-n") n = Number(argv[++i]);
		else rest.push(argv[i]);
	}
	if (rest.length !== 1 || !(n >= 2 && n <= 8)) {
		process.stderr.write('usage: pi-micro-best [-n 2-8] "task"   (default 3 candidates)\n');
		return 2;
	}
	const root = join(dirname(fileURLToPath(import.meta.url)), "..");
	const problem = workspaceProblem(process.cwd(), homedir(), root);
	if (problem) {
		process.stderr.write(`pi-micro-best: refusing ${process.cwd()}: ${problem}\n`);
		return 2;
	}
	const r = await best({
		cwd: process.cwd(),
		task: rest[0],
		n,
		runAgent: agentRunner(root, Number(process.env.PI_MICRO_BEST_TIMEOUT || 40)),
		runCheck: sandboxRunner,
		say: (l) => process.stderr.write(`pi-micro-best: ${l}\n`),
	});
	if (r.winner < 0) {
		process.stderr.write("pi-micro-best: no candidate passed its own check; the project is unchanged\n");
		return 1;
	}
	process.stdout.write(`candidate ${r.winner + 1} applied: ${r.applied.join(", ") || "no file changes"}\n`);
	return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
