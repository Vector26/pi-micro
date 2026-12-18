/**
 * Blast radius: what a change can affect, read off the code index (lib/index.ts) after every change to code, so a small
 * model knows what it may break before it breaks it. Seen in the benchmark (ab1, iceberg-4304 and -4277): fixes that
 * passed their own test broke three existing tests in another file, which the model never ran.
 * For each definition the change touched:
 *   callers   the call map: exact where the SCIP indexer resolved the name, by name otherwise
 *   tests     the existing tests that reach it, directly or through up to two levels of callers (else the test files
 *             that use its file); the harness runs them before the work counts as done
 *   siblings  the same name defined elsewhere: other implementations that may need the same change
 *   similar   code that does the same by meaning (vectors), for the same reason
 * Pure over the index and the workspace's files.
 */
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { simpleCommands } from "./danger.ts";
import { workspaceFile } from "./sandbox.ts";
import { type Chunk, type CodeIndex, defsOf, enclosing, fileGraph, type Sym, similarCode, usesOf, vectorOf } from "./index.ts";

export interface Touched {
	file: string;
	name: string;
	parent?: string;
	/** function, method, class; "name" for a top-level constant or variable; "removed" for a definition or import the change deleted. */
	kind: string;
	line: number;
	end: number;
	/** An import's name: only its own file can use it. */
	local?: boolean;
}

export interface Site {
	file: string;
	line: number;
	/** The definition the use is in (a test's name for a test file). */
	in: string;
}

export interface Reach {
	/** The tests in the file that reach the change. */
	names: Set<string>;
	/** 0: a test calls it; 1, 2: through that many levels of callers; 3: the file only imports its module. */
	depth: number;
}

export interface Impact {
	t: Touched;
	callers: Site[];
	tests: Map<string, Reach>;
	siblings: string[];
	similar: string[];
}

/** Tests that need services the sandbox does not have (no network): listed, never run by the harness. */
export const SERVICE_TESTS = /(^|\/)(integration|integration_tests|e2e|system|benchmarks?|perf)(\/|$)|(^|\/)(integration_test|test_integration)[^/]*$/i;

export const qualified = (t: { name: string; parent?: string }) => (t.parent ? `${t.parent}.${t.name}` : t.name);

const DEF_HEAD = /^\s*(?:async\s+)?def\s+(\w+)|^\s*class\s+(\w+)|^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)/;
const TOP_NAME = /^(?:export\s+)?(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/;

const PY_IMPORT = /^import\s+(.+)$|^from\s+\S+\s+import\s+\(?([^)#]+)\)?/;
const JAVA_IMPORT = /^import\s+(?:static\s+)?[\w.]+\.(\w+)\s*;/;

/** The names a top-level import line binds: `import a.b` binds a, `from m import x as y` binds y. */
export function importedNames(text: string): string[] {
	const j = JAVA_IMPORT.exec(text);
	if (j) return [j[1]];
	const m = PY_IMPORT.exec(text.replace(/\s+#.*$/, ""));
	if (!m) return [];
	return (m[1] ?? m[2])
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean)
		.map((p) => /\bas\s+(\w+)$/.exec(p)?.[1] ?? (m[1] ? p.split(".")[0] : p))
		.filter((n) => /^\w+$/.test(n));
}

function innermost(syms: Sym[], line: number): Sym | undefined {
	return syms.filter((s) => s.line <= line && s.end >= line).sort((a, b) => a.end - a.line - (b.end - b.line))[0];
}

/**
 * The definitions a diff (`git diff -U0`) touches in code files that are not tests, read off its hunk headers against
 * the current index; also the top-level names it assigns and the definitions it deleted. Innermost definitions only
 * (a method, not its whole class).
 */
export function touched(index: CodeIndex, diff: string, isTest: (p: string) => boolean): Touched[] {
	const out = new Map<string, Touched>();
	let file = "";
	let syms: Sym[] = [];
	let at = 0;
	const removedDefs: [string, string][] = [];
	const imports = new Map<string, { removed: Set<string>; added: Set<string> }>();
	for (const l of diff.split("\n")) {
		if (l.startsWith("diff --git ")) {
			const f = / b\/(.+)$/.exec(l)?.[1] ?? "";
			file = index.files[f] && !isTest(f) ? f : "";
			syms = file ? index.files[file].syms : [];
			continue;
		}
		if (!file) continue;
		const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l);
		if (h) {
			at = Number(h[1]);
			const n = h[2] === undefined ? 1 : Number(h[2]);
			// A pure deletion sits between line `at` and the next one.
			for (const ln of n === 0 ? [at, at + 1] : Array.from({ length: n }, (_, i) => at + i)) {
				const s = innermost(syms, ln);
				if (s) out.set(`${file}:${s.line}`, { file, name: s.name, ...(s.parent ? { parent: s.parent } : {}), kind: s.kind, line: s.line, end: s.end });
			}
			continue;
		}
		if (l.startsWith("+++") || l.startsWith("---")) continue;
		const text = l.slice(1);
		if (l.startsWith("-")) {
			const d = DEF_HEAD.exec(text);
			const name = d?.[1] ?? d?.[2] ?? d?.[3];
			if (name) removedDefs.push([file, name]);
		}
		if ((l.startsWith("+") || l.startsWith("-")) && !/^\s/.test(text)) {
			const names = importedNames(text);
			if (names.length) {
				const seen = imports.get(file) ?? { removed: new Set<string>(), added: new Set<string>() };
				for (const n of names) seen[l.startsWith("-") ? "removed" : "added"].add(n);
				imports.set(file, seen);
			}
			const m = TOP_NAME.exec(text);
			const line = l.startsWith("+") ? at : 0;
			if (m && !innermost(syms, line) && m[1].length > 2) out.set(`${file}:${m[1]}`, { file, name: m[1], kind: "name", line, end: line });
		}
		if (l.startsWith("+")) at++;
	}
	for (const [f, name] of removedDefs) {
		if (!index.files[f]?.syms.some((s) => s.name === name)) out.set(`${f}:-${name}`, { file: f, name, kind: "removed", line: 0, end: 0 });
	}
	// An import the change took out while the file still uses the name (seen in the benchmark, iceberg-4277: `import random`
	// replaced by `import math`, and the commit retry's random.uniform broke).
	for (const [f, { removed, added }] of imports) {
		for (const name of removed) {
			if (!added.has(name) && index.files[f]?.idents.includes(name)) out.set(`${f}:-${name}`, { file: f, name, kind: "removed", line: 0, end: 0, local: true });
		}
	}
	return [...out.values()];
}

const IMPORT_LINE = /^(?:from\s+\S+\s+import\b|import\s)/;

function sitesOf(ws: string, index: CodeIndex, name: string, calls: boolean, isTest: (p: string) => boolean): Site[] {
	return usesOf(ws, index, name, calls, "all", 80).flatMap((u) => {
		const m = /^(.+?):(\d+): (.*)$/.exec(u);
		// An import names the definition but runs none of it.
		if (!m || IMPORT_LINE.test(m[3])) return [];
		const line = Number(m[2]);
		const inDef = enclosing(index, m[1], line) ?? "";
		return [{ file: m[1], line, in: isTest(m[1]) ? (inDef.split(".").pop() ?? "") : inDef }];
	});
}

/** What each touched definition can affect (at most `max` of them, in the order given). */
export function impactOf(ws: string, index: CodeIndex, list: Touched[], isTest: (p: string) => boolean, max = 4): Impact[] {
	const graph = fileGraph(index);
	return list.slice(0, max).map((t) => {
		const own = (s: Site) => s.file === t.file && s.line >= t.line && s.line <= t.end;
		const calls = t.kind === "function" || t.kind === "method";
		// An import's name is read in its own file only.
		const scope = t.local ? { ...index, files: { [t.file]: index.files[t.file] }, scip: undefined } : index;
		const direct = sitesOf(ws, scope, qualified(t), calls, isTest).filter((s) => !own(s));
		const callers = direct.filter((s) => !isTest(s.file));
		const tests = new Map<string, Reach>();
		const addTest = (s: Site, depth: number) => {
			const r = tests.get(s.file) ?? { names: new Set<string>(), depth };
			if (s.in) r.names.add(s.in);
			r.depth = Math.min(r.depth, depth);
			tests.set(s.file, r);
		};
		for (const s of direct) if (isTest(s.file)) addTest(s, 0);
		// A test that calls a caller reaches the change too: up to two levels up, eight definitions a level.
		const seen = new Set([qualified(t)]);
		let frontier = [...new Set(callers.map((s) => s.in).filter(Boolean))].slice(0, 8);
		for (let depth = 0; depth < 2 && frontier.length; depth++) {
			const next: string[] = [];
			for (const c of frontier) {
				if (seen.has(c)) continue;
				seen.add(c);
				for (const s of sitesOf(ws, index, c, true, isTest)) {
					if (isTest(s.file)) addTest(s, depth + 1);
					else if (s.in && !seen.has(s.in)) next.push(s.in);
				}
			}
			frontier = [...new Set(next)].slice(0, 8);
		}
		if (!tests.size) for (const [f, to] of graph) if (isTest(f) && to.has(t.file)) tests.set(f, { names: new Set(), depth: 3 });
		const siblings = calls
			? defsOf(index, t.name)
					.filter((h) => !(h.file === t.file && h.line === t.line) && !isTest(h.file))
					.slice(0, 4)
					.map((h) => `${h.name} (${h.file}:${h.line})`)
			: [];
		const callerDefs = new Set(callers.map((s) => `${s.file}:${s.in}`));
		const v = index.vectors && t.line ? vectorOf(ws, index, t.file, t.line) : undefined;
		// Look-alike code elsewhere: not the definition itself, its own class's other methods, class headers, or its callers.
		const skip = (c: Chunk) =>
			isTest(c.file) ||
			c.sym.kind === "module" ||
			c.sym.kind === "class" ||
			(c.file === t.file && (c.sym.line === t.line || (!!t.parent && c.sym.parent === t.parent))) ||
			callerDefs.has(`${c.file}:${qualified(c.sym)}`);
		const similar = v ? similarCode(ws, index, v, 3, skip).map((h) => `${h.name} (${h.file}:${h.line})`) : [];
		return { t, callers, tests, siblings, similar };
	});
}

/**
 * Test files that exercise most of the change first (how many of the touched definitions their tests reach), then the
 * ones that reach it most directly, then the ones with the most tests that do.
 */
export function testsByReach(impacts: Impact[]): string[] {
	const best = new Map<string, [number, number, number]>();
	for (const i of impacts)
		for (const [f, r] of i.tests) {
			const [defs, d, n] = best.get(f) ?? [0, 9, 0];
			best.set(f, [defs + 1, Math.min(d, r.depth), n + r.names.size]);
		}
	return [...best.entries()].sort((a, b) => b[1][0] - a[1][0] || a[1][1] - b[1][1] || b[1][2] - a[1][2]).map(([f]) => f);
}

/** The test file (or Maven class) a failed test id is in. */
export const testFileOf = (id: string) => id.split("::")[0].split("#")[0];

function where(t: Touched): string {
	return t.kind === "removed" ? `${t.file}, removed` : t.kind === "name" ? `${t.file}, top level` : `${t.file}:${t.line}-${t.end}`;
}

function usedBy(i: Impact): string {
	if (i.t.kind === "removed") {
		return i.callers.length
			? `REMOVED, still used by ${i.callers
					.slice(0, 3)
					.map((s) => `${s.in || "top level"} (${s.file}:${s.line})`)
					.join(", ")}${i.callers.length > 3 ? ` +${i.callers.length - 3}` : ""}: those break`
			: "removed; nothing uses it";
	}
	if (!i.callers.length) return "nothing else calls it";
	const by = [...new Map(i.callers.map((s) => [`${s.file}:${s.in}`, s])).values()];
	return `called from ${by
		.slice(0, 3)
		.map((s) => `${s.in || "top level"} (${s.file === i.t.file ? `line ${s.line}` : `${s.file}:${s.line}`})`)
		.join(", ")}${by.length > 3 ? ` +${by.length - 3} more` : ""}`;
}

const list = (xs: string[], k: number) => `${xs.slice(0, k).join(", ")}${xs.length > k ? ` +${xs.length - k} more` : ""}`;

/**
 * The note shown after a change, kept short: one line per touched definition (who calls it), one line for the existing
 * tests that reach the change (the ones that call it first), other implementations and look-alike code, and the
 * command that runs those tests. A line already shown, unchanged, is not shown again. `shown` remembers them.
 */
export function impactNote(impacts: Impact[], runTests: string | undefined, shown: Map<string, string>, max = 3): string {
	if (!impacts.length) return "";
	const files = testsByReach(impacts);
	const runnable = files.filter((f) => !SERVICE_TESTS.test(f));
	const reach = new Map<string, Set<string>>();
	for (const i of impacts) for (const [f, r] of i.tests) reach.set(f, new Set([...(reach.get(f) ?? []), ...r.names]));
	const fresh: string[] = [];
	const old: string[] = [];
	for (const i of impacts) {
		const line = `• ${qualified(i.t)} (${where(i.t)}): ${usedBy(i)}`;
		const key = `def:${i.t.file}:${qualified(i.t)}`;
		if (shown.get(key) === line) old.push(qualified(i.t));
		else {
			shown.set(key, line);
			fresh.push(line);
		}
	}
	const tests = runnable.length
		? `Existing tests that reach it: ${runnable
				.slice(0, max)
				.map((f) => {
					const n = [...(reach.get(f) ?? [])];
					return `${f}${n.length ? ` (${list(n, 2)})` : ""}`;
				})
				.join("; ")}${runnable.length > max ? `; +${runnable.length - max} more files` : ""}${files.length > runnable.length ? ` (and ${files.length - runnable.length} integration test files, not run here)` : ""}`
		: files.length
			? `Only integration tests reach it (${files.length} files, not run here): your own test must cover it.`
			: "No existing test reaches it: only your own test will.";
	const testsNew = shown.get("tests") !== tests;
	shown.set("tests", tests);
	const unseen = (xs: string[]) => [...new Set(xs)].filter((x) => !shown.has(`also:${x}`) && shown.set(`also:${x}`, ""));
	const siblings = unseen(impacts.flatMap((i) => i.siblings));
	const similar = unseen(impacts.flatMap((i) => i.similar));
	const extra = [
		...(siblings.length ? [`Same name elsewhere (may need the same change): ${list(siblings, 4)}`] : []),
		...(similar.length ? [`Similar code by meaning (check it too): ${list(similar, 3)}`] : []),
	];
	const run = runTests ? `Run them now (the harness runs them before the work counts as done): \`${runTests}\`` : "";
	if (!fresh.length && !testsNew && !extra.length) return `[pi-micro blast radius] As shown before for ${old.join(", ")}.${run ? ` ${run}` : ""}`;
	const exact = impacts.some((i) => i.callers.length) ? "the call map" : "the code index";
	return [
		`[pi-micro blast radius] What your change can affect (${exact}${similar.length ? " and the meaning index" : ""}):`,
		...fresh,
		...(old.length ? [`(also changed, shown before: ${old.join(", ")})`] : []),
		tests,
		...extra,
		...(run ? [run] : []),
	].join("\n");
}

const TOKEN = /'[^']*'|"[^"]*"|\S+/g;
const TEST_ARG = /(^|\/)(tests?|spec|__tests__)\/|(^|\/)test_[^/]*\.py\b|_test\.(py|go)\b|::|\.(test|spec)\.[cm]?[jt]sx?\b|_spec\.rb\b|Test\w*\.java\b/;
/** Flags that pick tests by name (pytest -k, Jest/Vitest -t, Mocha -g, RSpec -e), with their value. */
const NAME_FILTER = /^(?:-k|-t|-g|-e|--grep|--fgrep|--testNamePattern|--example)$/;
const GO_VALUE_FLAGS = new Set(
	"-count -timeout -tags -p -parallel -cpu -bench -benchtime -coverprofile -covermode -coverpkg -o -exec -vet -shuffle -mod -modfile -gcflags -ldflags -asmflags -overlay -pkgdir -toolexec -blockprofile -cpuprofile -memprofile -mutexprofile -outputdir -trace -fuzz -fuzztime -list".split(" "),
);

/** The check's words without its test arguments and name filters (the targets replace them). */
function withoutTestArgs(check: string): string[] {
	const words = check.match(TOKEN) ?? [];
	const kept: string[] = [];
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		if (NAME_FILTER.test(w)) {
			i++;
			continue;
		}
		if (/^(?:-k|-t)./.test(w) || /^--(?:grep|testNamePattern|example)=/.test(w) || (!w.startsWith("-") && TEST_ARG.test(w.replace(/^['"]|['"]$/g, "")))) continue;
		kept.push(w);
	}
	return kept;
}

/** A Gradle --tests name: com.x.BarTest for src/test/java/com/x/BarTest.java, com.x.BarTest.m for com.x.BarTest#m. */
function gradleName(t: string): string {
	const f = t.split("::")[0];
	if (f.includes("/")) {
		const m = /\/(?:java|kotlin|groovy|scala)\/(.+)\.\w+$/.exec(f);
		return m ? m[1].replace(/\//g, ".") : basename(f).replace(/\.\w+$/, "");
	}
	return f.replace("#", ".");
}

/** A go test package: ./dir for a test file (. at the top), an import path as it is. */
function goPackage(t: string): string {
	const f = testFileOf(t);
	if (!f.endsWith(".go")) return f;
	const d = dirname(f);
	return d === "." ? "." : `./${d}`;
}
const quote = (s: string) => (/^[\w./:@=+-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

/**
 * The check command made to run `targets` (test files, or test ids from failuresIn) instead of its own tests. pytest takes
 * files and node ids; Jest, Vitest, Mocha and RSpec take files; `npm|yarn|pnpm test` passes the files on to the test
 * script; go test takes the targets' packages; Maven gets -Dtest=Class,Class and Gradle --tests Class. The check's own
 * test arguments and name filters are dropped. Undefined when the check is not a runner this knows.
 */
export function testCommandFor(check: string, targets: string[]): string | undefined {
	if (!check || !targets.length) return undefined;
	const files = [...new Set(targets.map(testFileOf))];
	const list = (xs: string[]) => xs.map(quote).join(" ");
	if (/-Dtest=/.test(check) || /(^|[\s/])mvnw?\b/.test(check)) {
		const classes = [...new Set(targets.map((f) => basename(f.split("::")[0]).replace(/\.(java|kt)$/, "")))].join(",");
		return /-Dtest=/.test(check) ? check.replace(/-Dtest=\S+/, `-Dtest=${classes}`) : `${check} -Dtest=${classes} -Dsurefire.failIfNoSpecifiedTests=false`;
	}
	if (/(^|[\s/])gradlew?\b/.test(check)) {
		const words = (check.match(TOKEN) ?? []).filter((w, i, all) => w !== "--tests" && all[i - 1] !== "--tests" && !w.startsWith("--tests="));
		return `${words.join(" ")} ${[...new Set(targets.map(gradleName))].map((n) => `--tests ${quote(n)}`).join(" ")}`;
	}
	if (/\bgo\s+test\b/.test(check)) {
		const words = check.match(TOKEN) ?? [];
		if (words.includes("-args")) return undefined;
		const at = words.findIndex((w, i) => w === "test" && words[i - 1] === "go");
		const kept = words.slice(0, at + 1);
		for (let i = at + 1; i < words.length; i++) {
			const w = words[i];
			if (w === "-run" || w === "-skip") i++;
			else if (w.startsWith("-") && !/^-(?:run|skip)=/.test(w)) {
				kept.push(w);
				if (GO_VALUE_FLAGS.has(w) && i + 1 < words.length) kept.push(words[++i]);
			} // anything else is a package: the targets' packages replace them
		}
		return `${kept.join(" ")} ${list([...new Set(targets.map(goPackage))])}`;
	}
	const script = /\b(npm|yarn|pnpm)\s+(?:run\s+)?test\b/.exec(check);
	if (script) return script[1] === "npm" && !/\s--(\s|$)/.test(check) ? `${check} -- ${list(files)}` : `${check} ${list(files)}`;
	if (/\b(?:jest|vitest|mocha|rspec)\b/.test(check)) return `${withoutTestArgs(check).join(" ")} ${list(files)}`;
	if (/\bpytest\b/.test(check)) return `${withoutTestArgs(check).join(" ")} ${list(targets)}`;
	return undefined;
}

/**
 * The workspace folders its virtualenv puts on Python's import path, relative to `ws` ("" for the workspace itself): an
 * editable install names them in a .pth file (a folder per line, absolute or relative to site-packages) or maps its
 * packages to them in a finder module (`'pkg': '/ws/src/pkg'`, setuptools and hatchling alike).
 */
export function importRoots(ws: string): string[] {
	const roots: string[] = [];
	let real: string;
	try {
		real = realpathSync(ws);
	} catch {
		return [];
	}
	const add = (p: string) => {
		const rel = relative(real, p);
		if (!rel.startsWith("..") && !isAbsolute(rel) && /^[\w./-]*$/.test(rel) && !roots.includes(rel)) roots.push(rel);
	};
	for (const env of [".venv", "venv"]) {
		let libs: string[];
		try {
			libs = readdirSync(join(ws, env, "lib")).filter((d) => /^python\d/.test(d));
		} catch {
			continue;
		}
		for (const lib of libs) {
			const site = join(ws, env, "lib", lib, "site-packages");
			let names: string[];
			try {
				names = readdirSync(site).sort();
			} catch {
				continue;
			}
			for (const name of names) {
				const pth = name.endsWith(".pth");
				if (!pth && !/editable.*\.py$/.test(name)) continue;
				const file = workspaceFile(ws, join(site, name));
				if (!file) continue;
				const text = readFileSync(file, "utf8");
				if (pth) {
					for (const raw of text.split("\n")) {
						const line = raw.trim();
						if (line && !line.startsWith("#") && !/^import[\s\t]/.test(line)) add(resolve(dirname(file), line));
					}
				} else for (const m of text.matchAll(/['"](\/[^'"\n]+)['"]/g)) add(dirname(m[1]));
			}
		}
	}
	return roots;
}

/**
 * The shell command that runs `test` on checkpoint `sha`'s files in a temporary copy, the workspace left as it is: the
 * project's environment folders are linked in, and the folders an editable install points Python at (importRoots) come
 * first on its import path from the copy, or the "before" run would import the workspace's changed code and a test
 * the change broke would look broken before it too.
 */
export function baselineCommand(sha: string, test: string, envDirs: string[], roots: string[]): string {
	const links = envDirs.map((d) => `[ -e ${d} ] && ln -s "$PWD/${d}" "$B/${d}";`).join(" ");
	const path = roots.length ? `PYTHONPATH="${roots.map((r) => (r ? `$B/${r}` : "$B")).join(":")}\${PYTHONPATH:+:$PYTHONPATH}" ` : "";
	return `B=$(mktemp -d) && git archive ${sha} | tar -x -C "$B" && { ${links} true; } && cd "$B" && ${path}${test}`;
}

export interface Failure {
	id: string;
	msg: string;
}

/**
 * The failed tests a run names, as ids testFileOf and testCommandFor understand: pytest's FAILED/ERROR summary lines,
 * Maven Surefire's and Gradle's failure lines (Class#method), go test's `--- FAIL` lines under the package its `FAIL`
 * line names (package::Test), Jest's FAIL file and ● names, Vitest's FAIL file > name, RSpec's failed examples.
 */
export function failuresIn(output: string): Failure[] {
	const out = new Map<string, string>();
	const lines = output.split("\n");
	const next = (i: number) =>
		lines
			.slice(i + 1, i + 5)
			.map((x) => x.trim())
			.find((x) => x && !/^(?:--- FAIL|●)/.test(x)) ?? "";
	let jestFile = "";
	let goTests: Array<[string, string]> = [];
	lines.forEach((l, i) => {
		let m: RegExpExecArray | null;
		if ((m = /^(?:FAILED|ERROR) (\S+?)(?: - (.*))?$/.exec(l))) out.set(m[1], (m[2] ?? "").trim());
		else if ((m = /^\[ERROR\]\s+(?:Run \d+: )?([A-Z]\w*)\.(\w+):\d+\s*(.*)$/.exec(l))) out.set(`${m[1]}#${m[2]}`, m[3].trim());
		else if ((m = /^--- FAIL: (\S+) \(/.exec(l))) goTests.push([m[1], next(i)]);
		else if ((m = /^FAIL\t(\S+)(?:\t| \[(\w+) failed\])/.exec(l))) {
			// No failed test named: the package itself failed (a build error, a panic outside a test, a timeout).
			if (!goTests.length) out.set(`${m[1]}::[${m[2] ?? "package"} failed]`, lines[i - 1]?.trim() ?? "");
			for (const [name, msg] of goTests) out.set(`${m[1]}::${name}`, msg);
			goTests = [];
		} else if ((m = /^\s*FAIL\s+(\S+\.[cm]?[jt]sx?)\s+>\s+(.+?)\s*$/.exec(l))) out.set(`${m[1]}::${m[2]}`, next(i));
		else if ((m = /^\s*(FAIL|PASS)\s+(\S+)\s*$/.exec(l))) jestFile = m[1] === "FAIL" ? m[2] : "";
		else if (jestFile && (m = /^\s+● (.+?)\s*$/.exec(l)) && m[1] !== "Console") out.set(`${jestFile}::${m[1]}`, next(i));
		else if ((m = /^([\w.$]+) > (.+?) FAILED\s*$/.exec(l))) out.set(`${m[1]}#${m[2].replace(/\s*[(>].*$/, "")}`, next(i));
		else if ((m = /^rspec (?:\.\/)?(\S+?)(?::\d+|\[[\d:]+\]) # (.+?)\s*$/.exec(l))) out.set(`${m[1]}::${m[2]}`, "");
	});
	return [...out.entries()].map(([id, msg]) => ({ id, msg }));
}

const SEARCH = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const WITH_VALUE = new Set(["-f", "-A", "-B", "-C", "-m", "-g", "-t", "-T", "-d", "-D", "--include", "--exclude", "--exclude-dir", "--glob", "--type", "--max-count", "--context", "--after-context", "--before-context"]);

/**
 * What a shell command searches the code for (grep, rg, git grep and the like): its pattern without regex syntax, a
 * leading def/class/function or self./this., so the harness can answer it from the index too; "" when it is no search.
 */
export function searchPattern(cmd: string): string {
	for (const { words } of simpleCommands(cmd)) {
		const w = words[0] === "git" && words[1] === "grep" ? words.slice(1) : words;
		if (!SEARCH.has(basename(w[0] ?? ""))) continue;
		let pattern = "";
		for (let i = 1; i < w.length; i++) {
			const a = w[i];
			if (a === "-e" || a === "--regexp") {
				pattern = w[i + 1] ?? "";
				break;
			}
			if (a.startsWith("--regexp=")) {
				pattern = a.slice(9);
				break;
			}
			if (WITH_VALUE.has(a)) i++;
			else if (!a.startsWith("-")) {
				pattern = a;
				break;
			}
		}
		return pattern
			.replace(/\\[bBsSwWdD][+*?]?/g, " ")
			.replace(/\\(.)/g, "$1")
			.replace(/\.\*|\.\+|[\^$()[\]{}|?*+,:;'"=<>]/g, " ")
			.replace(/^\s*(?:async\s+)?(?:def|class|function|fn|func)\s+/, "")
			.replace(/(^|\s)(?:self|this|cls)\./g, "$1")
			.replace(/(^|\s)\.+/g, "$1")
			.replace(/\s+/g, " ")
			.trim();
	}
	return "";
}
