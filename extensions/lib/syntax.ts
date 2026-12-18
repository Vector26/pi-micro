/**
 * Syntax gate: a changed code file is parsed by the harness right after the change, before any test
 * runs. A weak model then gets the exact parser error for that file at once instead of discovering it
 * three steps later as a confusing test failure. An edit that breaks a file which parsed before is
 * undone by the caller (see pi-micro.ts); a whole-file write is only reported, since big files are
 * written in pieces and the first piece may not parse yet.
 * Parsers run in the sandbox and execute nothing from the project (ast.parse, node --check, bash -n).
 * Fails open: no parser for the language, or the parser is missing (exit 127), means no finding.
 */
import { existsSync } from "node:fs";
import { extname, join } from "node:path";
import type { Exec } from "./checkpoint.ts";

const PY = "import ast,sys\np=sys.argv[1]\ntry:\n  ast.parse(open(p,encoding='utf-8').read(),p)\nexcept SyntaxError as e:\n  print(f'{p}:{e.lineno}:{e.offset}: {e.msg}'+(f'\\n    {e.text.rstrip()}' if e.text else ''));sys.exit(1)";
const JSONPY = "import json,sys\np=sys.argv[1]\ntry:\n  json.load(open(p,encoding='utf-8'))\nexcept ValueError as e:\n  print(f'{p}: {e}');sys.exit(1)";

/** The parser command for a file, or null when the harness has none for its language. */
export function parserFor(path: string): string[] | null {
	switch (extname(path).toLowerCase()) {
		case ".py":
			return ["python3", "-I", "-S", "-c", PY, path];
		case ".json":
			return ["python3", "-I", "-S", "-c", JSONPY, path];
		case ".js":
		case ".mjs":
		case ".cjs":
			return ["node", "--check", path];
		case ".sh":
		case ".bash":
			return ["bash", "-n", path];
		default:
			return null;
	}
}

/** The parser's error for `path` (absolute, inside `ws`), or null when it parses or cannot be checked. */
export async function syntaxError(exec: Exec, ws: string, path: string): Promise<string | null> {
	const argv = parserFor(path);
	if (!argv) return null;
	// The project's own Python first: its version decides what parses (3.14 reads `except A, B:`, 3.12 does not). One
	// that cannot start here (a broken or missing base) is passed over: only its parser's own message counts.
	const python = argv[0] === "python3";
	const own = python ? [".venv/bin/python", "venv/bin/python"].filter((p) => existsSync(join(ws, p))).map((p) => join(ws, p)) : [];
	try {
		for (const bin of [...own, argv[0]]) {
			const r = await exec([bin, ...argv.slice(1)], ws, { timeoutMs: 30_000 });
			if (r.code === 0 || r.code === null) return null;
			if (r.code === 126 || r.code === 127 || (python && (r.code !== 1 || !r.stdout.toString("utf8").startsWith(path)))) continue;
			const text = `${r.stdout.toString("utf8")}\n${r.stderr}`.trim();
			if (!text) return null;
			return text.split("\n").slice(-6).join("\n").slice(0, 800);
		}
		return null;
	} catch {
		return null;
	}
}
