/** Live findings: the user's concrete example is asked before the plan; a plain rewrite keeps the numbers' meaning. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { factsKept, parseText, usageOf } from "../extensions/lib/plain.ts";
import { call, fakeUI, harness, say, seen } from "./helpers.ts";

test("plain rewrite: numbers keep their meaning (a 20% tip never becomes $20)", () => {
	const src = "python3 split.py 100 4 20 splits a $100 bill for 4 people with a 20% tip: Each pays 30.00";
	assert.ok(factsKept(src, "So, a $100 meal for 4 friends with a 20% tip: each pays 30.00."));
	assert.ok(!factsKept(src, "So, a $100 meal for 4 friends with a $20 tip."));
	assert.ok(!factsKept(src, "So, each of 5 friends pays."));
});

test("brief (UI, plain words): one example, then unusual situations in the user's words, then the plain confirmation", async (t) => {
	const inputs: string[] = [];
	const ui = fakeUI({
		input: (title: unknown) => {
			inputs.push(String(title));
			return /example/.test(String(title)) ? "I type: python3 shop.py add milk, then python3 shop.py list shows milk" : "It just says: not on the list";
		},
		select: (_t: unknown, options: unknown) => (options as string[])[0],
	});
	const { session, faux, events } = await harness(t, { ui, env: { PI_MICRO_OFF: "" } });
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	const brief = { summary: "A shopping list program that keeps items in a file.", criteria: ["add stores an item", "list shows the items"], check: "python3 -m pytest -q" };
	const matched = { ...brief, criteria: ["`python3 shop.py add milk` then `python3 shop.py list` prints milk", "list shows items in order"] };
	faux.setResponses([
		step(() => call("brief", brief)),
		say("DECISION: shop.py CLI: `python3 shop.py add milk` stores milk; `python3 shop.py list` prints milk\nOPEN: none"),
		step(() => call("brief", matched)),
		say("CASE: What should happen if you take off something that is not on your list?"),
		say("CASE: `python3 shop.py remove tea` when tea is not on the list prints \"not on the list\""),
		step(() => call("brief", { ...matched, criteria: [...matched.criteria, "remove of a missing item prints \"not on the list\""] })),
		say("So, you type the word add and a thing to buy, and later you can see your whole list."),
		step(() => say("ok")),
	]);
	await session.prompt("I want a small program to keep my shopping list");
	await session.agent.waitForIdle();
	assert.match(inputs[0], /Show me one example of how you would use it/);
	assert.match(views[1], /the user gave an example of use, in their words: «I type: python3 shop\.py add milk[\s\S]*In technical terms: shop\.py CLI[\s\S]*call brief again/);
	assert.match(inputs[1], /^What should happen if you take off something that is not on your list\?\n\(If it should show a message, tell me the exact words/);
	assert.match(views[2], /the user settled unusual situations, in their words:\n- «What should happen if you take off something[^»]*» -> «It just says: not on the list»\nIn technical terms:\n- `python3 shop\.py remove tea`[^\n]*"not on the list"\nAdd one criterion for each/);
	assert.match(views[3], /Brief confirmed by the user\.\nDECIDED BY THE USER:\n- done_when: an example of use and its result -> shop\.py CLI[\s\S]*- errors: an unusual situation -> `python3 shop\.py remove tea`/);
	assert.equal(inputs.length, 2, "each asked once per goal");
	assert.ok(events().some((e) => e.event === "example" && e.translated === true));
	assert.ok(events().some((e) => e.event === "cases" && e.asked === 1 && e.answered === 1 && e.criteria === 1));
});

test("plain summary: the commands to type are copied from the reply, tests left out", () => {
	const reply = "Done.\n\n```bash\n# default tip\npython3 split.py 100 5\n$ python3 split.py 100 5 20\npython3 -m pytest -q\n```\nAlso `python3 split.py 100 5` and `split.py` and `node x.js`.";
	assert.deepEqual(usageOf(reply), ["python3 split.py 100 5", "python3 split.py 100 5 20", "node x.js"]);
	assert.deepEqual(usageOf("I finished it."), []);
});

test("plain summary: a rewrite that opens by repeating the user's request loses that opening", () => {
	const goal = "My age calculator says I am 31 but I am 30. Can you fix it?";
	assert.equal(parseText("My age calculator says I am 31 but I am 30. Can you fix it?\n\nI have fixed this! It now checks the day.", goal), "I have fixed this! It now checks the day.");
	assert.equal(parseText("I have fixed your age calculator.", goal), "I have fixed your age calculator.");
	assert.equal(parseText(goal, goal), null);
});
