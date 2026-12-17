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

/** Split on unquoted newline, ; && || | (good enough for classification, not execution). */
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
		} else if (c === "\n" || c === ";" || c === "|" || (c === "&" && cmd[i + 1] === "&")) {
			if (cmd[i + 1] === c) i++;
			parts.push(cur);
			cur = "";
		} else cur += c;
	}
	parts.push(cur);
	return parts;
}

export function simpleCommands(cmd: string): Array<{ raw: string; words: string[] }> {
	return splitTop(cmd)
		.map((raw) => ({ raw: raw.trim(), words: (raw.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^(['"])([\s\S]*)\1$/, "$2")) }))
		.filter((c) => c.words.length > 0);
}

/** A dry run re-executes model text in the sandbox, so it must not contain anything that runs code. */
const UNSAFE_DRY = /\$\(|`|[<>]\(|>|&|(^|\s)-(exec|execdir|ok|okdir|fprint\w*|fls)\b/;

function operands(words: string[]): string[] {
	return words.slice(1).filter((w) => !w.startsWith("-") && !/^\d*[<>]/.test(w));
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

export function classifyBash(cmd: string, fs: FsInfo): Danger[] {
	const out: Danger[] = [];
	for (const { raw, words } of simpleCommands(cmd)) {
		const prog = words[0].replace(/^.*\//, "");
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
		} else if (/^(python3?|node)$/.test(prog) && /(os\.remove|os\.unlink|os\.rmdir|shutil\.rmtree|\.unlink\(|\.rmtree\(|rmSync|unlinkSync|rmdirSync)/.test(args)) {
			out.push({ kind: "delete", what: `deletes files from inline ${prog} code`, paths: [] });
		}
		// `>` onto an existing user file wipes it (">>" appends and is fine).
		for (const m of words.join(" ").matchAll(/(?:^|[^>&\d])>\|?\s*([^\s>&|;<]+)/g)) {
			const t = m[1];
			if (t !== "/dev/null" && fs.kind(t) === "file" && !fs.harmless(t)) {
				out.push({ kind: "overwrite", what: `replaces the whole content of existing ${t} with '>'`, paths: [t] });
			}
		}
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
	const lines = cmd.split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		out.push(lines[i]);
		for (const m of lines[i].matchAll(/(?<!<)<<(?!<)-?\s*(['"]?)(\w+)\1/g)) {
			i++;
			while (i < lines.length && lines[i].trim() !== m[2]) i++;
		}
	}
	return out.join("\n");
}
