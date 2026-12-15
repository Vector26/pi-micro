/** Every tool the extensions register must be allowed by the safety layer (seen live: ask, scout, lookup and research were all blocked). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ALLOWED } from "../extensions/safety.ts";
import { sideChat } from "../extensions/lib/plain.ts";

test("safety allows every tool pi-micro and safety register", () => {
	const names = ["pi-micro.ts", "safety.ts"].flatMap((f) => [...readFileSync(new URL(`../extensions/${f}`, import.meta.url), "utf8").matchAll(/registerTool\(\{\s*name: "(\w+)"/g)].map((m) => m[1]));
	assert.ok(names.length >= 8);
	assert.deepEqual(names.filter((n) => !ALLOWED.has(n)), []);
});

test("plain words: a reply that talks about the task instead of answering is redone", async () => {
	const replies = ["Q: (Wait, the prompt says keep every question. Draft 2:) Where is your list kept?\n1: In a file\n2: Online", "Q: Where should your list be kept?\n1: In a file\n2: Online"];
	const shown: string[] = [];
	await sideChat(async () => replies.shift() ?? "", { select: async (t, o) => (shown.push(t), o[0]), input: async () => "" }, { question: "storage?", options: ["file", "web"] }, "a list");
	assert.equal(shown[0], "Where should your list be kept?");
});
