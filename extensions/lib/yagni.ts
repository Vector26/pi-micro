/**
 * YAGNI, measured: at REVIEW the harness lists what the work added that nothing asked for, so
 * "keep it minimal" is a fact to answer, not a rule to remember.
 *   - dependency manifests changed since the session started (requirements.txt, package.json, ...)
 *   - Python imports that are neither the standard library nor the project's own modules
 *   - Python functions, classes and methods that nothing refers to
 *   - Python files that nothing imports and that are not run directly
 * The Python part runs in the sandbox (python3 + ast, read-only, no code from the project runs).
 * Fails open: any error means no findings.
 */
import { readFileSync } from "node:fs";
import type { Exec } from "./checkpoint.ts";
import { workspaceFile } from "./sandbox.ts";

export const MANIFESTS = ["requirements.txt", "requirements-dev.txt", "pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "package.json", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "Gemfile", "composer.json"];

/** Manifest contents at session start (absent files map to null). */
export function readManifests(ws: string): Map<string, string | null> {
	const out = new Map<string, string | null>();
	for (const m of MANIFESTS) {
		const f = workspaceFile(ws, m);
		out.set(m, f ? readFileSync(f, "utf8") : null);
	}
	return out;
}

/** Lines added to dependency manifests since `before`. */
export function manifestChanges(before: Map<string, string | null>, now: Map<string, string | null>): string[] {
	const out: string[] = [];
	for (const [name, text] of now) {
		const old = before.get(name) ?? null;
		if (text === null || text === old) continue;
		const had = new Set((old ?? "").split("\n").map((l) => l.trim()));
		const added = text.split("\n").map((l) => l.trim()).filter((l) => l && !had.has(l) && !/^[{}[\],]*$/.test(l));
		if (added.length) out.push(`${name}${old === null ? " (new file)" : ""}: + ${added.slice(0, 4).join(" | ").slice(0, 200)}`);
	}
	return out;
}

const PY = String.raw`
import ast, json, os, sys
root = sys.argv[1]
SKIP = {"node_modules", "__pycache__", "venv", ".venv", "dist", "build", "target", "site-packages"}
files = []
for d, dirs, fs in os.walk(root):
    dirs[:] = [x for x in dirs if x not in SKIP and not x.startswith(".")]
    files += [os.path.join(d, f) for f in fs if f.endswith(".py")]
def rel(p): return os.path.relpath(p, root)
def is_test(r):
    b = os.path.basename(r)
    return b.startswith("test_") or b.endswith("_test.py") or b == "conftest.py" or ("tests" in r.split(os.sep)[:-1])
local = set()
for p in files:
    parts = rel(p).split(os.sep)
    local.update(x[:-3] if x.endswith(".py") else x for x in parts)
std = set(getattr(sys, "stdlib_module_names", ())) | set(sys.builtin_module_names) | {"__future__"}
trees = {}
for p in files:
    try:
        trees[p] = ast.parse(open(p, encoding="utf-8", errors="replace").read(), p)
    except (SyntaxError, ValueError):
        pass
third, refs, strings, imported = [], set(), set(), set()
for p, t in trees.items():
    for n in ast.walk(t):
        if isinstance(n, ast.Import):
            for a in n.names:
                imported.update(a.name.split("."))
                top = a.name.split(".")[0]
                if top not in std and top not in local: third.append((top, rel(p), n.lineno))
        elif isinstance(n, ast.ImportFrom):
            if n.module: imported.update(n.module.split("."))
            for a in n.names: refs.add(a.name); imported.add(a.name)
            top = (n.module or "").split(".")[0]
            if n.level == 0 and top and top not in std and top not in local: third.append((top, rel(p), n.lineno))
        elif isinstance(n, ast.Name): refs.add(n.id)
        elif isinstance(n, ast.Attribute): refs.add(n.attr)
        elif isinstance(n, ast.Constant) and isinstance(n.value, str): strings.add(n.value)
prefixes = [s for s in strings if 2 <= len(s) <= 12 and s.endswith("_") and s.replace("_", "").isalnum()]
def used(name):
    return name in refs or name in strings or any(name.startswith(s) for s in prefixes)
def skip(name):
    return name.startswith("__") or name.startswith("test") or name in ("main", "setUp", "tearDown")
PLAIN = {"staticmethod", "classmethod", "property"}
def decorated(n):
    for d in n.decorator_list:
        x = d.func if isinstance(d, ast.Call) else d
        if not (isinstance(x, ast.Name) and x.id in PLAIN): return True
    return False
local_classes = {n.name for t in trees.values() for n in ast.walk(t) if isinstance(n, ast.ClassDef)}
unused = []
for p, t in trees.items():
    r = rel(p)
    if is_test(r): continue
    for n in t.body:
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and not skip(n.name) and not decorated(n) and not used(n.name):
            unused.append(("class" if isinstance(n, ast.ClassDef) else "function", n.name, r, n.lineno))
        if isinstance(n, ast.ClassDef):
            external_base = any(not (isinstance(b, ast.Name) and (b.id in local_classes or b.id == "object")) for b in n.bases)
            if external_base: continue  # methods may be called by the framework they extend
            for m in n.body:
                if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef)) and not skip(m.name) and not decorated(m) and not used(m.name):
                    unused.append(("method", f"{n.name}.{m.name}", r, m.lineno))
orphans = []
check = sys.argv[2] if len(sys.argv) > 2 else ""
for p, t in trees.items():
    r = rel(p)
    b = os.path.basename(r)
    stem = b[:-3]
    if is_test(r) or b in ("__init__.py", "__main__.py", "setup.py", "conftest.py") or b in check: continue
    if stem in imported: continue
    # A script does something at top level (a call, a loop, an if __name__ block): it is run, not imported.
    if any(isinstance(n, (ast.Expr, ast.If, ast.For, ast.While, ast.With, ast.Try)) and not (isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant)) for n in t.body): continue
    orphans.append(r)
seen = set()
third = [x for x in third if not (x[0] in seen or seen.add(x[0]))]
print(json.dumps({"third_party": third[:6], "unused": unused[:8], "orphans": orphans[:6]}))
`;

/** The harness's findings, one line each (empty: nothing to question). */
export async function audit(exec: Exec, ws: string, before: Map<string, string | null>, check = ""): Promise<string[]> {
	const out = manifestChanges(before, readManifests(ws));
	try {
		const r = await exec(["python3", "-I", "-c", PY, ws, check], ws, { timeoutMs: 60_000 });
		if (r.code === 0) {
			const f = JSON.parse(r.stdout.toString("utf8")) as {
				third_party: [string, string, number][];
				unused: [string, string, string, number][];
				orphans: string[];
			};
			for (const [mod, file, line] of f.third_party) out.push(`new dependency: ${mod} (${file}:${line})`);
			for (const [kind, name, file, line] of f.unused) out.push(`never used: ${kind} ${name} (${file}:${line})`);
			for (const file of f.orphans) out.push(`never imported or run: ${file}`);
		}
	} catch {
		/* fail open */
	}
	return out;
}

/** The REVIEW block, or "" when there is nothing to question. */
export function auditBlock(findings: string[]): string {
	if (!findings.length) return "";
	return `\n[pi-micro YAGNI] Measured by the harness. Not asked for? Remove it, or say in one line why it stays:\n${findings.map((f) => `- ${f}`).join("\n")}`;
}
