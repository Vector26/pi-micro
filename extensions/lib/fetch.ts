/**
 * The one way through the sandbox's no-network rule: a `git clone` that the user approves (or, in
 * a headless run, a host the user listed in PI_MICRO_CLONE_HOSTS). The model supplies only a URL
 * and a folder name, both validated here; the harness runs git with a fixed command line in a
 * sandbox container that has network but can write only the workspace. Nothing from the
 * repository is run: https only (no ssh, file:// or ext:: transports), no submodules, no hooks.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, normalize } from "node:path";

const URL_RE = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63})(?::\d{1,5})?\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?$/i;
const DIR_RE = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

export interface CloneRequest {
	url: string;
	host: string;
	/** Destination relative to the workspace; "." = the (empty) workspace itself. */
	rel: string;
	dest: string;
}

/** A validated request, or why the URL or folder is refused. */
export function cloneRequest(url: string, dir: string | undefined, ws: string): CloneRequest | string {
	const u = String(url ?? "").trim();
	const m = u.length <= 300 ? URL_RE.exec(u) : null;
	if (!m || u.includes("..")) return "the URL must be a plain https:// address of a repository (https://host/owner/repo), without user name, query or '..'";
	const name = u.replace(/\/$/, "").split("/").pop()!.replace(/\.git$/, "");
	const rel = normalize(String(dir ?? "").trim() || name).replace(/\/$/, "");
	if (!DIR_RE.test(rel) || rel.split("/").includes("..") || rel.startsWith("/")) return `the folder "${dir}" must be a relative path inside the project`;
	const dest = rel === "." ? ws : join(ws, rel);
	if (rel === ".") {
		if (readdirSync(ws).length > 0) return "the project folder is not empty: name a new sub-folder with dir";
	} else if (existsSync(dest)) {
		return `${rel} already exists: name a new folder with dir`;
	}
	return { url: u, host: m[1].toLowerCase(), rel, dest };
}

/** The fixed git command line. */
export function cloneArgv(r: CloneRequest): string[] {
	return [
		"git",
		"-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
		"-c", "core.hooksPath=/dev/null", "-c", "transfer.fsckObjects=true",
		"clone", "--depth", "1", "--no-recurse-submodules", "--single-branch", "--quiet",
		"--", r.url, r.dest,
	];
}

/** Hosts a headless run may clone from without a user: PI_MICRO_CLONE_HOSTS=github.com,gitlab.com */
export function headlessAllowed(host: string, env = process.env.PI_MICRO_CLONE_HOSTS ?? ""): boolean {
	return env.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean).includes(host);
}

/** The approval card. */
export function cloneCard(r: CloneRequest, reason: string): string {
	return [
		"pi-micro wants to DOWNLOAD a repository: the only network access the sandbox allows.",
		"",
		`URL      ${r.url}`,
		`HOST     ${r.host}`,
		`INTO     ${r.rel === "." ? "this folder (it is empty)" : `./${r.rel} (new folder)`}`,
		"HOW      git clone --depth 1 in a sandbox container with network; only the project folder is writable;",
		"         https only, no submodules, nothing from the repository is run",
		"WHY (the model's words)",
		`  ${reason || "(none given)"}`,
	].join("\n");
}
