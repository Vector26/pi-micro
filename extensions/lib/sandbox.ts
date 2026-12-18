/**
 * Physical isolation for everything the model does. read/write/edit/bash run as one-shot
 * Docker containers built only from read-only host mounts (/usr, a few /etc files, the user
 * Python packages) plus the workspace, the only writable path:
 *   no network, own PID namespace, no capabilities, no-new-privileges (no sudo),
 *   uid 1000 without supplementary groups (no docker socket), /home hidden, /tmp private,
 *   memory/CPU/process limits, and no host environment variables.
 * Fails closed: if Docker is unavailable the tools error; nothing ever runs on the host.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export const IMAGE = "pi-micro-sandbox:1";
const ETC_FILES = ["passwd", "group", "nsswitch.conf", "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "alternatives", "ssl", "localtime", "python3", "bash.bashrc", "inputrc", "os-release", "mime.types"];

export interface SandboxSpec {
	/** The only writable path; mounted at the same absolute path. */
	workspace: string;
	/** Extra read-only paths, mounted at the same absolute path (e.g. the skills folder). */
	readOnly: string[];
}

export interface RunResult {
	code: number | null;
	stdout: Buffer;
	stderr: string;
}

function etcJava(): string[] {
	try {
		return readdirSync("/etc").filter((f) => /^java(-\d+-openjdk)?$/.test(f));
	} catch {
		return [];
	}
}

/** The docker argv for one sandboxed command. Pure: everything is decided here, testable. */
export function dockerArgs(spec: SandboxSpec, name: string, cwd: string, argv: string[], interactive: boolean, network = false, select?: string, memory = "2g"): string[] {
	const { uid, gid } = userInfo();
	const pyUser = join(homedir(), ".local/lib/python3.12/site-packages");
	const mounts: string[] = ["--mount", "type=bind,src=/usr,dst=/usr,readonly"];
	for (const f of ETC_FILES) if (existsSync(`/etc/${f}`)) mounts.push("--mount", `type=bind,src=/etc/${f},dst=/etc/${f},readonly`);
	// The JDK's conf/ and security files are symlinks into /etc/java-NN-openjdk (Debian, Ubuntu): without them java cannot start.
	for (const f of etcJava()) mounts.push("--mount", `type=bind,src=/etc/${f},dst=/etc/${f},readonly`);
	if (existsSync(pyUser)) mounts.push("--mount", `type=bind,src=${pyUser},dst=/opt/pyuser,readonly`);
	mounts.push("--mount", `type=bind,src=${spec.workspace},dst=${spec.workspace}`);
	// Git runs config and hooks on the HOST when the user later uses git here: never let the model write them.
	const ro = [...spec.readOnly, join(spec.workspace, ".git/config"), join(spec.workspace, ".git/hooks")];
	for (const p of ro) if (existsSync(p)) mounts.push("--mount", `type=bind,src=${p},dst=${p},readonly`);
	return [
		"run", "--rm", ...(interactive ? ["-i"] : []), "--name", name,
		// Network only for the harness's own approved git clone (lib/fetch.ts), never for the model's commands.
		"--network", network ? "bridge" : "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--user", `${uid}:${gid}`, "--pids-limit", "256", "--memory", memory, "--cpus", "4", "--log-driver", "none",
		// /tmp allows running files (docker mounts it noexec by default): `go test` runs its test binaries from there
		// and Maven loads a native library from it; the workspace already allows that, so nothing is lost.
		"--tmpfs", "/tmp:rw,exec,size=512m,mode=1777", "--tmpfs", "/run:rw,size=8m",
		...mounts,
		"-w", cwd,
		"-e", "HOME=/tmp", "-e", "PATH=/usr/local/bin:/usr/bin:/bin", "-e", "LANG=C.UTF-8",
		"-e", "PYTHONPATH=/opt/pyuser", "-e", "PYTHONDONTWRITEBYTECODE=1", "-e", "TERM=dumb",
		"-e", "GIT_AUTHOR_NAME=pi-micro", "-e", "GIT_AUTHOR_EMAIL=pi-micro@sandbox", "-e", "GIT_COMMITTER_NAME=pi-micro", "-e", "GIT_COMMITTER_EMAIL=pi-micro@sandbox",
		// Every pytest run leaves out the tests the project marks as needing an outside service (see offlineSelection).
		...(select ? ["-e", `PYTEST_ADDOPTS=-m ${select.includes('"') ? `'${select}'` : `"${select}"`}`] : []),
		IMAGE, ...argv,
	];
}

const NEEDS_SERVICE = /\b(?:requir\w*|needs?)\b[^.]*?\b(?:access|network|internet|connection|credentials|servers?|services?|cluster|database|cloud|storage|docker)\b|\bintegration\b/i;
const SERVICE_NAME = /^(?:integration\w*|e2e|network|internet|online)$/i;

/**
 * pytest markers the project declares for tests that need an outside service: cloud storage, a cluster, a database.
 * The sandbox has no network, so those tests can only fail, or wait forever (pyiceberg's gcs tests retry a storage
 * server for good: one hung every run of tests/io/test_pyarrow.py). Read from the workspace's pytest config.
 */
export function serviceMarkers(workspace: string): string[] {
	const found = new Set<string>();
	for (const text of pytestConfigs(workspace)) {
		for (const [name, about] of declaredMarkers(text)) if (SERVICE_NAME.test(name) || NEEDS_SERVICE.test(about)) found.add(name);
	}
	return [...found];
}

function pytestConfigs(workspace: string): string[] {
	const out: string[] = [];
	for (const f of ["pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg"]) {
		try {
			out.push(readFileSync(join(workspace, f), "utf8"));
		} catch {
			/* not there */
		}
	}
	return out;
}

/**
 * The -m of every pytest run in the sandbox: not the service tests, and still the project's own -m from its addopts.
 * pytest reads the config's addopts, then PYTEST_ADDOPTS, then the command line, and the last -m wins: so the project's
 * selection (say `-m "not slow"`) is kept by repeating it here, and an -m typed in the command still wins.
 */
export function offlineSelection(workspace: string): string | undefined {
	const markers = serviceMarkers(workspace);
	if (!markers.length) return undefined;
	const ours = `not (${markers.join(" or ")})`;
	const theirs = pytestConfigs(workspace).map(addoptsMark).find(Boolean);
	return theirs ? `(${theirs}) and ${ours}` : ours;
}

/** The -m expression in a pytest config's addopts (a TOML string or list, or an INI value with indented lines). */
function addoptsMark(text: string): string | undefined {
	const m = /^\s*addopts\s*=\s*(.*(?:\n[ \t]+\S.*)*)/m.exec(text);
	if (!m) return undefined;
	const value = m[1].trim();
	const args = value.startsWith("[")
		? [...value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((q) => q[1] ?? q[2])
		: shellWords(/^"(?:[^"\\]|\\.)*"$|^'[^']*'$/.test(value) ? value.slice(1, -1) : value);
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "-m" && i + 1 < args.length) return args[i + 1];
		if (/^-m[^-]/.test(args[i])) return args[i].slice(2);
	}
	return undefined;
}

/** Words of a command line the way a shell splits them: quotes group, backslash escapes. */
function shellWords(s: string): string[] {
	const out: string[] = [];
	let cur = "";
	let word = false;
	let quote = "";
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (quote) {
			if (c === quote) quote = "";
			else if (c === "\\" && quote === '"' && i + 1 < s.length) cur += s[++i];
			else cur += c;
		} else if (c === "'" || c === '"') {
			quote = c;
			word = true;
		} else if (c === "\\" && i + 1 < s.length) {
			cur += s[++i];
			word = true;
		} else if (/\s/.test(c)) {
			if (word) out.push(cur);
			cur = "";
			word = false;
		} else {
			cur += c;
			word = true;
		}
	}
	if (word) out.push(cur);
	return out;
}

/** [name, description] of each marker a pytest config declares: TOML `markers = ["name: about", ...]`, or INI `markers =` with one per indented line. */
function declaredMarkers(text: string): [string, string][] {
	const out: [string, string][] = [];
	const add = (item: string) => {
		const m = /^\s*([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*:\s*(.*)$/.exec(item);
		if (m) out.push([m[1], m[2].trim()]);
	};
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const m = /^\s*markers\s*=\s*(.*)$/.exec(lines[i]);
		if (!m) continue;
		let value = m[1];
		if (value.startsWith("[")) {
			while (!/\]\s*(?:#.*)?$/.test(value) && i + 1 < lines.length) value += `\n${lines[++i]}`;
			for (const q of value.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)) add(q[1] ?? q[2]);
		} else {
			add(value);
			while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) add(lines[++i]);
		}
	}
	return out;
}

/** Inside the workspace (or one of the read-only mounts) — the only paths the model can address. */
export function insideSandbox(spec: SandboxSpec, cwd: string): boolean {
	const roots = [spec.workspace, ...spec.readOnly];
	return roots.some((r) => cwd === r || cwd.startsWith(`${r}/`));
}

/**
 * Why this folder must not be the writable workspace, or null. The workspace is fully exposed
 * to the model, so it must not hold the user's home, system paths, or pi-micro itself.
 */
export function workspaceProblem(cwd: string, home = homedir(), harness = ""): string | null {
	let ws: string;
	try {
		ws = realpathSync(cwd);
	} catch {
		return `${cwd} does not exist`;
	}
	const contains = (outer: string, inner: string) => inner === outer || inner.startsWith(`${outer.replace(/\/$/, "")}/`);
	if (ws === "/") return "it is the filesystem root";
	if (contains(ws, home)) return "it is your home folder (or contains it)";
	if (/^\/(etc|usr|bin|sbin|lib\w*|boot|var|proc|sys|dev|run|snap|opt|root|srv)(\/|$)/.test(ws)) return "it is a system folder";
	if (harness && contains(ws, realpathSync(harness))) return "it contains pi-micro itself (the model could rewrite its own safety layer)";
	for (const secret of [".ssh", ".gnupg", ".aws"]) {
		if (existsSync(join(ws, secret))) return `it contains ${secret}`;
	}
	return null;
}

const RISKY_GIT = /^\s*(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|textconv|clean|smudge|process|external|helper|cmd)\s*=|^\s*\w+\s*=\s*!/im;

/**
 * Things in .git that run code when the USER later uses git on the host. Read on the host,
 * never executed. Compare against a baseline: only new findings come from the model.
 */
export function gitTraps(ws: string): string[] {
	const found: string[] = [];
	const cfg = workspaceFile(ws, ".git/config");
	try {
		if (cfg) for (const line of readFileSync(cfg, "utf8").split("\n")) if (RISKY_GIT.test(line)) found.push(`.git/config: ${line.trim()}`);
	} catch {
		/* no repo */
	}
	try {
		for (const f of readdirSync(join(ws, ".git/hooks"))) if (!f.endsWith(".sample")) found.push(`.git/hooks/${f}`);
	} catch {
		/* no hooks dir */
	}
	return found;
}

/**
 * The real path of a regular file inside the workspace, or null. The harness reads some files on
 * the HOST (to hand an unseen file's text to the model, to measure a write): a path outside the
 * workspace, or a symlink the model made that points out of it, must never be followed there.
 */
export function workspaceFile(ws: string, p: string): string | null {
	try {
		const root = realpathSync(ws);
		const real = realpathSync(isAbsolute(p) ? p : resolve(ws, p));
		if (real !== root && !real.startsWith(`${root}/`)) return null;
		return statSync(real).isFile() ? real : null;
	} catch {
		return null;
	}
}

/** Path relative to the workspace when inside it, else null. */
export function inWorkspace(ws: string, abs: string): string | null {
	const r = relative(ws, abs);
	return r === "" || (!r.startsWith("..") && !r.startsWith("/")) ? r || "." : null;
}

let imageReady = false;

/** Build the skeleton image locally if missing (empty dirs + /bin,/lib symlinks into /usr). No download. */
export function ensureImage(): void {
	if (imageReady) return;
	if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status === 0) {
		imageReady = true;
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "pi-micro-rootfs-"));
	for (const d of ["usr", "etc", "tmp", "proc", "sys", "dev", "run", "home", "opt", "var/tmp", "mnt"]) mkdirSync(join(root, d), { recursive: true });
	for (const [link, target] of [["bin", "usr/bin"], ["lib", "usr/lib"], ["lib64", "usr/lib64"], ["sbin", "usr/sbin"]]) symlinkSync(target, join(root, link));
	const tar = spawnSync("tar", ["-C", root, "-c", "."], { maxBuffer: 1 << 20 });
	const imp = spawnSync("docker", ["import", "-m", "pi-micro sandbox skeleton", "-", IMAGE], { input: tar.stdout });
	if (imp.status !== 0) throw new Error(`pi-micro sandbox: cannot build image (${imp.stderr.toString().trim() || "docker unavailable"})`);
	imageReady = true;
}

let seq = 0;

export function runInSandbox(
	spec: SandboxSpec,
	argv: string[],
	opts: { cwd?: string; stdin?: string | Buffer; signal?: AbortSignal; timeoutMs?: number; onData?: (d: Buffer) => void; network?: boolean; memory?: string } = {},
): Promise<RunResult> {
	ensureImage();
	const cwd = opts.cwd && insideSandbox(spec, opts.cwd) ? opts.cwd : spec.workspace;
	const name = `pi-micro-${process.pid}-${Date.now().toString(36)}-${++seq}`;
	const child = spawn("docker", dockerArgs(spec, name, cwd, argv, opts.stdin !== undefined, opts.network, offlineSelection(spec.workspace), opts.memory), { stdio: ["pipe", "pipe", "pipe"] });
	const out: Buffer[] = [];
	let err = "";
	let killed = false;
	const kill = () => {
		if (killed) return;
		killed = true;
		spawn("docker", ["kill", name], { stdio: "ignore" }); // killing the client would leave the container running
	};
	const timer = opts.timeoutMs ? setTimeout(kill, opts.timeoutMs) : undefined;
	opts.signal?.addEventListener("abort", kill, { once: true });
	child.stdout.on("data", (d: Buffer) => {
		out.push(d);
		opts.onData?.(d);
	});
	child.stderr.on("data", (d: Buffer) => {
		err += d.toString();
		opts.onData?.(d);
	});
	child.stdin.end(opts.stdin ?? "");
	return new Promise((resolve) => {
		child.on("close", (code) => {
			if (timer) clearTimeout(timer);
			opts.signal?.removeEventListener("abort", kill);
			resolve({ code: killed ? null : code, stdout: Buffer.concat(out), stderr: err.trim() });
		});
		child.on("error", (e) => resolve({ code: 127, stdout: Buffer.alloc(0), stderr: `docker: ${e.message}` }));
	});
}

async function must(spec: SandboxSpec, argv: string[], stdin?: string): Promise<Buffer> {
	const r = await runInSandbox(spec, argv, { stdin });
	if (r.code !== 0) throw new Error(r.stderr.replace(/^.*?: /, "") || `sandbox command failed (${r.code})`);
	return r.stdout;
}

/** Seconds a command may run: the model's own timeout, else 10 minutes, so a test that waits forever cannot eat the session. */
export function bashLimit(timeout?: number): number {
	return timeout && timeout > 0 ? timeout : 600;
}

const toldMarkers = new Set<string>();

/** pi tool operations that execute inside the sandbox. */
export function sandboxOps(spec: SandboxSpec) {
	return {
		read: {
			readFile: (p: string) => must(spec, ["cat", "--", p]),
			access: async (p: string) => void (await must(spec, ["test", "-r", p]).catch(() => Promise.reject(new Error(`not readable in the sandbox: ${p}`)))),
		},
		write: {
			writeFile: async (p: string, content: string) => void (await must(spec, ["sh", "-c", 'cat > "$1"', "_", p], content)),
			mkdir: async (d: string) => void (await must(spec, ["mkdir", "-p", "--", d])),
		},
		edit: {
			readFile: (p: string) => must(spec, ["cat", "--", p]),
			writeFile: async (p: string, content: string) => void (await must(spec, ["sh", "-c", 'cat > "$1"', "_", p], content)),
			access: async (p: string) =>
				void (await must(spec, ["sh", "-c", 'test -r "$1" && test -w "$1"', "_", p]).catch(() =>
					Promise.reject(new Error(`not editable in the sandbox (only the workspace is writable): ${p}`)),
				)),
		},
		bash: {
			exec: async (command: string, cwd: string, o: { onData: (d: Buffer) => void; signal?: AbortSignal; timeout?: number }) => {
				const limit = bashLimit(o.timeout);
				const r = await runInSandbox(spec, ["bash", "-c", command], { cwd, signal: o.signal, timeoutMs: limit * 1000, onData: o.onData });
				const markers = /\bpy\.?test\b/.test(command) ? serviceMarkers(spec.workspace) : [];
				if (markers.length && !toldMarkers.has(spec.workspace)) {
					toldMarkers.add(spec.workspace);
					o.onData(Buffer.from(`\n[pi-micro] Tests marked ${markers.join(", ")} need outside services, and this machine has no network: every test run here leaves them out (pytest counts them as deselected).\n`));
				}
				if (r.code === null && !o.signal?.aborted) {
					// pi says "Command timed out" only for this error: a bare null exit code reads as success, partial output and all.
					o.onData(Buffer.from(`\n[pi-micro] No end after ${limit} s: something waits forever (a server or cloud service that never answers, a blocking read, an endless loop), or the run is very large. Run fewer tests at once (one file, or -k NAME); with pytest, -o faulthandler_timeout=60 shows where it is stuck. Give a longer timeout only if it is merely slow.\n`));
					throw new Error(`timeout:${limit}`);
				}
				return { exitCode: r.code };
			},
		},
	};
}
