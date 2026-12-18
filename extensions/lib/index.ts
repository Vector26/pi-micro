/**
 * A per-project code index the harness builds and keeps current, so a weak model can find code instead of guessing.
 *
 *   graph   definitions (classes, functions, methods, with line ranges), the identifiers each file uses, the calls it
 *           makes and the modules it imports: def / refs / callers / tests-that-touch-it are lookups, not reasoning
 *   lexical BM25 over every definition's text, identifiers split (camelCase, snake_case): "where is the null check
 *           for map values" ranks MultilineRecursiveToStringStyle.appendDetail first, deterministically
 *   vectors optional (PI_MICRO_EMBED_URL, an OpenAI-style /v1/embeddings endpoint): chunk embeddings built in the
 *           background, kept by content hash in one cache shared by every project and session (PI_MICRO_EMBED_CACHE),
 *           fused with BM25 by reciprocal rank
 *   notes   /index: the model writes what each file and definition does (plain words, by content hash), so a bug
 *           report's words find code whose names differ; searched with the code and shown next to each hit
 *   exact   /index: SCIP indexers (lib/scip.ts) resolve every use to its definition: refs and callers become facts
 * Built by parsing on the host (regexes; Python by indentation, brace languages by braces), only files whose size or
 * mtime changed are re-read. Kept in PI_MICRO_INDEX_DIR, or after /index in the project's own .pi-micro folder (ignored by
 * git). Every saved index carries an HMAC with a key kept outside projects: a planted or edited one is not loaded.
 * Fails open: an unreadable file is skipped, a failed embedding call means BM25 only.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { isCodePath, isTestPath } from "./flow.ts";
import { type ScipData, symbolsNamed } from "./scip.ts";

export interface Sym {
	name: string;
	kind: "class" | "function" | "method" | "module";
	line: number;
	end: number;
	parent?: string;
}

export interface FileEntry {
	mtime: number;
	size: number;
	syms: Sym[];
	/** Identifiers the file uses (deduplicated). */
	idents: string[];
	/** Names it calls: `name(`. */
	calls: string[];
	imports: string[];
}

export interface CodeIndex {
	version: 1;
	files: Record<string, FileEntry>;
	/** Chunk embeddings by content hash (only with an embedding endpoint). */
	vectors?: Record<string, number[]>;
	/** What each file and definition does, written by the model (/index), by file. */
	notes?: Record<string, FileNotes>;
	/** Exact definitions and uses from SCIP indexers (/index). */
	scip?: ScipData;
}

export interface FileNotes {
	/** sha1 of the file text the notes describe: a changed file is described again by the next /index. */
	hash: string;
	about: string;
	/** By definition: `Parent.name` or `name`. */
	defs: Record<string, string>;
}

const SKIP = new Set(["node_modules", ".git", "__pycache__", ".venv", "venv", ".m2repo", ".maven", "target", "dist", "build", ".pytest_cache", ".mypy_cache", ".tox"]);
const MAX_FILE = 1_000_000;
const MAX_FILES = 20_000;
const KEYWORDS = new Set(
	"if for while switch return new catch try else elif def class import from with as pass raise yield lambda async await not and or in is none true false null this self super public private protected static final void int long boolean double float char byte short var let const function throw throws extends implements interface enum record package print assert del global nonlocal continue break case default do instanceof synchronized".split(" "),
);

function indexDir(env: NodeJS.ProcessEnv): string {
	return env.PI_MICRO_INDEX_DIR || join(homedir(), ".local/state/pi-micro/index");
}

/** The project's own index folder (/index). */
export const LOCAL_DIR = ".pi-micro";

/** The project's index file: its own .pi-micro/index.json once /index made one, else one in PI_MICRO_INDEX_DIR. */
export function indexPath(ws: string, env: NodeJS.ProcessEnv = process.env): string {
	const local = join(ws, LOCAL_DIR, "index.json");
	if (existsSync(local)) return local;
	return join(indexDir(env), `${createHash("sha256").update(ws).digest("hex").slice(0, 16)}.json`);
}

/** Creates the project's .pi-micro folder, ignored by git (a .gitignore of `*`, as pytest's cache does); its index path. */
export function makeLocal(ws: string): string {
	const dir = join(ws, LOCAL_DIR);
	mkdirSync(dir, { recursive: true });
	if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), "*\n");
	return join(dir, "index.json");
}

/** The signing key, kept outside every project; made on first use. */
function key(env: NodeJS.ProcessEnv): Buffer {
	const file = join(indexDir(env), ".key");
	try {
		return Buffer.from(readFileSync(file, "utf8").trim(), "hex");
	} catch {
		mkdirSync(indexDir(env), { recursive: true });
		const k = randomBytes(32);
		writeFileSync(file, k.toString("hex"), { mode: 0o600 });
		return k;
	}
}

function sign(body: string, env: NodeJS.ProcessEnv): string {
	return createHmac("sha256", key(env)).update(body).digest("hex");
}

/** Lower-case words of an identifier or text: `appendDetail` -> append, detail; `noNull_elements` -> no, null, elements. */
/** Syntax noise only: words such as null, none, new or return carry meaning in a bug report and stay searchable. */
const NOISE = new Set("def self this public private protected static final void class import from package the and for with".split(" "));

export function words(text: string): string[] {
	return text
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((w) => w.length >= 2 && !NOISE.has(w));
}

/** End line of a block that starts at `start` (1-based): by indentation (Python) or by braces. */
function blockEnd(lines: string[], start: number, python: boolean): number {
	if (python) {
		const indent = /^\s*/.exec(lines[start - 1])?.[0].length ?? 0;
		let end = start;
		for (let i = start; i < lines.length; i++) {
			const l = lines[i];
			if (!l.trim() || /^\s*#/.test(l)) continue;
			if ((/^\s*/.exec(l)?.[0].length ?? 0) <= indent && !/^\s*[)\]}]/.test(l)) break;
			end = i + 1;
		}
		return end;
	}
	let depth = 0;
	let opened = false;
	for (let i = start - 1; i < lines.length; i++) {
		for (const ch of lines[i].replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$/g, "")) {
			if (ch === "{") {
				depth++;
				opened = true;
			} else if (ch === "}") depth--;
		}
		if (opened && depth <= 0) return i + 1;
		if (!opened && i - start > 3) return start; // a declaration without a body (abstract, interface)
	}
	return lines.length;
}

const JAVA_METHOD = /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|override|suspend|open|internal)\s+)*(?:<[^>]+>\s+)?(?:[\w$.<>[\],?]+\s+)+([a-zA-Z_$][\w$]*)\s*\([^;{]*(?:\{|$)/;

/** The end of a Ruby block opened at line `start` (1-based): the `end` at its indentation, or the line itself for a one-liner. */
function rubyEnd(lines: string[], start: number): number {
	const open = lines[start - 1];
	if (/\bend\s*$/.test(open) || /^\s*def\s+[\w.]+[?!]?(?:\([^)]*\))?\s*=\s*\S/.test(open)) return start;
	const indent = /^\s*/.exec(open)?.[0].length ?? 0;
	for (let i = start; i < lines.length; i++) {
		if (!lines[i].trim()) continue;
		if ((/^\s*/.exec(lines[i])?.[0].length ?? 0) <= indent) return /^\s*end\b/.test(lines[i]) ? i + 1 : i;
	}
	return lines.length;
}

const JS_FILE = /\.[cm]?[jt]sx?$/;
const JS_ARROW = /^\s*(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+?)?=>)/;
const JS_METHOD = /^\s*(?:(?:public|private|protected|static|readonly|async|override|abstract|get|set|declare)\s+)*\*?\s*(#?[\w$]+)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::\s*[^;{]+?)?\s*\{\s*$/;
const GO_TYPE = /^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(?:struct|interface)\b/;
const GO_METHOD = /^func\s+\(\s*(?:\w+\s+)?\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_]\w*)\s*[[(]/;
const RUST_IMPL = /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>, ]+?\s+for\s+)?([A-Za-z_]\w*)/;
const RUST_FN = /^\s*(?:pub(?:\([\w:\s]+\))?\s+)?(?:(?:async|const|unsafe|extern\s+"[^"]*")\s+)*fn\s+(\w+)/;

/** Definitions in one file. */
export function symbolsOf(text: string, path: string): Sym[] {
	const python = extname(path) === ".py";
	const ruby = extname(path) === ".rb";
	const go = extname(path) === ".go";
	const rust = extname(path) === ".rs";
	const js = JS_FILE.test(path);
	const lines = text.split("\n");
	const out: Sym[] = [];
	const stack: { name: string; end: number }[] = [];
	lines.forEach((l, i) => {
		const n = i + 1;
		while (stack.length && stack[stack.length - 1].end < n) stack.pop();
		const parent = stack[stack.length - 1]?.name;
		let m: RegExpExecArray | null;
		if (python) {
			if ((m = /^\s*class\s+(\w+)/.exec(l))) {
				const end = blockEnd(lines, n, true);
				out.push({ name: m[1], kind: "class", line: n, end, ...(parent ? { parent } : {}) });
				stack.push({ name: m[1], end });
			} else if ((m = /^\s*(?:async\s+)?def\s+(\w+)\s*\(/.exec(l))) {
				out.push({ name: m[1], kind: parent ? "method" : "function", line: n, end: blockEnd(lines, n, true), ...(parent ? { parent } : {}) });
			}
			return;
		}
		if (ruby) {
			if ((m = /^\s*(?:class|module)\s+(?:[A-Z]\w*::)*([A-Z]\w*)/.exec(l))) {
				const end = rubyEnd(lines, n);
				out.push({ name: m[1], kind: "class", line: n, end, ...(parent ? { parent } : {}) });
				stack.push({ name: m[1], end });
			} else if ((m = /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/.exec(l))) {
				out.push({ name: m[1], kind: parent ? "method" : "function", line: n, end: rubyEnd(lines, n), ...(parent ? { parent } : {}) });
			}
			return;
		}
		// Go: a method sits outside its type's braces and names the type as its receiver.
		if (go && (m = GO_TYPE.exec(l))) {
			out.push({ name: m[1], kind: "class", line: n, end: blockEnd(lines, n, false) });
			return;
		}
		if (go && (m = GO_METHOD.exec(l))) {
			out.push({ name: m[2], kind: "method", line: n, end: blockEnd(lines, n, false), parent: m[1] });
			return;
		}
		// Rust: the methods of `impl Type` (or `impl Trait for Type`) belong to Type, already defined by its struct.
		if (rust && (m = RUST_IMPL.exec(l))) {
			stack.push({ name: m[1], end: blockEnd(lines, n, false) });
			return;
		}
		if (js && (m = JS_ARROW.exec(l))) {
			// An expression body (`=> a + b`) ends on its line; a braced one where its braces close.
			const end = /=>\s*[^{\s]/.test(l) ? n : blockEnd(lines, n, false);
			out.push({ name: m[1], kind: parent ? "method" : "function", line: n, end, ...(parent ? { parent } : {}) });
			return;
		}
		if ((m = /\b(?:class|interface|enum|record|struct|trait|object)\s+([A-Z_$][\w$]*)/.exec(l)) && !/^\s*(\/\/|\*|\/\*)/.test(l)) {
			const end = blockEnd(lines, n, false);
			out.push({ name: m[1], kind: "class", line: n, end, ...(parent ? { parent } : {}) });
			stack.push({ name: m[1], end });
		} else if ((m = /\bfunction\b\s*\*?\s*([\w$]+)\s*(?:<[^>]*>)?\s*\(/.exec(l) ?? RUST_FN.exec(l) ?? /^func\s+(\w+)\s*[[(]/.exec(l) ?? JAVA_METHOD.exec(l) ?? (js && parent ? JS_METHOD.exec(l) : null))) {
			if (KEYWORDS.has(m[1]) || /^\s*(return|new|throw|else)\b/.test(l)) return;
			out.push({ name: m[1], kind: parent ? "method" : "function", line: n, end: blockEnd(lines, n, false), ...(parent ? { parent } : {}) });
		}
	});
	return out;
}

export function entryOf(text: string, path: string, mtime: number, size: number): FileEntry {
	const code = text.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, " ");
	const idents = new Set<string>();
	for (const m of code.matchAll(/[A-Za-z_$][\w$]{2,}/g)) if (!KEYWORDS.has(m[0].toLowerCase())) idents.add(m[0]);
	const calls = new Set<string>();
	for (const m of code.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) if (!KEYWORDS.has(m[1].toLowerCase())) calls.add(m[1]);
	const imports = new Set<string>();
	for (const m of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+(?:static\s+)?([\w.]+))/gm)) imports.add(m[1] ?? m[2]);
	return { mtime, size, syms: symbolsOf(text, path), idents: [...idents], calls: [...calls], imports: [...imports] };
}

function walk(ws: string, rel = "", out: string[] = []): string[] {
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(join(ws, rel), { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		if (out.length >= MAX_FILES || SKIP.has(e.name) || e.name.startsWith(".")) continue;
		const p = rel ? `${rel}/${e.name}` : e.name;
		if (e.isDirectory()) walk(ws, p, out);
		else if (e.isFile() && isCodePath(p)) out.push(p);
	}
	return out;
}

/** The index for `ws`, re-reading only files whose size or mtime changed since `prev`. */
export function buildIndex(ws: string, prev?: CodeIndex): { index: CodeIndex; changed: number } {
	const files: Record<string, FileEntry> = {};
	let changed = 0;
	for (const p of walk(ws)) {
		try {
			const st = statSync(join(ws, p));
			if (st.size > MAX_FILE) continue;
			const old = prev?.files[p];
			if (old && old.mtime === st.mtimeMs && old.size === st.size) {
				files[p] = old;
				continue;
			}
			files[p] = entryOf(readFileSync(join(ws, p), "utf8"), p, st.mtimeMs, st.size);
			changed++;
		} catch {
			/* unreadable: skipped */
		}
	}
	if (prev && Object.keys(prev.files).some((p) => !files[p])) changed++;
	const notes = prev?.notes ? Object.fromEntries(Object.entries(prev.notes).filter(([p]) => files[p])) : undefined;
	return { index: { version: 1, files, ...(prev?.vectors ? { vectors: prev.vectors } : {}), ...(notes ? { notes } : {}), ...(prev?.scip ? { scip: prev.scip } : {}) }, changed };
}

/** The saved index, or undefined when missing, unreadable or not signed with this machine's key (planted or edited). */
export function loadIndex(file: string, env: NodeJS.ProcessEnv = process.env): CodeIndex | undefined {
	try {
		const raw = readFileSync(file, "utf8");
		const nl = raw.indexOf("\n");
		const sig = Buffer.from(raw.slice(0, nl), "hex");
		const body = raw.slice(nl + 1);
		const want = Buffer.from(sign(body, env), "hex");
		if (nl < 0 || sig.length !== want.length || !timingSafeEqual(sig, want)) return undefined;
		const d = JSON.parse(body) as CodeIndex;
		return d.version === 1 && d.files ? d : undefined;
	} catch {
		return undefined;
	}
}

/** Saves signed: the first line is the HMAC of the rest. Written to a temporary file and renamed (never half-written). */
export function saveIndex(file: string, index: CodeIndex, env: NodeJS.ProcessEnv = process.env): void {
	mkdirSync(join(file, ".."), { recursive: true });
	// Vectors live in the shared embeddings cache (embedCacheFile), not in each project's index.
	const body = JSON.stringify({ ...index, vectors: undefined });
	writeFileSync(`${file}.tmp`, `${sign(body, env)}\n${body}`);
	renameSync(`${file}.tmp`, file);
}

export function fileHash(text: string): string {
	return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** The note on a definition (or, failing that, on its file). */
export function noteOf(index: CodeIndex, file: string, sym: { name: string; parent?: string }): string {
	const n = index.notes?.[file];
	if (!n) return "";
	return n.defs[sym.parent ? `${sym.parent}.${sym.name}` : sym.name] ?? n.defs[sym.name] ?? "";
}

export interface Chunk {
	file: string;
	sym: Sym;
	key: string;
	/** A window over a long definition: its first and last line. */
	from?: number;
	to?: number;
	/** The file's top-level chunk: the line ranges of its definitions, left out of it. */
	skip?: [number, number][];
}

/** Lines per window over a long definition, the step between windows, and what counts as long. */
const WINDOW = 40;
const STEP = 32;
const LONG = 48;

function moduleName(file: string): string {
	const parts = file.replace(/\.[^./]+$/, "").split("/");
	const last = parts.pop() ?? file;
	return (last === "__init__" || last === "index") && parts.length ? (parts.pop() ?? last) : last;
}

/**
 * The searchable pieces of the code, so every line of the project can be found by its words and its meaning: one per
 * definition (methods inside classes too; a class's is its header), a long function also in overlapping windows over its
 * whole body, and one per file for its top-level code (imports, constants, module docstring).
 */
export function chunks(index: CodeIndex): Chunk[] {
	return Object.entries(index.files).flatMap(([file, e]) => {
		const top = e.syms.filter((s) => !s.parent).map((s) => [s.line, s.end] as [number, number]);
		const out: Chunk[] = [{ file, sym: { name: moduleName(file), kind: "module", line: 1, end: 1 }, key: `${file}:module`, skip: top }];
		for (const sym of e.syms) {
			out.push({ file, sym, key: `${file}:${sym.line}` });
			if (sym.kind === "class" || sym.end - sym.line + 1 <= LONG) continue;
			for (let from = sym.line + STEP; from <= sym.end; from += STEP) {
				out.push({ file, sym, key: `${file}:${sym.line}@${from}`, from, to: Math.min(sym.end, from + WINDOW - 1) });
				if (from + WINDOW - 1 >= sym.end) break;
			}
		}
		return out;
	});
}

function chunkText(ws: string, c: Chunk, cache: Map<string, string[]>, notes?: Record<string, FileNotes>): string {
	let lines = cache.get(c.file);
	if (!lines) {
		try {
			lines = readFileSync(join(ws, c.file), "utf8").split("\n");
		} catch {
			lines = [];
		}
		cache.set(c.file, lines);
	}
	const n = notes?.[c.file];
	if (c.sym.kind === "module") {
		const inside = (k: number) => (c.skip ?? []).some(([a, b]) => k >= a && k <= b);
		const top = lines.filter((l, i) => l.trim() && !inside(i + 1)).slice(0, 60);
		if (!top.length) return "";
		return `${c.file} (top level)${n ? `\n${n.about}` : ""}\n${top.join("\n")}`;
	}
	if (c.from && c.to) return `${c.file} ${c.sym.parent ?? ""} ${c.sym.name} (lines ${c.from}-${c.to})\n${lines.slice(c.from - 1, c.to).join("\n")}`;
	// A definition's own chunk is as it always was (so cached vectors still match): its windows cover the rest of a long one.
	const end = c.sym.kind === "class" ? Math.min(c.sym.end, c.sym.line + 15) : Math.min(c.sym.end, c.sym.line + 200);
	const note = n ? `\n${n.about}\n${n.defs[c.sym.parent ? `${c.sym.parent}.${c.sym.name}` : c.sym.name] ?? ""}` : "";
	return `${c.file} ${c.sym.parent ?? ""} ${c.sym.name}${note}\n${lines.slice(c.sym.line - 1, end).join("\n")}`;
}

export interface Hit {
	file: string;
	line: number;
	end: number;
	name: string;
	kind: string;
	score: number;
}

/** BM25 over the definitions (+ vectors when given), best first. */
const tokenized = new WeakMap<CodeIndex, { all: Chunk[]; docs: string[][]; texts: string[]; hashes: string[] }>();

/** The index's chunks with their words, computed once per index object (a rebuilt index is a new object). */
function corpus(ws: string, index: CodeIndex) {
	let c = tokenized.get(index);
	if (!c) {
		const cache = new Map<string, string[]>();
		// A file whose every line is in a definition has no top-level chunk.
		const pairs = chunks(index)
			.map((x) => [x, chunkText(ws, x, cache, index.notes)] as const)
			.filter(([, t]) => t);
		const all = pairs.map(([x]) => x);
		const texts = pairs.map(([, t]) => t);
		c = { all, texts, docs: texts.map(words), hashes: texts.map((t) => chunkHash(t.slice(0, 2000))) };
		tokenized.set(index, c);
	}
	return c;
}

export function searchIndex(ws: string, index: CodeIndex, query: string, k = 8, queryVector?: number[], only?: "code" | "tests"): Hit[] {
	const { all, docs, hashes } = corpus(ws, index);
	const keep = (i: number) => !only || isTestPath(all[i].file) === (only === "tests");
	const q = [...new Set(words(query))];
	if (!q.length || !docs.length) return [];
	const N = docs.length;
	const avg = docs.reduce((n, d) => n + d.length, 0) / N;
	const df = new Map<string, number>();
	for (const d of docs) for (const w of new Set(d)) if (q.includes(w)) df.set(w, (df.get(w) ?? 0) + 1);
	const bm25 = docs.map((d, i) => {
		const tf = new Map<string, number>();
		for (const w of d) if (df.has(w)) tf.set(w, (tf.get(w) ?? 0) + 1);
		let s = 0;
		for (const w of q) {
			const f = tf.get(w) ?? 0;
			if (!f) continue;
			const idf = Math.log(1 + (N - (df.get(w) ?? 0) + 0.5) / ((df.get(w) ?? 0) + 0.5));
			s += (idf * f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.length / avg)));
		}
		// The definition's own name counts double: "appendDetail null map" should land on appendDetail.
		for (const w of words(all[i].sym.name)) if (q.includes(w)) s *= 1.3;
		return s;
	});
	let order = bm25.map((s, i) => [i, s] as const).filter(([i, s]) => s > 0 && keep(i));
	if (queryVector && index.vectors) {
		// Reciprocal rank fusion of the lexical and the vector ranking.
		const cos = all.map((_c, i) => {
			const v = index.vectors?.[hashes[i]];
			return [i, v && keep(i) ? cosine(queryVector, v) : -1] as const;
		});
		const rank = (list: (readonly [number, number])[]) => new Map([...list].sort((a, b) => b[1] - a[1]).map(([i], r) => [i, r]));
		const r1 = rank(order);
		const r2 = rank(cos.filter(([, s]) => s > -1));
		const ids = new Set([...r1.keys(), ...[...r2.entries()].filter(([, r]) => r < 50).map(([i]) => i)]);
		order = [...ids].map((i) => [i, (r1.has(i) ? 1 / (60 + (r1.get(i) ?? 0)) : 0) + (r2.has(i) ? 1 / (60 + (r2.get(i) ?? 0)) : 0)] as const);
	}
	// One hit per definition: its best window stands for it.
	const seen = new Set<string>();
	return order
		.sort((a, b) => b[1] - a[1])
		.filter(([i]) => {
			const key = `${all[i].file}:${all[i].sym.line}:${all[i].sym.kind}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.slice(0, k)
		.map(([i, s]) => hitOf(all[i], s));
}

function hitOf(c: Chunk, score: number): Hit {
	return { file: c.file, line: c.from ?? c.sym.line, end: c.to ?? c.sym.end, name: c.sym.parent ? `${c.sym.parent}.${c.sym.name}` : c.sym.name, kind: c.sym.kind, score: Number(score.toFixed(3)) };
}

/**
 * How alike two definitions must be by meaning (cosine) to be named as similar code. Measured on iceberg with
 * Qwen3-Embedding-0.6B: twins score 0.84-0.88 (truncate_upper_bound_text_string and _binary_string;
 * validate_partition_name and UpdateSpec._check_and_add_partition_name), loosely related code 0.65-0.78.
 */
export const SIMILAR_MIN = 0.8;

/** The vector of definition `line` in `file` (its first chunk), when the index has one. */
export function vectorOf(ws: string, index: CodeIndex, file: string, line: number): number[] | undefined {
	const { all, hashes } = corpus(ws, index);
	const i = all.findIndex((c) => c.file === file && c.sym.line === line && c.sym.kind !== "module" && !c.from);
	return i < 0 ? undefined : index.vectors?.[hashes[i]];
}

/** The definitions most like `vector` by meaning, at least `min` alike, one hit per definition; `skip` leaves chunks out. */
export function similarCode(ws: string, index: CodeIndex, vector: number[], k: number, skip: (c: Chunk) => boolean, min = SIMILAR_MIN): Hit[] {
	const { all, hashes } = corpus(ws, index);
	const best = new Map<string, [number, number]>();
	all.forEach((c, i) => {
		const v = index.vectors?.[hashes[i]];
		if (!v || skip(c)) return;
		const s = cosine(vector, v);
		const key = `${c.file}:${c.sym.line}`;
		if (s >= min && s > (best.get(key)?.[1] ?? -1)) best.set(key, [i, s]);
	});
	return [...best.values()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, k)
		.map(([i, s]) => hitOf(all[i], s));
}

function cosine(a: number[], b: number[]): number {
	let d = 0;
	let x = 0;
	let y = 0;
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		d += a[i] * b[i];
		x += a[i] * a[i];
		y += b[i] * b[i];
	}
	return x && y ? d / Math.sqrt(x * y) : 0;
}

export function chunkHash(text: string): string {
	return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** The shared vector cache for one endpoint and model: every project and session reads and adds to it. */
export function embedCacheFile(url: string, model: string, env: NodeJS.ProcessEnv = process.env): string {
	const dir = env.PI_MICRO_EMBED_CACHE || join(homedir(), ".local/state/pi-micro/embeddings");
	return join(dir, `${createHash("sha1").update(`${url}\n${model}`).digest("hex").slice(0, 16)}.vec`);
}

/** The workspace's own vector index, next to its code index. */
export function vectorsFile(indexFile: string): string {
	return `${indexFile.replace(/\.json$/, "")}.vectors`;
}

/**
 * Saves a workspace's vectors: a header (size, chunk hashes, signature) and the float32 values. Signed with this
 * machine's key like the code index, so a planted or edited file is not loaded.
 */
export function saveVectors(file: string, vectors: Record<string, number[]>, env: NodeJS.ProcessEnv = process.env): void {
	const sizes = new Map<number, number>();
	for (const v of Object.values(vectors)) sizes.set(v.length, (sizes.get(v.length) ?? 0) + 1);
	const dims = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
	const hashes = Object.keys(vectors).filter((h) => vectors[h].length === dims);
	const data = new Float32Array(hashes.length * dims);
	hashes.forEach((h, i) => data.set(vectors[h], i * dims));
	const body = Buffer.from(data.buffer);
	const head = Buffer.from(JSON.stringify({ dims, hashes, sig: sign(`${hashes.join(",")}:${createHash("sha256").update(body).digest("hex")}`, env) }));
	const len = Buffer.alloc(4);
	len.writeUInt32LE(head.length);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(`${file}.tmp`, Buffer.concat([len, head, body]));
	renameSync(`${file}.tmp`, file);
}

/** A workspace's saved vectors, or undefined when missing, unreadable or not signed with this machine's key. */
export function loadVectors(file: string, env: NodeJS.ProcessEnv = process.env): Record<string, number[]> | undefined {
	try {
		const buf = readFileSync(file);
		const n = buf.readUInt32LE(0);
		const head = JSON.parse(buf.subarray(4, 4 + n).toString("utf8")) as { dims: number; hashes: string[]; sig: string };
		const body = buf.subarray(4 + n);
		const want = Buffer.from(sign(`${head.hashes.join(",")}:${createHash("sha256").update(body).digest("hex")}`, env));
		const got = Buffer.from(String(head.sig));
		if (got.length !== want.length || !timingSafeEqual(got, want) || body.length !== head.hashes.length * head.dims * 4) return undefined;
		const data = new Float32Array(new Uint8Array(body).buffer);
		return Object.fromEntries(head.hashes.map((h, i) => [h, Array.from(data.subarray(i * head.dims, (i + 1) * head.dims))]));
	} catch {
		return undefined;
	}
}

/**
 * The cached vectors among `want`. Lines are `hash<TAB>float32 base64`; a line cut off mid-write (a crash) is skipped,
 * and so is any vector whose size is not the common one.
 */
function readVectors(file: string, want: Set<string>): Map<string, number[]> {
	const found = new Map<string, number[]>();
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return found;
	}
	const sizes = new Map<number, number>();
	for (const line of text.split("\n")) {
		if (line.charCodeAt(16) !== 9 || !want.has(line.slice(0, 16))) continue;
		const b64 = line.slice(17);
		if (!b64 || b64.length % 4) continue;
		const bytes = new Uint8Array(Buffer.from(b64, "base64"));
		if (!bytes.length || bytes.length % 4) continue;
		const v = Array.from(new Float32Array(bytes.buffer));
		found.set(line.slice(0, 16), v);
		sizes.set(v.length, (sizes.get(v.length) ?? 0) + 1);
	}
	const size = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
	for (const [h, v] of found) if (v.length !== size) found.delete(h);
	return found;
}

/**
 * Gives every chunk a vector: from the index, else the shared cache, else the endpoint (OpenAI-style), in batches, each
 * batch added to the cache as it arrives (a cut-off build keeps what it did). Fails open: returns false.
 */
export async function embedChunks(
	ws: string,
	index: CodeIndex,
	url: string,
	model: string,
	signal?: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
	stats: { cached: number; fetched: number; total?: number } = { cached: 0, fetched: 0 },
): Promise<boolean> {
	const c = corpus(ws, index);
	const texts = c.texts.map((t) => t.slice(0, 2000));
	const hashes = c.hashes;
	stats.total = new Set(hashes).size;
	const vectors = index.vectors ?? {};
	const file = embedCacheFile(url, model, env);
	const want = new Set(hashes.filter((h) => !vectors[h]));
	if (want.size) {
		for (const [h, v] of readVectors(file, want)) vectors[h] = v;
		stats.cached += want.size - hashes.filter((h, i) => hashes.indexOf(h) === i && !vectors[h]).length;
	}
	const missing = [...new Map(texts.map((t, i) => [hashes[i], t])).entries()].filter(([h]) => !vectors[h]);
	let ok = true;
	try {
		for (let i = 0; i < missing.length; i += 16) {
			const batch = missing.slice(i, i + 16);
			const got = await embed(url, model, batch.map(([, t]) => t), signal);
			const lines: string[] = [];
			batch.forEach(([h], j) => {
				if (!got[j]?.length) return;
				vectors[h] = got[j];
				stats.fetched++;
				lines.push(`${h}\t${Buffer.from(Float32Array.from(got[j]).buffer).toString("base64")}`);
			});
			try {
				mkdirSync(dirname(file), { recursive: true });
				// Each batch starts on a new line: a line cut off by a crash never runs into the next one.
				appendFileSync(file, `\n${lines.join("\n")}`);
			} catch {
				/* the cache is best effort */
			}
		}
	} catch {
		ok = false;
	}
	const live = new Set(hashes);
	index.vectors = Object.fromEntries(Object.entries(vectors).filter(([h]) => live.has(h)));
	return ok;
}

export async function embed(url: string, model: string, input: string[], signal?: AbortSignal): Promise<number[][]> {
	const res = await fetch(`${url.replace(/\/$/, "")}/embeddings`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ model, input }),
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(60_000),
	});
	if (!res.ok) throw new Error(`embeddings: HTTP ${res.status}`);
	const data = (await res.json()) as { data?: { embedding: number[]; index?: number }[] };
	return (data.data ?? []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
}

/** Where `name` is defined. */
export function defsOf(index: CodeIndex, name: string): Hit[] {
	return Object.entries(index.files).flatMap(([file, e]) =>
		e.syms.filter((s) => s.name === name || `${s.parent}.${s.name}` === name).map((s) => ({ file, line: s.line, end: s.end, name: s.parent ? `${s.parent}.${s.name}` : s.name, kind: s.kind, score: 1 })),
	);
}

/** file:line of every use of `name` (calls only when `callsOnly`), in files whose index says they use it. */
/** A file's index stamp: SCIP data remembers it, so a file changed since is known. */
export function stampOf(e: FileEntry): string {
	return `${e.mtime}:${e.size}`;
}

/** Files changed (or added) since the SCIP indexer read them: its line numbers there are out of date. */
export function scipStale(index: CodeIndex): string[] {
	const stamps = index.scip?.stamps;
	// Without stamps nothing says what SCIP read: every file counts as changed since (read again by name, rebuilt).
	if (!stamps) return index.scip ? Object.keys(index.files) : [];
	return Object.entries(index.files)
		.filter(([f, e]) => stamps[f] !== stampOf(e))
		.map(([f]) => f);
}

export function usesOf(ws: string, index: CodeIndex, name: string, callsOnly = false, scope: "all" | "tests" = "all", max = 40): string[] {
	const exact = index.scip ? exactUses(ws, index, name, scope, max) : undefined;
	const bare = name.split(".").pop() ?? name;
	if (exact) {
		// Files changed since SCIP read them (the model's own edits): their uses are read again by name.
		const stale = new Set(scipStale(index));
		if (!stale.size) return exact;
		const out = exact.filter((u) => !stale.has(u.slice(0, u.indexOf(":"))));
		const fresh = usesByName(ws, { ...index, files: Object.fromEntries(Object.entries(index.files).filter(([f]) => stale.has(f))) }, bare, callsOnly, scope, max);
		return [...out, ...fresh].slice(0, max);
	}
	return usesByName(ws, index, bare, callsOnly, scope, max);
}

/** Uses of a bare name by reading the files that mention it (no SCIP: same-named words count too). */
function usesByName(ws: string, index: CodeIndex, bare: string, callsOnly: boolean, scope: "all" | "tests", max: number): string[] {
	const re = new RegExp(`(?<![\\w$])${bare.replace(/\$/g, "\\$")}${callsOnly ? "\\s*\\(" : "(?![\\w$])"}`);
	const def = new RegExp(`^\\s*(?:(?:async\\s+)?def|class)\\s+${bare}\\b`);
	const out: string[] = [];
	for (const [file, e] of Object.entries(index.files)) {
		if (!(callsOnly ? e.calls : e.idents).includes(bare)) continue;
		if (scope === "tests" && !isTestPath(file)) continue;
		let lines: string[];
		try {
			lines = readFileSync(join(ws, file), "utf8").split("\n");
		} catch {
			continue;
		}
		lines.forEach((l, i) => {
			if (out.length < max && re.test(l) && !def.test(l)) out.push(`${file}:${i + 1}: ${l.trim().slice(0, 120)}`);
		});
	}
	return out;
}

/** The innermost definition containing `line` in `file`, e.g. for naming the caller of a use. */
export function enclosing(index: CodeIndex, file: string, line: number): string | undefined {
	const s = (index.files[file]?.syms ?? []).filter((x) => x.line <= line && x.end >= line).sort((a, b) => a.end - a.line - (b.end - b.line))[0];
	return s ? (s.parent ? `${s.parent}.${s.name}` : s.name) : undefined;
}

export function hitLine(h: Hit, index?: CodeIndex): string {
	if (h.kind === "module") return `${h.file} top-level code (imports, constants)`;
	const name = h.name.split(".");
	const note = index ? noteOf(index, h.file, { name: name.pop() ?? h.name, ...(name.length ? { parent: name.pop() } : {}) }) : "";
	return `${h.file}:${h.line}-${h.end} ${h.kind} ${h.name}${note ? ` (${note.slice(0, 120)})` : ""}`;
}

/** The request's most related code and tests, for the UNDERSTAND/PLAN pin (tests listed apart: they would crowd out the code). */
export function localize(ws: string, index: CodeIndex, request: string, k = 5, queryVector?: number[]): string {
	const code = searchIndex(ws, index, request, k, queryVector, "code");
	const tests = searchIndex(ws, index, request, 6, queryVector, "tests")
		.filter((h) => h.kind !== "module")
		.slice(0, 3);
	if (!code.length && !tests.length) return "";
	return (
		`[pi-micro index] Code most related to the request (the harness's code index${index.notes ? "; notes in brackets are AI-written, check them in the code" : ""}; read before deciding): ${code.map((h) => hitLine(h, index)).join(" | ") || "none"}` +
		(tests.length ? `\nRelated tests: ${tests.map((h) => hitLine(h)).join(" | ")}` : "")
	);
}

/** Uses of `name` that SCIP resolved to its definition (undefined: SCIP does not know the name). */
function exactUses(ws: string, index: CodeIndex, name: string, scope: "all" | "tests", max: number): string[] | undefined {
	const data = index.scip;
	if (!data) return undefined;
	const syms = symbolsNamed(data, name);
	if (!syms.length) return undefined;
	const at = [...new Set(syms.flatMap((s) => data.uses[s] ?? []))].filter((u) => scope === "all" || isTestPath(u.slice(0, u.lastIndexOf(":"))));
	const cache = new Map<string, string[]>();
	return at.slice(0, max).map((u) => {
		const i = u.lastIndexOf(":");
		const file = u.slice(0, i);
		let lines = cache.get(file);
		if (!lines) {
			try {
				lines = readFileSync(join(ws, file), "utf8").split("\n");
			} catch {
				lines = [];
			}
			cache.set(file, lines);
		}
		return `${u}: ${(lines[Number(u.slice(i + 1)) - 1] ?? "").trim().slice(0, 120)}`;
	});
}

const graphs = new WeakMap<CodeIndex, Map<string, Set<string>>>();

/**
 * File-level graph, file -> the project files it uses: from SCIP where it read the file (exact), else from the imports
 * the file names and the calls whose name is defined in at most two files (common names such as get would link
 * everything). Files SCIP did not cover (a language without an installed indexer) or that changed since it ran get
 * the second kind of edges too.
 */
export function fileGraph(index: CodeIndex): Map<string, Set<string>> {
	let g = graphs.get(index);
	if (g) return g;
	g = new Map(Object.keys(index.files).map((f) => [f, new Set<string>()]));
	const add = (from: string, to: string) => {
		if (from !== to && g?.has(from) && g.has(to)) g.get(from)?.add(to);
	};
	let byName: Set<string> | undefined;
	if (index.scip) {
		const covered = new Set<string>();
		for (const [sym, uses] of Object.entries(index.scip.uses)) {
			const def = index.scip.defs[sym];
			if (!def) continue;
			const to = def.slice(0, def.lastIndexOf(":"));
			covered.add(to);
			for (const u of uses) {
				covered.add(u.slice(0, u.lastIndexOf(":")));
				add(u.slice(0, u.lastIndexOf(":")), to);
			}
		}
		const stale = new Set(scipStale(index));
		byName = new Set(Object.keys(index.files).filter((f) => !covered.has(f) || stale.has(f)));
	}
	if (!byName || byName.size) {
		const definedIn = new Map<string, string[]>();
		for (const [f, e] of Object.entries(index.files)) for (const s of e.syms) if (!s.parent) definedIn.set(s.name, [...(definedIn.get(s.name) ?? []), f]);
		const files = Object.keys(index.files);
		for (const [f, e] of Object.entries(index.files)) {
			if (byName && !byName.has(f)) continue;
			for (const imp of e.imports) {
				const base = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
				const rel = imp.startsWith(".") ? `${base}/${imp.replace(/^\.+/, "").replaceAll(".", "/")}`.replace(/^\//, "") : imp.replaceAll(".", "/");
				for (const cand of files) if (cand === `${rel}.py` || cand.endsWith(`/${rel}.py`) || cand.endsWith(`${rel}/__init__.py`) || cand.endsWith(`${rel}.java`) || cand.endsWith(`/${rel.split("/").slice(0, -1).join("/")}.java`)) add(f, cand);
			}
			for (const c of e.calls) {
				// A file that defines the name itself calls its own.
				if (e.syms.some((s) => s.name === c && !s.parent)) continue;
				const where = definedIn.get(c);
				if (where && where.length <= 2) for (const w of where) add(f, w);
			}
		}
	}
	graphs.set(index, g);
	return g;
}

/** The files `target` (a file, or a symbol's defining file) uses and the files that use it, with their notes. */
export function related(index: CodeIndex, target: string, max = 8): string[] {
	const files = index.files[target] ? [target] : [...new Set(defsOf(index, target).map((h) => h.file))];
	if (!files.length) return [];
	const g = fileGraph(index);
	const about = (f: string) => (index.notes?.[f]?.about ? ` (${index.notes[f].about.slice(0, 100)})` : "");
	return files.flatMap((f) => {
		const uses = [...(g.get(f) ?? [])].slice(0, max);
		const usedBy = [...g.entries()].filter(([, to]) => to.has(f)).map(([from]) => from).slice(0, max);
		return [`${f}${about(f)}`, `  uses: ${uses.map((u) => `${u}${about(u)}`).join("; ") || "no other project file"}`, `  used by: ${usedBy.map((u) => `${u}${about(u)}`).join("; ") || "no other project file"}`];
	});
}

/** Source files without notes for their current text, the most used by other source files first (a stop keeps the most useful). */
export function notesTodo(ws: string, index: CodeIndex): { file: string; text: string; hash: string }[] {
	const g = fileGraph(index);
	const usedBy = new Map<string, number>();
	for (const [from, to] of g) if (!isTestPath(from)) for (const f of to) usedBy.set(f, (usedBy.get(f) ?? 0) + 1);
	const out: { file: string; text: string; hash: string }[] = [];
	for (const file of Object.keys(index.files)) {
		if (isTestPath(file)) continue;
		let text: string;
		try {
			text = readFileSync(join(ws, file), "utf8");
		} catch {
			continue;
		}
		const hash = fileHash(text);
		if (index.notes?.[file]?.hash !== hash) out.push({ file, text, hash });
	}
	return out.sort((a, b) => (usedBy.get(b.file) ?? 0) - (usedBy.get(a.file) ?? 0) || a.file.localeCompare(b.file));
}

const PART_CHARS = 12_000;
const PART_DEFS = 40;
const MAX_PARTS = 8;

/** The prompts that describe one file: parts of at most 12k characters and 40 definitions, at most 8 parts. */
export function noteParts(file: string, text: string, syms: Sym[]): { prompt: string; names: string[] }[] {
	const lines = text.split("\n");
	const parts: { start: number; end: number }[] = [];
	let start = 1;
	while (start <= lines.length && parts.length < MAX_PARTS) {
		let end = start;
		let chars = 0;
		let defs = 0;
		while (end <= lines.length && chars + lines[end - 1].length < PART_CHARS && defs < PART_DEFS) {
			chars += lines[end - 1].length + 1;
			if (syms.some((s) => s.line === end)) defs++;
			end++;
		}
		if (end === start) end++; // one line longer than a part
		parts.push({ start, end: end - 1 });
		start = end;
	}
	return parts.map((p, i) => {
		const names = syms.filter((s) => s.line >= p.start && s.line <= p.end).map((s) => (s.parent ? `${s.parent}.${s.name}` : s.name));
		const prompt =
			`This is ${parts.length > 1 ? `part ${i + 1} of ${parts.length} of ` : ""}the file ${file} in a code project. Describe it for a search index, so that someone looking for this code by what it does finds it.\n\n` +
			`\`\`\`\n${lines.slice(p.start - 1, p.end).join("\n")}\n\`\`\`\n\n` +
			"Answer in exactly this form, in plain English, and nothing else:\n" +
			"FILE: <what the whole file is for, one sentence>\n" +
			(names.length
				? `<name>: <what it does: its job, what it checks, the errors it raises; at most 25 words>\nOne line for each of: ${names.join(", ")}`
				: "");
		return { prompt, names };
	});
}

/** The notes in a reply: the FILE line and one line per listed definition (other lines are ignored). */
export function parseNotes(reply: string, names: string[]): { about: string; defs: Record<string, string> } {
	let about = "";
	const defs: Record<string, string> = {};
	for (const line of reply.split("\n")) {
		const m = /^\s*(?:[-*]\s*)?\**`?([\w$.]+)`?\**\s*[:\u2014-]\s*(.{3,})$/.exec(line);
		if (!m) continue;
		const said = m[2].replaceAll("`", "").trim().slice(0, 240);
		if (m[1].toUpperCase() === "FILE") about ||= said;
		else {
			const hit = names.find((n) => n === m[1]) ?? names.find((n) => n.split(".").pop() === m[1].split(".").pop());
			if (hit && !defs[hit]) defs[hit] = said;
		}
	}
	return { about, defs };
}

