/**
 * Exact "who uses what" from SCIP indexes (https://github.com/sourcegraph/scip): a compiler-grade indexer
 * (scip-python, scip-typescript, scip-java, ...) resolves every name to the one definition it means, so callers and
 * references are facts, not text matches. Read with a minimal protobuf decoder (no dependency): only the fields used.
 * Languages without an indexer on this machine keep the regex graph of lib/index.ts.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Definitions and uses by SCIP symbol: "file:line" (1-based). */
export interface ScipData {
	defs: Record<string, string>;
	uses: Record<string, string[]>;
	/** Each file's index stamp (mtime:size) when the indexer read it: a file changed since has its uses read again by name. */
	stamps?: Record<string, string>;
}

class Reader {
	pos = 0;
	readonly buf: Uint8Array;
	constructor(buf: Uint8Array) {
		this.buf = buf;
	}
	get done(): boolean {
		return this.pos >= this.buf.length;
	}
	varint(): number {
		let r = 0;
		let shift = 0;
		for (;;) {
			const b = this.buf[this.pos++];
			if (b === undefined) throw new Error("scip: truncated varint");
			r += (b & 0x7f) * 2 ** shift;
			if (b < 0x80) return r;
			shift += 7;
		}
	}
	bytes(): Uint8Array {
		const n = this.varint();
		const out = this.buf.subarray(this.pos, this.pos + n);
		this.pos += n;
		return out;
	}
	skip(wire: number): void {
		if (wire === 0) this.varint();
		else if (wire === 1) this.pos += 8;
		else if (wire === 2) this.bytes();
		else if (wire === 5) this.pos += 4;
		else throw new Error(`scip: unknown wire type ${wire}`);
	}
	/** Each field of this message: number, wire type. */
	*fields(): Generator<[number, number]> {
		while (!this.done) {
			const tag = this.varint();
			yield [Math.floor(tag / 8), tag % 8];
		}
	}
}

const text = new TextDecoder();
const DEFINITION = 1;

/** Index{documents=2}; Document{relative_path=1, occurrences=2}; Occurrence{range=1, symbol=2, symbol_roles=3}. */
export function readScip(buf: Uint8Array, into: ScipData = { defs: {}, uses: {} }): ScipData {
	const index = new Reader(buf);
	for (const [field, wire] of index.fields()) {
		if (field !== 2 || wire !== 2) {
			index.skip(wire);
			continue;
		}
		const doc = new Reader(index.bytes());
		let path = "";
		const occ: { line: number; symbol: string; roles: number }[] = [];
		for (const [f, w] of doc.fields()) {
			if (f === 1 && w === 2) path = text.decode(doc.bytes());
			else if (f === 2 && w === 2) {
				const o = new Reader(doc.bytes());
				let line = -1;
				let symbol = "";
				let roles = 0;
				for (const [g, x] of o.fields()) {
					if (g === 1 && x === 2) {
						const r = new Reader(o.bytes());
						line = r.done ? -1 : r.varint();
					} else if (g === 1 && x === 0) {
						const v = o.varint();
						if (line < 0) line = v; // unpacked range: the first value is the start line
					} else if (g === 2 && x === 2) symbol = text.decode(o.bytes());
					else if (g === 3 && x === 0) roles = o.varint();
					else o.skip(x);
				}
				if (symbol && line >= 0 && !symbol.startsWith("local ")) occ.push({ line: line + 1, symbol, roles });
			} else doc.skip(w);
		}
		for (const o of occ) {
			const at = `${path}:${o.line}`;
			if (o.roles & DEFINITION) into.defs[o.symbol] ??= at;
			else (into.uses[o.symbol] ??= []).push(at);
		}
	}
	return into;
}

/** A SCIP symbol's descriptors (https://github.com/sourcegraph/scip/blob/main/scip.proto): name + kind, outermost first. */
export function descriptors(symbol: string): { name: string; kind: string }[] {
	// scheme, manager, package name, version, then descriptors (spaces inside backticks belong to names).
	let rest = symbol;
	for (let i = 0; i < 4; i++) rest = rest.slice(rest.indexOf(" ") + 1);
	const out: { name: string; kind: string }[] = [];
	const NAME = /^(?:`((?:[^`]|``)*)`|([\w$+\-]+))/;
	let i = 0;
	while (i < rest.length) {
		const ch = rest[i];
		if (ch === "(" || ch === "[") {
			// A parameter `(x)` or a type parameter `[T]`.
			const close = rest.indexOf(ch === "(" ? ")" : "]", i);
			if (close < 0) break;
			out.push({ name: rest.slice(i + 1, close).replaceAll("`", ""), kind: ch === "(" ? "parameter" : "typeParameter" });
			i = close + 1;
			continue;
		}
		const m = NAME.exec(rest.slice(i));
		if (!m) break;
		const name = (m[1] ?? m[2]).replaceAll("``", "`");
		i += m[0].length;
		const suffix = rest[i];
		if (suffix === "(") {
			// A method: `name(disambiguator).`
			const close = rest.indexOf(").", i);
			if (close < 0) break;
			out.push({ name, kind: "method" });
			i = close + 2;
		} else {
			out.push({ name, kind: { "/": "namespace", "#": "type", ".": "term", ":": "meta", "!": "macro" }[suffix] ?? "term" });
			i++;
		}
	}
	return out;
}

/** The name a SCIP symbol defines and the type it belongs to: `... \`pkg.schema\`/Schema#select().` -> select, Schema. */
export function symbolName(symbol: string): { name: string; parent?: string } | undefined {
	const d = descriptors(symbol);
	const last = d.at(-1);
	if (!last) return undefined;
	const owner = d.at(-2);
	const parent = owner && (owner.kind === "type" || (last.kind !== "parameter" && owner.kind === "method")) ? owner.name : undefined;
	return { name: last.name.split(".").pop() ?? last.name, ...(parent ? { parent: parent.split(".").pop() } : {}) };
}

/** Symbols that a lookup by name means: definitions of functions, methods, types and fields, not parameters. */
function lookable(symbol: string): boolean {
	const k = descriptors(symbol).at(-1)?.kind;
	return k === "method" || k === "type" || k === "term" || k === "macro";
}

/** Symbols whose name is `name` (or `Parent.name`). */
export function symbolsNamed(data: ScipData, name: string): string[] {
	const [a, b] = name.includes(".") ? [name.slice(0, name.lastIndexOf(".")).split(".").pop(), name.split(".").pop()] : [undefined, name];
	return Object.keys(data.defs).filter((s) => {
		if (!lookable(s)) return false;
		const n = symbolName(s);
		return n?.name === b && (!a || n.parent === a);
	});
}

/** Indexers this machine has, per language: found on PATH or in pi-micro's own tools folder. */
const INDEXERS: { lang: string; ext: RegExp; bin: string; args: (out: string) => string[] }[] = [
	{ lang: "Python", ext: /\.py$/, bin: "scip-python", args: (out) => ["index", "--quiet", "--project-name", "project", "--output", out] },
	{ lang: "TypeScript/JavaScript", ext: /\.[cm]?[jt]sx?$/, bin: "scip-typescript", args: (out) => ["index", "--infer-tsconfig", "--output", out] },
	{ lang: "Java", ext: /\.java$/, bin: "scip-java", args: (out) => ["index", "--output", out] },
	{ lang: "Go", ext: /\.go$/, bin: "scip-go", args: (out) => ["--output", out] },
];

export function toolsDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_MICRO_TOOLS_DIR || join(homedir(), ".local/state/pi-micro/tools");
}

function findBin(bin: string, env: NodeJS.ProcessEnv): string | undefined {
	const local = join(toolsDir(env), "node_modules/.bin", bin);
	if (existsSync(local)) return local;
	for (const dir of (env.PATH ?? "").split(":")) if (dir && existsSync(join(dir, bin))) return join(dir, bin);
	return undefined;
}

export interface ScipRun {
	lang: string;
	ok: boolean;
	note: string;
}

/**
 * Runs every indexer whose language the project has, each writing <outDir>/<bin>.scip, and reads them.
 * Static analysis only (no project code runs); fails open per language.
 */
export async function runScip(
	ws: string,
	files: string[],
	outDir: string,
	signal?: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
	timeoutMs = 30 * 60_000,
	background = false,
): Promise<{ data?: ScipData; runs: ScipRun[] }> {
	const runs: ScipRun[] = [];
	let data: ScipData | undefined;
	for (const ix of INDEXERS) {
		if (!files.some((f) => ix.ext.test(f))) continue;
		const bin = findBin(ix.bin, env);
		if (!bin) {
			runs.push({ lang: ix.lang, ok: false, note: `${ix.bin} not installed` });
			continue;
		}
		const out = join(outDir, `${ix.bin}.scip`);
		const code = await new Promise<number | null>((resolve) => {
			const p = spawn(bin, ix.args(out), { cwd: ws, stdio: "ignore", signal, timeout: timeoutMs, env });
			// In the background the indexer never keeps a finished session waiting.
			if (background) p.unref();
			p.on("error", () => resolve(-1));
			p.on("close", (c) => resolve(c));
		});
		if (code !== 0 || !existsSync(out)) {
			runs.push({ lang: ix.lang, ok: false, note: `${ix.bin} failed (exit ${code})` });
			continue;
		}
		try {
			data = readScip(readFileSync(out), data);
			runs.push({ lang: ix.lang, ok: true, note: ix.bin });
		} catch (e) {
			runs.push({ lang: ix.lang, ok: false, note: `${ix.bin}: unreadable output (${String(e).slice(0, 80)})` });
		}
	}
	return { data, runs };
}
