/**
 * Where a failure happens, read off the error output by code: the stack frames that point into this project
 * (Python, pytest, Java, JavaScript/TypeScript, Go, Rust), innermost first, each with its source line. And
 * failures that come from the environment rather than the code (a declared package not installed, a missing
 * command, no network), so a small model does not "fix" the code for them.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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

/** Where a top-level Python module is this project's own code (pkg/, src/pkg/, pkg.py, src/pkg.py), or null. */
function ownModule(ws: string, top: string): string | null {
	for (const rel of [top, `src/${top}`]) {
		try {
			const dir = join(ws, rel);
			if (statSync(dir).isDirectory() && readdirSync(dir).some((f) => f.endsWith(".py"))) return `${rel}/`;
		} catch {
			/* not there */
		}
	}
	for (const rel of [`${top}.py`, `src/${top}.py`]) if (existsSync(join(ws, rel))) return rel;
	return null;
}

/**
 * The check cannot import the project's own package: how the command runs, not the code nor the environment. Seen live
 * (iceberg-4748): `python tests/table/test_x.py` failed with «No module named 'pyiceberg'» while pyiceberg/ was right there;
 * the harness called it a missing dependency and rolled correct code back. Only the package itself (not a submodule the
 * code imports, which may be a real mistake). What to tell the model, or null.
 */
export function importProblem(output: string, ws: string): string | null {
	const missing = /ModuleNotFoundError: No module named '([\w]+)'/.exec(output);
	const own = missing ? ownModule(ws, missing[1]) : null;
	if (!missing || !own) return null;
	return (
		`Python cannot import «${missing[1]}», which is this project's own code (${own}): the command runs a file as a plain script, ` +
		"so Python looks for modules next to that file instead of in the project folder. Run tests through pytest from the project folder " +
		"(`python -m pytest -q <test file>`; call brief again to change the check). Do not change the code or add sys.path lines to the tests for this"
	);
}

/** The failure is the environment's, not the code's: what is missing, or null. */
export function envProblem(output: string, ws: string): string | null {
	const missing = /ModuleNotFoundError: No module named '([\w.]+)'/.exec(output);
	if (missing) {
		const top = missing[1].split(".")[0];
		if (!ownModule(ws, top) && declaredPackages(ws).has(top.toLowerCase().replace(/_/g, "-"))) return `the Python package «${top}» is listed as a dependency but is not installed here`;
	}
	// In the shell's own words (bash, dash, busybox, zsh, a #!/usr/bin/env line): an application's "Error: not found" is none.
	const cmd =
		/(?:^|\n)(?:\S+: )?(?:line \d+: )?([\w.+-]+): command not found[ \t]*(?:\r?\n|$)/.exec(output) ??
		/(?:^|\n)\S*: \d+: ([\w.+-]+): not found/.exec(output) ??
		/(?:^|\n)(?:\S*\/)?(?:ba|da|z|k)?sh: ([\w.+-]+): not found/.exec(output) ??
		/(?:^|\n)\S*sh: command not found: ([\w.+-]+)/.exec(output) ??
		/(?:^|\n)(?:\S*\/)?env: '?([\w.+-]+)'?: No such file or directory/.exec(output);
	if (cmd) return `the command «${cmd[1]}» is not installed here`;
	if (/Could not (?:resolve dependencies|transfer artifact)|Temporary failure in name resolution|Name or service not known|Network is unreachable|getaddrinfo E(?:NOTFOUND|AI_AGAIN)/.test(output)) {
		return "the tests need the network (or something to download), and this sandbox has none";
	}
	return null;
}

/** Whether the project's test settings turn warnings into errors (pytest `filterwarnings = error` or `-W error`). */
function warningsAreErrors(ws: string, command = ""): boolean {
	if (/(?:^|\s)-W\s*error\b/.test(command)) return true;
	for (const name of ["pyproject.toml", "pytest.ini", "setup.cfg", "tox.ini"]) {
		const f = workspaceFile(ws, name);
		if (!f) continue;
		try {
			const text = readFileSync(f, "utf8");
			if (/filterwarnings\s*=\s*\[?\s*(?:#[^\n]*\n\s*)*["']?error\b/.test(text) || /addopts[^\n]*-W\s*error\b/.test(text)) return true;
		} catch {
			/* unreadable: not known */
		}
	}
	return false;
}

/**
 * A test that fails on a warning the project's settings turn into an error, raised from code this work did not change:
 * the environment's, not the change's. Seen live (iceberg-4355): pyiceberg warns "Falling back to pure Python Avro
 * decoder, missing Cython implementation" whenever the compiled decoder is absent; with filterwarnings = error every
 * test that read a manifest failed, the model kept changing correct code for 30 minutes and was rolled back twice.
 * Returns what to tell the model, or null.
 */
export function warningAsError(output: string, ws: string, changed: string[] = [], command = ""): { warning: string; text: string } | null {
	const e = /^E\s+(\w*Warning): (.+)$/m.exec(output);
	if (!e || !warningsAreErrors(ws, command)) return null;
	const at = new RegExp(`^([^\\s:]+\\.\\w+):(\\d+): ${e[1]}$`, "m").exec(output);
	const where = at ? at[1].replace(/^\.\//, "") : "";
	if (where && changed.some((c) => c === where || c.endsWith(`/${where}`))) return null; // its own change warns: a real problem
	const message = e[2].trim();
	return {
		warning: message,
		text: `«${e[1]}: ${message.slice(0, 160)}»${at ? ` (raised at ${where}:${at[2]}, which this work did not change)` : ""}; the project's test settings turn every warning into an error`,
	};
}
