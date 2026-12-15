/**
 * Per-call safeguards for small models (the process itself is lib/flow.ts):
 *  - read-before-edit: an edit of a file the model has not seen (or whose edit just failed)
 *    is returned with the file's current text, which counts as the read
 *  - no accidental shrink: a write that drops most of a big file is stopped once (small models
 *    often write only the part they changed, deleting the rest of their own work)
 *  - no-repeat: the same call a third time with nothing changed in between is blocked
 * Whether work is proven is not inferred here: the harness runs the brief's check command
 * itself (lib/check.ts). This class records that files changed since that run (`dirty`)
 * and whether a test file changed during the current step (`stepTests`).
 * check() returns a block reason or null.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { writesFiles } from "./brief.ts";
import type { FileOps } from "./compact.ts";
import { removedLines } from "./danger.ts";
import { workspaceFile } from "./sandbox.ts";

const REPEAT_WINDOW = 12;

const EXCERPT_LINES = 400;
const EXCERPT_CHARS = 24_000;

/** A file's text for a block message, capped like the read tool caps its output. */
function excerpt(text: string): string {
	const lines = text.split("\n");
	let out = lines.slice(0, EXCERPT_LINES).join("\n");
	if (out.length > EXCERPT_CHARS) out = out.slice(0, EXCERPT_CHARS);
	const shown = out.split("\n").length;
	return shown < lines.length ? `${out}\n[... ${lines.length - shown} more lines: read with offset=${shown + 1}]` : out;
}

function stable(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
	if (v && typeof v === "object") {
		return `{${Object.keys(v as object)
			.sort()
			.map((k) => `${k}:${stable((v as Record<string, unknown>)[k])}`)
			.join(",")}}`;
	}
	return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : String(v);
}

export function fingerprint(tool: string, input: Record<string, unknown>): string {
	return `${tool}|${stable(input)}`;
}

export class GateTracker {
	cwd: string;
	readPaths = new Set<string>();
	written = new Set<string>();
	edited = new Set<string>();
	recent: string[] = [];
	/** Files changed since the harness last ran the check. */
	dirty = false;
	/** A test file changed during the current step. */
	stepTests = false;
	/** Code changes refused in the current step's TEST phase. */
	testBlocks = 0;
	/** Shrinking writes already warned about (path + content): a repeat is deliberate. */
	shrinkWarned = new Set<string>();
	errorStreak = 0;
	/** Blocks since the agenda last moved (drift signal). */
	blocks = 0;
	/**
	 * Tool calls after which an earlier result is clipped from what the model sees (the aging layer), or Infinity
	 * when nothing is clipped. A read that old is no longer on screen, so reading it again is not a repeat.
	 */
	clipAfter = Number.POSITIVE_INFINITY;
	/** Calls seen so far, and when each read last ran. */
	private calls = 0;
	private lastRead = new Map<string, number>();

	constructor(cwd: string) {
		this.cwd = cwd;
	}

	abs(p: unknown): string {
		const s = String(p ?? "").replace(/^@/, "");
		return isAbsolute(s) ? resolve(s) : resolve(this.cwd, s);
	}

	/** Agenda moved: drift counters restart. */
	onProgress(): void {
		this.blocks = 0;
	}

	/** A new step started. */
	onStep(): void {
		this.stepTests = false;
		this.testBlocks = 0;
	}

	/** @returns block reason, or null to allow */
	check(tool: string, input: Record<string, unknown>): string | null {
		if (tool === "edit" || tool === "write") {
			const path = this.abs(input.path);
			// Only files really inside the workspace are read here (on the host); anything else goes to the
			// sandboxed tool, which cannot see it either.
			const file = workspaceFile(this.cwd, path);
			// An edit must match the file's current text. Refusing alone gets ignored by small models
			// (they resend the same call), so the block hands over the text and counts as the read.
			// A whole-file write matches nothing; its risk is lost content, measured below.
			if (tool === "edit" && !this.readPaths.has(path) && file) {
				this.readPaths.add(path);
				return this.block(
					`Your edit was not applied: you have not seen the current text of ${String(input.path)} (never read, or an edit failed since). ` +
						`Here it is; redo the edit against exactly this text.\n${excerpt(readFileSync(file, "utf8"))}`,
				);
			}
			if (tool === "write" && file) {
				const before = readFileSync(file, "utf8");
				const after = String(input.content ?? "");
				const old = before.split("\n").length;
				const lost = removedLines(before, after).length;
				const key = `${path}\0${after}`;
				if (old >= 40 && after.split("\n").length < old * 0.6 && lost >= old * 0.5 && !this.shrinkWarned.has(key)) {
					this.shrinkWarned.add(key);
					return this.block(
						`This write replaces ${String(input.path)} (${old} lines) with ${after.split("\n").length} lines and deletes ${lost} of them. ` +
							"A write replaces the WHOLE file: to change part of it use edit (read it first), or write the complete file. If deleting that much is really intended, send the same write again.",
					);
				}
			}
		}
		// Seen live: with edit not offered yet, the model sent `# I'll use the edit tool.` as bash 120 times.
		if (tool === "bash" && onlyComments(String(input.command ?? ""))) {
			return this.block("That command is only comments, so it ran nothing. Do the step itself: call the tool it needs.");
		}
		const fp = fingerprint(tool, input);
		const seen = this.recent.filter((f) => f === fp).length;
		this.calls++;
		// Seen on a real bug (iceberg-4284): 24 of 26 refused re-reads were of files whose earlier read had been
		// clipped by aging; the model could no longer see the file and was told the result would be the same.
		const clipped = tool === "read" && this.calls - (this.lastRead.get(fp) ?? this.calls) > this.clipAfter;
		if (seen >= 2 && !clipped) {
			return this.block(
				`This exact ${tool} call already ran ${seen} times and nothing changed since. Its result will be the same. Do something different, or mark the task blocked with agenda op=block.`,
			);
		}
		return null;
	}

	block(reason: string): string {
		this.blocks++;
		return `[pi-micro gate] ${reason}`;
	}

	/** Record a call that was allowed to run (fingerprint window). */
	recordCall(tool: string, input: Record<string, unknown>): void {
		if (tool === "read") this.lastRead.set(fingerprint(tool, input), this.calls);
		this.recent.push(fingerprint(tool, input));
		if (this.recent.length > REPEAT_WINDOW) this.recent.shift();
	}

	/** Record a tool result; true when it changed files. */
	onResult(tool: string, input: Record<string, unknown>, isError: boolean, text: string): boolean {
		let changed = false;
		const failed = isError || /Command exited with code [1-9]/.test(text);
		if (tool === "read" && !failed) this.readPaths.add(this.abs(input.path));
		// The model edited from a stale memory of the file: it must look again before the next edit.
		if (tool === "edit" && failed) this.readPaths.delete(this.abs(input.path));
		if ((tool === "edit" || tool === "write") && !failed) {
			const path = this.abs(input.path);
			this.readPaths.add(path);
			(tool === "edit" ? this.edited : this.written).add(path);
			changed = true;
			// State changed: earlier identical reads/commands are legitimate again.
			this.recent = this.recent.filter((f) => !f.startsWith("bash|") && !f.startsWith("read|"));
		}
		// A failing command may still have written its files (cat > x.py ... && python3 x.py).
		if (tool === "bash" && writesFiles(String(input.command ?? ""))) changed = true;
		if (changed) this.dirty = true;
		if (tool === "bash" || tool === "edit" || tool === "write") this.errorStreak = failed ? this.errorStreak + 1 : 0;
		return changed;
	}

	/** Paths relative to cwd, for the compaction summary. */
	fileOps(): FileOps {
		const rel = (set: Set<string>) => new Set([...set].map((p) => relative(this.cwd, p) || p));
		return { read: rel(this.readPaths), written: rel(this.written), edited: rel(this.edited) };
	}
}

/** A shell command with no line to run: blank, or comments only. */
export function onlyComments(cmd: string): boolean {
	return !cmd.split("\n").some((l) => l.trim() && !l.trim().startsWith("#"));
}
