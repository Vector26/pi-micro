/**
 * Anti-hallucination, measured: what the model NAMES is checked against what exists, by code, never by asking it.
 *
 *   refs      after a Python change, every module, imported name and `module.attr` the change introduces is
 *             resolved by importing it in the sandbox (the project's .venv when there is one). Names that do not
 *             exist are reported with the closest real ones. Problems the file already had are not blamed on the change.
 *   citations file:line, file paths and test names in a reply (the REVIEW answer) or in a fresh-context answer
 *             (scout) must exist in the workspace; URLs in a research answer must be among the pages it was given.
 * Fails open: anything that cannot be checked is not reported.
 */
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Exec } from "./checkpoint.ts";
import { isTestPath } from "./flow.ts";
import { workspaceFile } from "./sandbox.ts";

// argv: file, workspace, before-text (may be empty). Prints a JSON list of problems the after-text has and the
// before-text did not. Imports run in the sandbox: no network, only the workspace writable.
const PY = String.raw`
import ast, difflib, importlib, importlib.util, json, os, sys
path, ws, before = sys.argv[1], sys.argv[2], sys.argv[3]
tests = len(sys.argv) > 4 and sys.argv[4] == "1"
sys.path[:0] = [ws, os.path.dirname(path)]
root = os.path.realpath(ws) + os.sep
def own(mod):
    # The project's own code (not its .venv): a test written first may name what is not written yet.
    f = os.path.realpath(getattr(mod, "__file__", None) or "")
    return f.startswith(root) and "site-packages" not in f and "/.venv/" not in f
def unwritten(name):
    top = name.split(".")[0]
    return top not in sys.stdlib_module_names and importlib.util.find_spec(top) is None
def package_of(p):
    rel = os.path.relpath(os.path.dirname(p), ws)
    return "" if rel == "." else rel.replace(os.sep, ".")
def problems(src):
    try:
        tree = ast.parse(src)
    except SyntaxError:
        return set()
    out, mods = set(), {}
    def load(name):
        try:
            return importlib.import_module(name), None
        except ModuleNotFoundError as e:
            if tests and unwritten(e.name or name): return None, None
            return None, f"no module named {e.name}"
        except Exception:
            return None, ""  # it exists but fails to import: not a naming problem
    def near(name, options):
        m = difflib.get_close_matches(name, [o for o in options if not o.startswith("__")], n=2, cutoff=0.75)
        return f" (did you mean {' or '.join(m)}?)" if m else ""
    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            for a in n.names:
                mod, err = load(a.name)
                if err: out.add(f"line {n.lineno}: import {a.name}: {err}")
                elif mod is not None: mods[a.asname or a.name.split(".")[0]] = mod if a.asname else importlib.import_module(a.name.split(".")[0])
        elif isinstance(n, ast.ImportFrom):
            base = n.module or ""
            if n.level:
                pkg = package_of(path).split(".")
                pkg = pkg[: len(pkg) - (n.level - 1)] if n.level > 1 else pkg
                base = ".".join([p for p in pkg if p] + ([n.module] if n.module else []))
            mod, err = load(base) if base else (None, None)
            if err:
                out.add(f"line {n.lineno}: from {n.module or '.'} import ...: {err}")
                continue
            if mod is None or (tests and own(mod)): continue
            for a in n.names:
                if a.name == "*": continue
                if hasattr(mod, a.name):
                    v = getattr(mod, a.name)
                    if type(v).__name__ == "module": mods[a.asname or a.name] = v
                    continue
                sub, _ = load(f"{base}.{a.name}")
                if sub is not None:
                    mods[a.asname or a.name] = sub
                    continue
                out.add(f"line {n.lineno}: from {n.module or '.'} import {a.name}: {base} has no {a.name}{near(a.name, dir(mod))}")
    inner = {id(n.value) for n in ast.walk(tree) if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Attribute)}
    for n in ast.walk(tree):
        # Outermost attribute chains on an imported module: a.b.c resolved one step at a time, while each step is a module.
        if not isinstance(n, ast.Attribute) or id(n) in inner:
            continue
        parts, x = [], n
        while isinstance(x, ast.Attribute):
            parts.insert(0, x.attr)
            x = x.value
        if not isinstance(x, ast.Name) or x.id not in mods:
            continue
        obj, shown = mods[x.id], x.id
        for attr in parts:
            if type(obj).__name__ != "module" or (tests and own(obj)):
                break
            if hasattr(obj, attr):
                obj, shown = getattr(obj, attr), f"{shown}.{attr}"
                continue
            try:
                obj, shown = importlib.import_module(f"{obj.__name__}.{attr}"), f"{shown}.{attr}"
                continue
            except Exception:
                out.add(f"line {n.lineno}: {shown}.{attr}: {obj.__name__} has no {attr}{near(attr, dir(obj))}")
                break
    return out
def strip(p): return p.split(": ", 1)[1] if ": " in p else p
after = open(path, encoding="utf-8").read()
old = {strip(p) for p in problems(before)} if before else set()
print(json.dumps(sorted((p for p in problems(after) if strip(p) not in old), key=lambda s: int(s.split()[1].rstrip(":")) if s.startswith("line ") else 0)[:8]))
`;

/** Names a Python change introduced that do not exist, one line each ([] when all resolve or nothing could be checked). */
/** tests: the file is a test, so the project's own names it uses may not be written yet (tests first); others still count. */
export async function missingRefs(exec: Exec, ws: string, file: string, before: string, tests = false): Promise<string[]> {
	if (!file.endsWith(".py") || before.length > 200_000) return [];
	const venv = existsSync(join(ws, ".venv/bin/python"));
	const args = [file, ws, before, tests ? "1" : "0"];
	const argv = venv ? ["env", "-u", "PYTHONPATH", join(ws, ".venv/bin/python"), "-I", "-c", PY, ...args] : ["python3", "-I", "-c", PY, ...args];
	try {
		const r = await exec(argv, ws, { timeoutMs: 30_000 });
		if (r.code !== 0) return [];
		const out = JSON.parse(r.stdout.toString("utf8").trim().split("\n").pop() ?? "[]");
		return Array.isArray(out) ? out.map(String) : [];
	} catch {
		return [];
	}
}

export function refsNote(path: string, problems: string[]): string {
	return (
		`[pi-micro claims] ${path} uses names that do not exist (the harness imported them in the sandbox):\n${problems.map((p) => `- ${p}`).join("\n")}\n` +
		"Use names that exist: read the module, or call scout, before guessing an API."
	);
}

const SKIP = new Set(["node_modules", ".git", "__pycache__", ".venv", "venv", ".m2repo", "target", "dist", "build", ".pytest_cache"]);

/** Text of the workspace's test files (depth- and size-limited), for checking cited test names. */
export function testCorpus(ws: string, check = "", depth = 6, rel = "", budget = { bytes: 8_000_000 }): string {
	let out = "";
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(join(ws, rel), { withFileTypes: true });
	} catch {
		return "";
	}
	for (const e of entries) {
		if (SKIP.has(e.name) || budget.bytes <= 0) continue;
		const p = rel ? `${rel}/${e.name}` : e.name;
		if (e.isDirectory() && depth > 0) out += testCorpus(ws, check, depth - 1, p, budget);
		else if (e.isFile() && isTestPath(p, check)) {
			try {
				const size = statSync(join(ws, p)).size;
				if (size > 2_000_000) continue;
				budget.bytes -= size;
				out += `\n${readFileSync(join(ws, p), "utf8")}`;
			} catch {
				/* unreadable: skipped */
			}
		}
	}
	return out;
}

const PATH_RE = /(?<![\w./-])((?:[\w.-]+\/)*[\w.-]+\.(?:py|java|js|ts|go|rs|rb|kt|c|h|cpp|sh))(?::(\d+))?(?:::(\w+))?/g;
/** A test function's name, not a file name (tests/test_calc.py, test_calc.py). */
const TEST_RE = /(?<![\w/.])(test_\w{3,}|test[A-Z]\w{3,})\b(?!\.\w)/g;

/** Test function names a text mentions (test_x, testX). */
export function testNames(text: string): string[] {
	return [...new Set([...text.matchAll(TEST_RE)].map((m) => m[1]))];
}

/** The test names a text cites that one of `sources` defines (`def test_x(`, `void testX(`, `test_x(`). */
export function testsDefined(text: string, sources: string[]): string[] {
	return testNames(text).filter((n) => sources.some((src) => new RegExp(`\\b${n}\\s*\\(`).test(src)));
}

/**
 * What a reply cites that does not exist: missing files, lines past a file's end, test names found in no test file.
 * Bare file names are looked up anywhere in the workspace only when they contain no slash.
 */
export function badCitations(ws: string, text: string, check = ""): string[] {
	const out = new Set<string>();
	const prose = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
	for (const m of prose.matchAll(PATH_RE)) {
		const [, path, line, testName] = m;
		const file = workspaceFile(ws, path);
		if (!file) {
			if (path.includes("/")) out.add(`${path} does not exist`);
			continue;
		}
		if (line) {
			const n = readFileSync(file, "utf8").split("\n").length;
			if (Number(line) > n) out.add(`${path}:${line} is past the end of the file (${n} lines)`);
		}
		if (testName && !readFileSync(file, "utf8").includes(testName)) out.add(`${path} has no ${testName}`);
	}
	const names = [...new Set([...prose.matchAll(TEST_RE)].map((m) => m[1]))];
	if (names.length) {
		const corpus = testCorpus(ws, check);
		for (const n of names) if (corpus && !corpus.includes(n)) out.add(`no test file contains ${n}`);
	}
	return [...out].slice(0, 8);
}

/** URLs in an answer that are not among its sources. */
export function unsourcedUrls(answer: string, sources: string[]): string[] {
	const norm = (u: string) => u.replace(/[).,;\]]+$/, "").replace(/\/$/, "");
	const known = new Set(sources.map(norm));
	return [...new Set([...answer.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map((m) => norm(m[0])))].filter((u) => !known.has(u));
}

// ---------------------------------------------------------------- shown output

export interface ShownRun {
	cmd: string;
	/** The lines the answer shows under the command (may be empty: a command that only changes state). */
	out: string[];
}

const SHOWN_CMD = /^(?:python3?|node|java|ruby|php|bash|sh|\.\/)(?:\s|\S*\s|$)/;
const MAX_SHOWN = 6;

/** `$ command` lines in an answer's code blocks, in order, each with the output shown under it. */
export function shownRuns(text: string): ShownRun[] {
	const runs: ShownRun[] = [];
	for (const block of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
		let cur: ShownRun | null = null;
		for (const line of block[1].split("\n")) {
			const cmd = /^\s*\$\s+(.+?)\s*$/.exec(line)?.[1];
			if (cmd) {
				cur = { cmd, out: [] };
				runs.push(cur);
			} else if (cur && line.trim() && !line.trim().startsWith("#")) cur.out.push(line.trim());
		}
	}
	// Only plain program runs are replayed: no pipes, redirects, chains or substitutions.
	return runs.filter((r) => SHOWN_CMD.test(r.cmd) && !/[|;&<>`$]/.test(r.cmd)).slice(0, MAX_SHOWN);
}

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Output an answer shows that the program does not print. The commands are replayed in order in the sandbox, on a
 * throwaway copy of the workspace (a shown `add milk` must not change the user's list). Fails open.
 */
export async function wrongOutputs(exec: Exec, ws: string, runs: ShownRun[]): Promise<string[]> {
	if (!runs.some((r) => r.out.length)) return [];
	const copy = mkdtempSync(join(tmpdir(), "pi-micro-shown-"));
	const out: string[] = [];
	try {
		cpSync(ws, copy, { recursive: true, filter: (src) => ![".git", "__pycache__", ".pytest_cache"].includes(basename(src)) });
		for (const r of runs) {
			const res = await exec(["bash", "-c", r.cmd], copy, { timeoutMs: 20_000 });
			const got = flat(`${res.stdout.toString("utf8")}\n${res.stderr}`);
			const miss = r.out.find((l) => !/^\.{3}|…$/.test(l) && !got.includes(flat(l)));
			if (miss !== undefined) out.push(`\`${r.cmd}\` prints «${got.slice(0, 160) || "nothing"}», not «${miss.slice(0, 120)}»`);
		}
	} catch {
		return [];
	} finally {
		rmSync(copy, { recursive: true, force: true });
	}
	return out;
}
