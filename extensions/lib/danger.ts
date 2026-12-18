/**
 * Destructive-action detection. Small models delete, overwrite and reset casually; every such
 * action on the user's existing work must be approved by a user who has read what it does.
 * This module decides WHAT is destructive, describes it in harness-written words, and plans
 * the dry-run that measures it. The safety extension runs the dry-run and the dialog.
 */

export type DangerKind = "delete" | "overwrite" | "discard" | "history" | "wipe" | "permissions" | "data";

export interface Danger {
	kind: DangerKind;
	/** Plain-English, one line, written by the harness (never by the model). */
	what: string;
	/** Paths the action touches, when they could be parsed. */
	paths: string[];
	/** For git clean / find -delete: the dry-run command that lists what would go. */
	dryRun?: string;
}

export interface FsInfo {
	/** What is at this path (relative to the workspace) right now. */
	kind(p: string): "file" | "dir" | null;
	/** True when losing this path cannot hurt the user: made by the model this session, a cache, private /tmp. */
	harmless(p: string): boolean;
}

/** Split on unquoted newline, ; && || | |& & (good enough for classification, not execution). */
function splitTop(cmd: string): string[] {
	const parts: string[] = [];
	let cur = "";
	let quote = "";
	for (let i = 0; i < cmd.length; i++) {
		const c = cmd[i];
		if (quote) {
			cur += c;
			if (c === quote) quote = "";
			else if (c === "\\" && quote === '"') cur += cmd[++i] ?? "";
		} else if (c === "'" || c === '"') {
			quote = c;
			cur += c;
		} else if (c === "\\") {
			cur += c + (cmd[++i] ?? "");
		} else if (c === "|" && cmd[i - 1] === ">") {
			cur += c; // `>|` is a redirection
		} else if (c === "&" && (cmd[i + 1] === ">" || cmd[i - 1] === ">" || cmd[i - 1] === "<")) {
			cur += c; // `&>`, `2>&1`, `<&3` are redirections
		} else if (c === "\n" || c === ";" || c === "|" || c === "&") {
			// `make & rm x` runs two commands: a single & ends one as surely as ;
			if (cmd[i + 1] === c || (c === "|" && cmd[i + 1] === "&")) i++;
			parts.push(cur);
			cur = "";
		} else cur += c;
	}
	parts.push(cur);
	return parts;
}

/** A redirection of one simple command: `2>err.log` is { fd: "2", op: ">", target: "err.log" }. */
export interface Redirect {
	/** The descriptor written right before the operator, "" when none. */
	fd: string;
	op: string;
	target: string;
}

/**
 * One simple command split the way a shell splits it: quotes group and are removed, a backslash escapes, and a
 * redirection is its own part even when glued to a word (`gen.py>src/mod.py`). Words never hold a redirection or its
 * target. Arithmetic, command and process substitution (`$((a > b))`, `$(...)`, `>(...)`) and `[[ a > b ]]` stay words.
 */
export function shellParts(raw: string): { words: string[]; redirects: Redirect[] } {
	const words: string[] = [];
	const redirects: Redirect[] = [];
	const op = /&>>|&>|<<<|<<-|<<|<>|<&|>>|>\||>&|<|>/y;
	let i = 0;
	/** The index just past the group that opens at `at` (a parenthesis or a backquote): quotes and nesting included. */
	const groupEnd = (at: number): number => {
		let depth = 0;
		for (let j = at; j < raw.length; j++) {
			const c = raw[j];
			if (c === "\\") j++;
			else if (raw[at] === "`") {
				if (c === "`" && j > at) return j + 1;
			} else if (c === "'") {
				const k = raw.indexOf("'", j + 1);
				j = k < 0 ? raw.length : k;
			} else if (c === '"') {
				for (j++; j < raw.length && raw[j] !== '"'; j++) if (raw[j] === "\\") j++;
			} else if (c === "(") depth++;
			else if (c === ")" && --depth === 0) return j + 1;
		}
		return raw.length;
	};
	/** The word that starts at i, up to a blank (or a redirection, when `stop`); null when none starts there. */
	const word = (stop: boolean): string | null => {
		let text = "";
		let found = false;
		while (i < raw.length && !/\s/.test(raw[i])) {
			const c = raw[i];
			const next = raw[i + 1] ?? "";
			if (c === "\\" && next === "\n") {
				i += 2; // a line continuation is no character at all
				continue;
			}
			if (c === "'") {
				const k = raw.indexOf("'", i + 1);
				const end = k < 0 ? raw.length : k;
				text += raw.slice(i + 1, end);
				i = end + 1;
			} else if (c === '"') {
				for (i++; i < raw.length && raw[i] !== '"'; i++) {
					if (raw[i] === "\\" && '"\\$`'.includes(raw[i + 1] ?? "x")) i++;
					text += raw[i] ?? "";
				}
				i++;
			} else if (c === "\\") {
				text += next;
				i += 2;
			} else if (c === "`" || ((c === "$" || c === "<" || c === ">") && next === "(") || (c === "(" && next === "(" && !found)) {
				const end = groupEnd(c === "`" || c === "(" ? i : i + 1);
				text += raw.slice(i, end);
				i = end;
			} else if (stop && (c === "<" || c === ">" || (c === "&" && next === ">"))) {
				break;
			} else {
				text += c;
				i++;
			}
			found = true;
		}
		return found ? text : null;
	};
	while (i < raw.length) {
		if (/\s/.test(raw[i])) {
			i++;
			continue;
		}
		const start = i;
		// Inside [[ ]] a < or > compares strings.
		const w = word(!(words[0] === "[[" && !words.includes("]]")));
		op.lastIndex = i;
		const m = i < raw.length && !/\s/.test(raw[i]) ? op.exec(raw) : null;
		if (!m) {
			if (w !== null) words.push(w);
			else if (i === start) i++; // never loop without progress
			continue;
		}
		// A word of digits right before the operator is its descriptor (`2>err`); any other word stays a word (`a.py>b`).
		let fd = "";
		if (w !== null) {
			if (/^\d+$/.test(raw.slice(start, i))) fd = w;
			else words.push(w);
		}
		i += m[0].length;
		while (raw[i] === " " || raw[i] === "\t") i++;
		redirects.push({ fd, op: m[0], target: word(true) ?? "" });
	}
	return { words, redirects };
}

/** Whether a redirection writes a file: not a descriptor copy (`2>&1`), not /dev/null, not an input. */
export function writesTo(r: Redirect): boolean {
	if (!r.target || r.target === "/dev/null") return false;
	if (r.op === ">&") return !/^(?:\d+-?|-)$/.test(r.target);
	return [">", ">>", ">|", "&>", "&>>"].includes(r.op);
}

export function simpleCommands(cmd: string): Array<{ raw: string; words: string[]; redirects: Redirect[] }> {
	return splitTop(cmd)
		.map((raw) => ({ raw: raw.trim(), ...shellParts(raw) }))
		.filter((c) => c.words.length > 0 || c.redirects.length > 0);
}

/** A dry run re-executes model text in the sandbox, so it must not contain anything that runs code. */
const UNSAFE_DRY = /\$\(|`|[<>]\(|>|&|(^|\s)-(exec|execdir|ok|okdir|fprint\w*|fls)\b/;

function operands(words: string[]): string[] {
	return words.slice(1).filter((w) => !w.startsWith("-"));
}

const GLOB = /[*?[\]$`~{]/;

/** Deleting these only hurts when they are pre-existing user files; literal paths that do not exist are no-ops. */
function allHarmless(paths: string[], fs: FsInfo): boolean {
	return paths.length > 0 && paths.every((p) => fs.harmless(p) || (!GLOB.test(p) && fs.kind(p) === null));
}

const GIT_RULES: Array<[RegExp, DangerKind, string]> = [
	[/^reset\b.*--hard/, "discard", "throws away all uncommitted changes (git reset --hard)"],
	[/^checkout\b.*(\s--(\s|$)|\s\.$)/, "discard", "throws away uncommitted edits (git checkout --)"],
	[/^restore\b(?!.*--staged)/, "discard", "throws away uncommitted edits (git restore)"],
	[/^stash\s+(drop|clear)/, "discard", "deletes stashed work (git stash drop/clear)"],
	[/^branch\b.*\s-D\b/, "history", "force-deletes a branch (git branch -D)"],
	[/^push\b.*(--force|\s-f\b)/, "history", "overwrites remote history (git push --force)"],
	[/^(rebase|filter-branch|filter-repo)\b/, "history", "rewrites commit history"],
	[/^commit\b.*--amend/, "history", "rewrites the last commit (git commit --amend)"],
	[/^(reflog\s+expire|gc\b.*--prune)/, "history", "permanently drops unreachable commits"],
];

const INTERPRETER = /^(?:python(?:\d+(?:\.\d+)*)?|node)$/;
const INLINE_DELETE = /(os\.remove|os\.unlink|os\.rmdir|shutil\.rmtree|\.unlink\(|\.rmtree\(|rmSync|unlinkSync|rmdirSync)/;

/** The program a command runs, past `VAR=x` assignments and `env` with its options, and where it sits in `words`. */
function program(words: string[]): { prog: string; at: number } {
	let i = 0;
	while (i < words.length && /^\w+=/.test(words[i])) i++;
	if ((words[i] ?? "").replace(/^.*\//, "") === "env") {
		for (i++; i < words.length; i++) {
			if (/^(?:-u|--unset|-C|--chdir)$/.test(words[i])) i++;
			else if (!/^-|^\w+=/.test(words[i])) break;
		}
	}
	return { prog: (words[i] ?? "").replace(/^.*\//, ""), at: Math.min(i, words.length) };
}

/** The code given on the command line: Python's -c (also -Ic), Node's -e/-p. */
function inlineCode(words: string[]): string {
	const i = words.findIndex((w, k) => k > 0 && /^-(?:\w*c|e|p)$|^--(?:eval|print)$/.test(w));
	return i > 0 ? (words[i + 1] ?? "") : "";
}

/** Code without its string literals and comments: what it says is data; only what it calls can delete. */
function codeOnly(code: string, prog: string): string {
	const bare = code.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
	return bare.replace(prog === "node" ? /\/\/.*$/gm : /#.*$/gm, "");
}

export function classifyBash(cmd: string, fs: FsInfo): Danger[] {
	const out: Danger[] = [];
	const { text, docs } = splitHeredocs(cmd);
	for (const { raw, words: all, redirects } of simpleCommands(text)) {
		// `FOO=1 rm x` and `env -u X rm x` run rm.
		const { prog, at } = program(all);
		const words = all.slice(at);
		const args = words.slice(1).join(" ");
		const ops = operands(words);
		if (["rm", "rmdir", "unlink", "shred"].includes(prog)) {
			if (!allHarmless(ops, fs)) out.push({ kind: "delete", what: `deletes ${ops.join(", ") || "files"}${/(^|\s)-\w*r/i.test(args) ? " (recursively)" : ""}`, paths: ops });
		} else if (prog === "find" && /(^|\s)-delete\b|-exec(dir)?\s+(rm|shred|unlink)\b/.test(args)) {
			const dry = raw.replace(/(^|\s)-delete\b/g, "$1-print");
			out.push({ kind: "delete", what: `deletes every file matched by: find ${args}`, paths: [], dryRun: UNSAFE_DRY.test(dry) ? undefined : dry });
		} else if (prog === "truncate") {
			if (!allHarmless(ops, fs)) out.push({ kind: "overwrite", what: `empties ${ops.join(", ")}`, paths: ops });
		} else if ((prog === "mv" || prog === "cp") && ops.length >= 2) {
			const target = ops.at(-1) as string;
			const hit = fs.kind(target) === "dir" ? ops.slice(0, -1).map((s) => `${target.replace(/\/$/, "")}/${s.replace(/\/$/, "").replace(/^.*\//, "")}`) : [target];
			const lost = hit.filter((p) => fs.kind(p) === "file" && !fs.harmless(p));
			if (lost.length) out.push({ kind: "overwrite", what: `${prog === "mv" ? "moves" : "copies"} onto existing ${lost.join(", ")}, replacing ${lost.length > 1 ? "them" : "it"}`, paths: lost });
		} else if (prog === "git") {
			if (/^rm\b/.test(args)) {
				const p = ops.slice(1);
				if (!allHarmless(p, fs)) out.push({ kind: "delete", what: `deletes ${p.join(", ")} (git rm)`, paths: p });
			} else if (/^clean\b/.test(args)) {
				if (/(^|\s)(-\w*f|--force)/.test(args)) {
					const dry = raw.replace(/--force/g, "-n").replace(/(\s)-(\w*)f(\w*)/g, "$1-$2n$3");
					out.push({ kind: "delete", what: "deletes untracked files (git clean)", paths: [], dryRun: UNSAFE_DRY.test(dry) ? undefined : dry });
				}
			} else {
				for (const [re, kind, what] of GIT_RULES) if (re.test(args)) out.push({ kind, what, paths: [] });
			}
		} else if (["dd", "mkfs", "wipefs"].includes(prog) || prog.startsWith("mkfs.")) {
			out.push({ kind: "wipe", what: `raw write (${prog}) that can wipe a file completely`, paths: [] });
		} else if ((prog === "chmod" || prog === "chown") && /(^|\s)-\w*R/.test(args)) {
			out.push({ kind: "permissions", what: `recursively changes ownership/permissions (${prog} -R)`, paths: ops.slice(1) });
		} else if (/^(sqlite3?|psql|mysql)$/.test(prog) && /\b(drop|delete\s+from|truncate)\b/i.test(args)) {
			out.push({ kind: "data", what: "deletes database data (DROP/DELETE/TRUNCATE)", paths: [] });
		} else if (INTERPRETER.test(prog) && INLINE_DELETE.test(codeOnly(inlineCode(words), prog))) {
			// Seen live (iceberg-4701, dev): `python3 -c 'content = """...shutil.rmtree(d)..."""; open(f, "w").write(content)'`
			// writes a script that mentions rmtree; it deletes nothing. Strings and comments are data.
			out.push({ kind: "delete", what: `deletes files from inline ${prog} code`, paths: [] });
		}
		// `>` onto an existing user file wipes it, from any descriptor (`2>f` too); ">>" appends and is fine.
		for (const r of redirects) {
			const t = r.target;
			if (writesTo(r) && !r.op.endsWith(">>") && fs.kind(t) === "file" && !fs.harmless(t)) {
				out.push({ kind: "overwrite", what: `replaces the whole content of existing ${t} with '${r.fd}${r.op}'`, paths: [t] });
			}
		}
	}
	// A heredoc is data, unless the command it feeds runs it: a shell runs its body, Python and Node run theirs.
	for (const { line, body } of docs) {
		const feeds = simpleCommands(line).find((c) => c.redirects.some((r) => r.op === "<<" || r.op === "<<-"));
		const { prog } = program(feeds?.words ?? []);
		if (/^(?:ba|da|z|k)?sh$/.test(prog)) out.push(...classifyBash(body, fs));
		else if (INTERPRETER.test(prog) && INLINE_DELETE.test(codeOnly(body, prog))) out.push({ kind: "delete", what: `deletes files from inline ${prog} code`, paths: [] });
	}
	return out;
}

function lines(text: string): string[] {
	return text.split("\n").filter((l) => l.trim() !== "");
}

/** Lines of `before` that no longer appear in `after` (multiset, whitespace-trimmed). */
export function removedLines(before: string, after: string): string[] {
	const remaining = new Map<string, number>();
	for (const l of lines(after)) remaining.set(l.trim(), (remaining.get(l.trim()) ?? 0) + 1);
	const gone: string[] = [];
	for (const l of lines(before)) {
		const n = remaining.get(l.trim()) ?? 0;
		if (n > 0) remaining.set(l.trim(), n - 1);
		else gone.push(l);
	}
	return gone;
}

/** Full rewrite of an existing file that drops most of it. Normal rewrites pass. */
export function classifyRewrite(path: string, before: string, after: string): Danger | null {
	const total = lines(before).length;
	const lost = removedLines(before, after).length;
	if (total >= 10 && lost >= Math.max(10, total * 0.5)) {
		return { kind: "overwrite", what: `rewrites ${path}, removing ${lost} of its ${total} lines`, paths: [path] };
	}
	return null;
}

export function classifyEdit(path: string, edits: Array<{ oldText?: string; newText?: string }>): Danger | null {
	const lost = edits.reduce((n, e) => n + removedLines(e.oldText ?? "", e.newText ?? "").length, 0);
	if (lost >= 30) return { kind: "overwrite", what: `edit removes ${lost} lines from ${path}`, paths: [path] };
	return null;
}

/**
 * The dry-run for one danger, as a bash script run inside the sandbox with `paths` as $@.
 * It prints the impact for the user and ends with `COUNT=<n>` (items that would be lost).
 * Returns null when nothing can be measured without running the action itself.
 */
export function impactScript(d: Danger): string | null {
	if (d.dryRun) return `out=$(${d.dryRun} 2>&1); n=$(printf '%s' "$out" | grep -c .); echo "• dry run lists $n item(s):"; printf '%s\\n' "$out" | head -12 | sed 's/^/    /'; echo "COUNT=$n"`;
	if (d.kind === "discard") {
		return `git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "• not a git repository"; exit 0; }
n=$(git status --porcelain | grep -vc '^??'); echo "• $n file(s) with uncommitted changes would lose them:"
git status --porcelain | grep -v '^??' | head -12 | sed 's/^/    /'; git diff HEAD --shortstat | sed 's/^ */    /'; echo "COUNT=$n"`;
	}
	if (d.paths.length) {
		return `total=0; IFS=$'\\n'
for a in "$@"; do for p in $a; do
  if [ -e "$p" ] || [ -L "$p" ]; then n=$(find "$p" -type f 2>/dev/null | wc -l); total=$((total+n)); echo "• $p: $n file(s), $(du -sh -- "$p" 2>/dev/null | cut -f1)"
  else echo "• $p: does not exist"; fi
done; done
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "• git: $(git ls-files -- "$@" 2>/dev/null | wc -l) tracked (restorable from the last commit), $(git status --porcelain -- "$@" 2>/dev/null | wc -l) with uncommitted changes (NOT restorable from git)"
else echo "• not a git repository: git cannot restore them"; fi
for a in "$@"; do for p in $a; do find "$p" -type f 2>/dev/null; done; done | head -12 | sed 's/^/    /'
echo "COUNT=$total"`;
	}
	return null;
}

const VERB: Record<DangerKind, string> = { delete: "delete", overwrite: "overwrite", discard: "discard", history: "rewrite", wipe: "wipe", permissions: "chmod", data: "drop" };

/** What the user types to approve: short, and only knowable by reading the measured impact. */
export function confirmPhrase(dangers: Danger[], count: number | null): string {
	const verb = VERB[dangers[0]?.kind ?? "delete"];
	return count !== null && count > 0 ? `${verb} ${count}` : `${verb} anyway`;
}

export function reasonProblem(reason: unknown): string | null {
	const r = String(reason ?? "").trim();
	if (!r) return "is missing";
	if (r.split(/\s+/).length < 8) return "is too short: write at least one full sentence";
	return null;
}

/**
 * The command without heredoc bodies (data, not commands). The line that opens a heredoc is kept whole: in
 * `cat <<EOF >> tests/t.py` the redirect after the marker is what writes the file (seen live, iceberg-4096: that form
 * slipped past the "nothing can change yet" gate, `cat >> f <<EOF` did not). `<<<` here-strings are not heredocs.
 */
export function withoutHeredocBodies(cmd: string): string {
	return splitHeredocs(cmd).text;
}

/** The command without its heredoc bodies (withoutHeredocBodies), and each body with the line that opened it. */
export function splitHeredocs(cmd: string): { text: string; docs: Array<{ line: string; body: string }> } {
	const lines = cmd.split("\n");
	const out: string[] = [];
	const docs: Array<{ line: string; body: string }> = [];
	let quote = ""; // a quote the line before left open: `python3 -c "` then `x = 1 << 3` is no heredoc
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		out.push(line);
		const markers: string[] = [];
		let arith = 0; // inside (( )): << shifts bits
		for (let j = 0; j < line.length; j++) {
			const c = line[j];
			if (quote) {
				if (c === "\\" && quote === '"') j++;
				else if (c === quote) quote = "";
			} else if (c === "'" || c === '"') quote = c;
			else if (c === "\\") j++;
			else if (c === "#" && (j === 0 || /[\s;&|(]/.test(line[j - 1]))) break;
			else if (line.startsWith("((", j)) {
				arith++;
				j++;
			} else if (arith && line.startsWith("))", j)) {
				arith--;
				j++;
			} else if (line.startsWith("<<<", j)) j += 2;
			else if (!arith && line.startsWith("<<", j)) {
				const m = /^<<-?[ \t]*(?:'(\w+)'|"(\w+)"|\\?(\w+))/.exec(line.slice(j));
				if (m) markers.push(m[1] ?? m[2] ?? m[3]);
				j += m ? m[0].length - 1 : 1;
			}
		}
		for (const marker of markers) {
			const start = ++i;
			while (i < lines.length && lines[i].trim() !== marker) i++;
			docs.push({ line, body: lines.slice(start, i).join("\n") });
		}
	}
	return { text: out.join("\n"), docs };
}
