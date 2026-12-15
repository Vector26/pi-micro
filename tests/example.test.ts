/** Live findings: the user's concrete example is asked before the plan; a plain rewrite keeps the numbers' meaning. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { factsKept } from "../extensions/lib/plain.ts";
import { call, fakeUI, harness, say, seen } from "./helpers.ts";

test("plain rewrite: numbers keep their meaning (a 20% tip never becomes $20)", () => {
	const src = "python3 split.py 100 4 20 splits a $100 bill for 4 people with a 20% tip: Each pays 30.00";
	assert.ok(factsKept(src, "So, a $100 meal for 4 friends with a 20% tip: each pays 30.00."));
	assert.ok(!factsKept(src, "So, a $100 meal for 4 friends with a $20 tip."));
	assert.ok(!factsKept(src, "So, each of 5 friends pays."));
});

test("brief (UI, plain words): the user is asked for one example first, and the model must match it", async (t) => {
	const inputs: string[] = [];
	const ui = fakeUI({
		input: (title: unknown) => (inputs.push(String(title)), "I type: python3 shop.py add milk, then python3 shop.py list shows milk"),
		select: (_t: unknown, options: unknown) => (options as string[])[0],
	});
	const { session, faux, events } = await harness(t, { ui, env: { PI_MICRO_OFF: "" } });
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	const brief = { summary: "A shopping list program that keeps items in a file.", criteria: ["add stores an item", "list shows the items"], check: "python3 -m pytest -q" };
	faux.setResponses([
		step(() => call("brief", brief)),
		say("DECISION: shop.py CLI: `python3 shop.py add milk` stores milk; `python3 shop.py list` prints milk\nOPEN: none"),
		step(() => call("brief", { ...brief, criteria: ["`python3 shop.py add milk` then `python3 shop.py list` prints milk", "list shows items in order"] })),
		say("So, you type the word add and a thing to buy, and later you can see your whole list."),
		step(() => say("ok")),
	]);
	await session.prompt("I want a small program to keep my shopping list");
	await session.agent.waitForIdle();
	assert.match(inputs[0], /Show me one example of how you would use it/);
	assert.match(views[1], /the user gave an example of use, in their words: «I type: python3 shop\.py add milk[\s\S]*In technical terms: shop\.py CLI[\s\S]*call brief again/);
	assert.match(views[2], /Brief confirmed by the user\.\nDECIDED BY THE USER:\n- done_when: an example of use and its result -> shop\.py CLI/);
	assert.equal(inputs.length, 1, "asked once per goal");
	assert.ok(events().some((e) => e.event === "example" && e.translated === true));
});
