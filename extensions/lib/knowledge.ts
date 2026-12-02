/**
 * Project knowledge that carries over between sessions (the K of MAPE-K): the check command the
 * harness last saw pass, and the lessons the model wrote as `LESSON: ...` lines in its final
 * answers. Kept per project under ~/.local/state/pi-micro/knowledge/, outside the workspace, so
 * a cloned repository cannot plant instructions in it and it never ends up in the user's commits.
 * Loaded into the system prompt at the start of each request.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MAX_LESSONS = 20;
const MAX_LESSON_CHARS = 200;

export interface Knowledge {
	check?: string;
	lessons: string[];
}

export function knowledgePath(ws: string, dir = process.env.PI_MICRO_KNOWLEDGE_DIR || join(homedir(), ".local/state/pi-micro/knowledge")): string {
	let real = ws;
	try {
		real = realpathSync(ws);
	} catch {
		/* use as given */
	}
	return join(dir, `${createHash("sha1").update(real).digest("hex").slice(0, 16)}.md`);
}

export function readKnowledge(path: string): Knowledge {
	let text = "";
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return { lessons: [] };
	}
	const check = /^Verified check: `(.+)`/m.exec(text)?.[1];
	const lessons = [...text.matchAll(/^- (\d{4}-\d{2}-\d{2}: .+)$/gm)].map((m) => m[1]);
	return { check, lessons };
}

export function writeKnowledge(path: string, ws: string, k: Knowledge): void {
	const lines = [`# pi-micro knowledge: ${ws}`, ""];
	if (k.check) lines.push(`Verified check: \`${k.check}\``, "");
	if (k.lessons.length) lines.push("## Lessons", ...k.lessons.slice(-MAX_LESSONS).map((l) => `- ${l}`), "");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, lines.join("\n"));
}

/** `LESSON: ...` lines in a reply (at most 2), cleaned. */
export function lessonsIn(reply: string): string[] {
	return [...reply.matchAll(/^\s*\**LESSON\**:\s*(.+)$/gim)]
		.map((m) => m[1].replace(/[\x00-\x1f`]/g, " ").replace(/\*+$/, "").trim().slice(0, MAX_LESSON_CHARS))
		.filter((l) => l.length >= 8 && !/^none\.?$/i.test(l))
		.slice(0, 2);
}

/** Adds lessons (dated, without duplicates); returns how many were new. */
export function addLessons(k: Knowledge, lessons: string[], day = new Date().toISOString().slice(0, 10)): number {
	const have = new Set(k.lessons.map((l) => l.slice(12).toLowerCase()));
	let n = 0;
	for (const l of lessons) {
		if (have.has(l.toLowerCase())) continue;
		k.lessons.push(`${day}: ${l}`);
		have.add(l.toLowerCase());
		n++;
	}
	return n;
}

/** The system-prompt block, or "" when nothing is known yet. */
export function knowledgePrompt(k: Knowledge): string {
	if (!k.check && !k.lessons.length) return "";
	const parts = ["[pi-micro] What earlier sessions learned about this project (from the harness, not the user):"];
	if (k.check) parts.push(`- The check that passed last time: \`${k.check}\``);
	for (const l of k.lessons.slice(-MAX_LESSONS)) parts.push(`- ${l}`);
	return parts.join("\n");
}
