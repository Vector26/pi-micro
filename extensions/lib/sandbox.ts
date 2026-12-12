/**
 * Physical isolation for everything the model does. read/write/edit/bash run as one-shot
 * Docker containers built only from read-only host mounts (/usr, a few /etc files, the user
 * Python packages) plus the workspace, the only writable path. On macOS the host's binaries
 * cannot run in Docker's Linux VM, so the system comes from a pinned Debian image instead,
 * and only the workspace is mounted. Either way:
 *   no network, own PID namespace, no capabilities, no-new-privileges (no sudo),
 *   uid 1000 without supplementary groups (no docker socket), /home hidden, /tmp private,
 *   memory/CPU/process limits, and no host environment variables.
 * Fails closed: if Docker is unavailable the tools error; nothing ever runs on the host.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

/** Debian with Python 3.12, pinned by digest (multi-arch index). The image tag follows from the recipe. */
const MAC_BASE = "python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64";

/**
 * The sandbox image for this host. Linux: an empty skeleton, the host's /usr is mounted in, nothing
 * is pulled. macOS: the host's /usr holds Mach-O binaries, so the image brings its own Linux system.
 */
export function sandboxImage(platform: NodeJS.Platform = process.platform): { tag: string; dockerfile: string | null } {
	if (platform !== "darwin") return { tag: "pi-micro-sandbox:1", dockerfile: null };
	const dockerfile = [
		`FROM ${MAC_BASE}`,
		"RUN apt-get update && apt-get install -y --no-install-recommends git file patch && rm -rf /var/lib/apt/lists/*",
		"RUN pip install --no-cache-dir --root-user-action=ignore pytest==9.2.0",
	].join("\n");
	// A changed recipe gets a new tag, so a Mac never keeps running an image built from an old one.
	return { tag: `pi-micro-sandbox:1-debian-${createHash("sha256").update(dockerfile).digest("hex").slice(0, 12)}`, dockerfile };
}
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

/** The docker argv for one sandboxed command. Pure: everything is decided here, testable. */
export function dockerArgs(
	spec: SandboxSpec,
	name: string,
	cwd: string,
	argv: string[],
	interactive: boolean,
	network = false,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const { uid, gid } = userInfo();
	const image = sandboxImage(platform);
	const mounts: string[] = [];
	if (!image.dockerfile) {
		const pyUser = join(homedir(), ".local/lib/python3.12/site-packages");
		mounts.push("--mount", "type=bind,src=/usr,dst=/usr,readonly");
		for (const f of ETC_FILES) if (existsSync(`/etc/${f}`)) mounts.push("--mount", `type=bind,src=/etc/${f},dst=/etc/${f},readonly`);
		if (existsSync(pyUser)) mounts.push("--mount", `type=bind,src=${pyUser},dst=/opt/pyuser,readonly`);
	}
	mounts.push("--mount", `type=bind,src=${spec.workspace},dst=${spec.workspace}`);
	// Git runs config and hooks on the HOST when the user later uses git here: never let the model write them.
	const ro = [...spec.readOnly, join(spec.workspace, ".git/config"), join(spec.workspace, ".git/hooks")];
	for (const p of ro) if (existsSync(p)) mounts.push("--mount", `type=bind,src=${p},dst=${p},readonly`);
	return [
		"run", "--rm", ...(interactive ? ["-i"] : []), "--name", name,
		// Network only for the harness's own approved git clone (lib/fetch.ts), never for the model's commands.
		"--network", network ? "bridge" : "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--user", `${uid}:${gid}`, "--pids-limit", "256", "--memory", "2g", "--cpus", "4", "--log-driver", "none",
		"--tmpfs", "/tmp:rw,size=512m,mode=1777", "--tmpfs", "/run:rw,size=8m",
		...mounts,
		"-w", cwd,
		"-e", "HOME=/tmp", "-e", "PATH=/usr/local/bin:/usr/bin:/bin", "-e", "LANG=C.UTF-8",
		...(image.dockerfile ? [] : ["-e", "PYTHONPATH=/opt/pyuser"]), "-e", "PYTHONDONTWRITEBYTECODE=1", "-e", "TERM=dumb",
		"-e", "GIT_AUTHOR_NAME=pi-micro", "-e", "GIT_AUTHOR_EMAIL=pi-micro@sandbox", "-e", "GIT_COMMITTER_NAME=pi-micro", "-e", "GIT_COMMITTER_EMAIL=pi-micro@sandbox",
		image.tag, ...argv,
	];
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
		ws = realpathSync.native(cwd); // the on-disk letter case: macOS file systems ignore case
	} catch {
		return `${cwd} does not exist`;
	}
	const contains = (outer: string, inner: string) => inner === outer || inner.startsWith(`${outer.replace(/\/$/, "")}/`);
	if (ws === "/") return "it is the filesystem root";
	if (contains(ws, home)) return "it is your home folder (or contains it)";
	if (/^\/(etc|usr|bin|sbin|lib\w*|boot|var|proc|sys|dev|run|snap|opt|root|srv)(\/|$)/.test(ws)) return "it is a system folder";
	// macOS: /etc and /var resolve to /private/...; only /private/tmp and the per-user temp folders in /private/var/folders are allowed.
	if (/^\/(System|Library|Applications|cores|\.vol)(\/|$)|^\/Volumes$|^\/private(?!\/tmp(\/|$)|\/var\/folders\/)(\/|$)/.test(ws)) return "it is a system folder";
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

/**
 * Build the image locally if missing. Linux: a skeleton (empty dirs + /bin,/lib symlinks into /usr),
 * no download. macOS: from the pinned Dockerfile, a one-time download of the base image.
 */
export function ensureImage(): void {
	if (imageReady) return;
	const { tag, dockerfile } = sandboxImage();
	if (spawnSync("docker", ["image", "inspect", tag], { stdio: "ignore" }).status === 0) {
		imageReady = true;
		return;
	}
	if (dockerfile) {
		// One-time download of the base image; the timeout stops a stalled pull.
		const b = spawnSync("docker", ["build", "-q", "-t", tag, "-"], { input: dockerfile, maxBuffer: 16 << 20, timeout: 15 * 60_000 });
		if (b.status !== 0) throw new Error(`pi-micro sandbox: cannot build image (${b.stderr?.toString().trim().split("\n").slice(-3).join(" ") || b.error?.message || "docker unavailable"})`);
		imageReady = true;
		return;
	}
	const root = mkdtempSync(join(tmpdir(), "pi-micro-rootfs-"));
	for (const d of ["usr", "etc", "tmp", "proc", "sys", "dev", "run", "home", "opt", "var/tmp", "mnt"]) mkdirSync(join(root, d), { recursive: true });
	for (const [link, target] of [["bin", "usr/bin"], ["lib", "usr/lib"], ["lib64", "usr/lib64"], ["sbin", "usr/sbin"]]) symlinkSync(target, join(root, link));
	const tar = spawnSync("tar", ["-C", root, "-c", "."], { maxBuffer: 1 << 20 });
	const imp = spawnSync("docker", ["import", "-m", "pi-micro sandbox skeleton", "-", tag], { input: tar.stdout });
	if (imp.status !== 0) throw new Error(`pi-micro sandbox: cannot build image (${imp.stderr?.toString().trim() || imp.error?.message || "docker unavailable"})`);
	imageReady = true;
}

let seq = 0;

export function runInSandbox(
	spec: SandboxSpec,
	argv: string[],
	opts: { cwd?: string; stdin?: string | Buffer; signal?: AbortSignal; timeoutMs?: number; onData?: (d: Buffer) => void; network?: boolean } = {},
): Promise<RunResult> {
	ensureImage();
	const cwd = opts.cwd && insideSandbox(spec, opts.cwd) ? opts.cwd : spec.workspace;
	const name = `pi-micro-${process.pid}-${Date.now().toString(36)}-${++seq}`;
	const child = spawn("docker", dockerArgs(spec, name, cwd, argv, opts.stdin !== undefined, opts.network), { stdio: ["pipe", "pipe", "pipe"] });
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
				const r = await runInSandbox(spec, ["bash", "-c", command], {
					cwd,
					signal: o.signal,
					timeoutMs: o.timeout ? o.timeout * 1000 : undefined,
					onData: o.onData,
				});
				return { exitCode: r.code };
			},
		},
	};
}
