/**
 * Where a failure happens, read off the error output by code: the stack frames that point into this project
 * (Python, pytest, Java, JavaScript/TypeScript, Go, Rust), innermost first, each with its source line. And
 * failures that come from the environment rather than the code (a declared package not installed, a missing
 * command, no network), so a small model does not "fix" the code for them.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { workspaceFile } from "./sandbox.ts";

export interface Frame {
	file: string;
	line: number;
	fn?: string;
}

const NOT_OURS = /(^|\/)(\.venv|venv|site-packages|node_modules|\.m2repo|\.maven|\.jdk|target|dist|build)\//;

function ours(ws: string, p: string): string | null {
	const rel = relative(ws, isAbsolute(p) ? p : resolve(ws, p));
	if (!rel || rel.startsWith("..") || NOT_OURS.test(rel)) return null;
	return workspaceFile(ws, rel) ? rel : null;
}

/** The output's stack frames inside the workspace, innermost first, without repeats. */
export function frames(output: string, ws: string): Frame[] {
	const inner: Frame[] = [];
	const add = (f: Frame) => {
		if (!inner.some((x) => x.file === f.file && x.line === f.line)) inner.push(f);
	};
	// Python tracebacks and pytest list the outermost frame first.
	const py: Frame[] = [];
	for (const m of output.matchAll(/File "([^"]+)", line (\d+)(?:, in ([\w<>.]+))?/g)) {
		const f = ours(ws, m[1]);
		if (f) py.push({ file: f, line: Number(m[2]), ...(m[3] ? { fn: m[3] } : {}) });
	}
	for (const m of output.matchAll(/^([\w./-]+\.py):(\d+): (?:in ([\w<>]+)|\w*(?:Error|Exception|Failed)\b)/gm)) {
		const f = ours(ws, m[1]);
		if (f) py.push({ file: f, line: Number(m[2]), ...(m[3] ? { fn: m[3] } : {}) });
	}
	for (const f of py.reverse()) add(f);
	// Java, JavaScript, Go and Rust list the innermost frame first.
	for (const m of output.matchAll(/at ([\w$.]+)\.([\w$<>]+)\(([\w$]+\.(?:java|kt)):(\d+)\)/g)) {
		const pkg = m[1].split(".").slice(0, -1).join("/");
		const name = pkg ? `${pkg}/${m[3]}` : m[3];
		const f = ["src/main/java", "src/test/java", "src", "."].map((root) => ours(ws, join(root, name))).find(Boolean);
		if (f) add({ file: f, line: Number(m[4]), fn: m[2] });
	}
	for (const m of output.matchAll(/at (?:([\w$.<>]+) \()?((?:[A-Za-z]:)?[^\s():]+\.(?:[cm]?[jt]sx?)):(\d+):\d+\)?/g)) {
		const f = ours(ws, m[2]);
		if (f) add({ file: f, line: Number(m[3]), ...(m[1] ? { fn: m[1] } : {}) });
	}
	for (const m of output.matchAll(/^\s*((?:\/|\.\/)?[\w./-]+\.go):(\d+)/gm)) {
		const f = ours(ws, m[1]);
		if (f) add({ file: f, line: Number(m[2]) });
	}
	for (const m of output.matchAll(/(?:-->|panicked at|at) (?:'[^']*', )?([\w./-]+\.rs):(\d+):\d+/g)) {
		const f = ours(ws, m[1]);
		if (f) add({ file: f, line: Number(m[2]) });
	}
	return inner;
}

/** One line for the model: the innermost project frames with their source lines ("" when none). */
export function whereBlock(fs: Frame[], ws: string, max = 3): string {
	if (!fs.length) return "";
	const shown = fs.slice(0, max).map((f) => {
		let src = "";
		try {
			src = readFileSync(join(ws, f.file), "utf8").split("\n")[f.line - 1]?.trim().slice(0, 100) ?? "";
		} catch {
			/* the frame stays, without its line */
		}
		return `${f.file}:${f.line}${f.fn ? ` in ${f.fn}` : ""}${src ? `: ${src}` : ""}`;
	});
	return `WHERE IT FAILS (from the error output, innermost first): ${shown.join(" | ")}`;
}

function declaredPackages(ws: string): Set<string> {
	const out = new Set<string>();
	for (const name of ["requirements.txt", "requirements-dev.txt", "pyproject.toml", "setup.py", "setup.cfg", "Pipfile"]) {
		const f = workspaceFile(ws, name);
		if (!f) continue;
		try {
			for (const m of readFileSync(f, "utf8").matchAll(/(?:^|["'])\s*([A-Za-z][\w.-]*)/gm)) out.add(m[1].toLowerCase().replace(/_/g, "-"));
		} catch {
			/* unreadable: nothing declared */
		}
	}
	return out;
}

/** The failure is the environment's, not the code's: what is missing, or null. */
export function envProblem(output: string, ws: string): string | null {
	const missing = /ModuleNotFoundError: No module named '([\w.]+)'/.exec(output);
	if (missing) {
		const top = missing[1].split(".")[0];
		if (declaredPackages(ws).has(top.toLowerCase().replace(/_/g, "-"))) return `the Python package «${top}» is listed as a dependency but is not installed here`;
	}
	const cmd = /(?:^|\n)(?:[\w/.-]*sh: )?(?:line \d+: |\d+: )?([\w.+-]+): (?:command )?not found/.exec(output);
	if (cmd) return `the command «${cmd[1]}» is not installed here`;
	if (/Could not (?:resolve dependencies|transfer artifact)|Temporary failure in name resolution|Name or service not known|Network is unreachable|getaddrinfo E(?:NOTFOUND|AI_AGAIN)/.test(output)) {
		return "the tests need the network (or something to download), and this sandbox has none";
	}
	return null;
}
