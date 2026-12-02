#!/usr/bin/env node
/**
 * pi-micro's headless runner: `pi-micro -p "task"` comes here instead of pi's print mode.
 *
 * pi 0.67.1 does not wait for extension handlers on turn_end and agent_end, so a "not finished" follow-up
 * that pi-micro decides when the model stops can arrive after the agent loop has already ended; print mode
 * then prints and exits. This runner owns the loop instead: after every run it waits until pi has finished
 * every handler for that run, then sends what is left, and stops only when nothing is.
 * Plain JavaScript on purpose: it runs on the same Node as pi (pi loads the TypeScript extensions itself).
 */
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Channel on which pi-micro hands over a stop follow-up (same string as in extensions/pi-micro.ts). */
export const FOLLOW_UP = "pi-micro:follow-up";
/** Said once before the first prompt, so pi-micro may abort a runaway reply (same string in pi-micro.ts). */
export const RUNNER = "pi-micro:runner";

/**
 * Prompt `text`, then deliver every follow-up until there is none. Resolves with the last assistant message.
 * @param session pi AgentSession whose resource loader was built with `events`
 * @param events the EventBus given to that resource loader
 * @param prompt sends the user's text (default: session.prompt)
 */
export async function drive(session, events, text, prompt = (t) => session.prompt(t)) {
	let ran = 0;
	let settled = 0;
	let wake = () => {};
	let next = "";
	const offAgent = session.agent.subscribe((e) => {
		if (e.type === "agent_end") ran++;
	});
	// pi notifies session listeners of an event only after every extension handler for it has finished.
	const offSession = session.subscribe((e) => {
		if (e.type === "agent_end") {
			settled++;
			wake();
		}
	});
	const offBus = events.on(FOLLOW_UP, (t) => {
		next = String(t);
	});
	const settle = async () => {
		do {
			await session.waitForRetry();
			while (settled < ran) await new Promise((r) => (wake = r));
		} while (session.isRetrying);
	};
	events.emit(RUNNER, true);
	try {
		await prompt(text);
		for (;;) {
			await settle();
			// A message that missed the loop (a steer queued as the run ended) is queued or already in context.
			if (session.agent.hasQueuedMessages() || session.state.messages.at(-1)?.role === "custom") {
				next = ""; // the next run's end decides afresh
				await session.agent.continue();
				continue;
			}
			if (!next) break;
			const content = next;
			next = "";
			await session.sendCustomMessage({ customType: "pi-micro-gate", content, display: true }, { triggerTurn: true });
		}
	} finally {
		offAgent();
		offSession();
		offBus();
	}
	return session.state.messages.findLast((m) => m.role === "assistant");
}

const USAGE = 'usage: pi-micro -p "task"  (model: PI_MICRO_PROVIDER + PI_MICRO_MODEL, thinking: PI_MICRO_THINKING)';

function pickModel(registry, provider, id) {
	if (!id) return undefined; // pi's default: settings.json, then the first configured provider
	if (provider) {
		const m = registry.find(provider, id);
		if (!m) throw new Error(`model ${provider}/${id} is not in models.json`);
		return m;
	}
	const all = registry.getAll().filter((m) => m.id === id);
	if (all.length !== 1) throw new Error(`model ${id}: ${all.length ? "several providers have it, set PI_MICRO_PROVIDER" : "not in models.json"}`);
	return all[0];
}

async function main(argv) {
	const flag = argv.findIndex((a) => a === "-p" || a === "--print");
	const rest = argv.filter((_, i) => i !== flag);
	if (flag < 0 || rest.length !== 1 || rest[0].startsWith("-")) {
		console.error(USAGE);
		return 2;
	}
	const pkg = process.env.PI_MICRO_PI_PKG; // set by bin/pi-micro: the installed pi this runner drives
	if (!pkg) {
		console.error("pi-micro: run headless through bin/pi-micro (PI_MICRO_PI_PKG is not set)");
		return 2;
	}
	const pi = await import(pathToFileURL(join(pkg, "dist", "index.js")).href);
	const root = join(fileURLToPath(import.meta.url), "..", "..");
	const cwd = process.cwd();
	const agentDir = pi.getAgentDir();
	const authStorage = pi.AuthStorage.create(join(agentDir, "auth.json"));
	const modelRegistry = pi.ModelRegistry.create(authStorage, join(agentDir, "models.json"));
	const model = pickModel(modelRegistry, process.env.PI_MICRO_PROVIDER, process.env.PI_MICRO_MODEL);
	const settingsManager = pi.SettingsManager.create(cwd, agentDir);
	const events = pi.createEventBus();
	const loader = new pi.DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		eventBus: events,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		additionalExtensionPaths: [join(root, "extensions", "safety.ts"), join(root, "extensions", "pi-micro.ts")],
		appendSystemPrompt: join(root, "prompts", "SYSTEM.md"),
	});
	await loader.reload();
	const { errors } = loader.getExtensions();
	if (errors.length) {
		for (const e of errors) console.error(`pi-micro: extension ${e.path}: ${e.error}`);
		return 1;
	}
	const { session, modelFallbackMessage } = await pi.createAgentSession({
		cwd,
		agentDir,
		authStorage,
		modelRegistry,
		settingsManager,
		resourceLoader: loader,
		model,
		thinkingLevel: process.env.PI_MICRO_THINKING || "low",
	});
	if (!session.model) {
		console.error(`pi-micro: ${modelFallbackMessage ?? "no model is configured"}`);
		return 1;
	}
	await session.bindExtensions({ onError: (e) => console.error(`pi-micro: ${e.extensionPath} ${e.event}: ${e.error}`) });
	try {
		const last = await drive(session, events, rest[0]);
		if (!last || last.stopReason === "error" || last.stopReason === "aborted") {
			console.error(last?.errorMessage || `Request ${last?.stopReason ?? "produced no reply"}`);
			return 1;
		}
		for (const c of last.content) if (c.type === "text") process.stdout.write(`${c.text}\n`);
		return 0;
	} finally {
		await session.extensionRunner?.emit({ type: "session_shutdown" });
		session.dispose();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.emitWarning = () => {}; // as pi's own launcher (dist/cli.js) does: pi's internals warn on a long run
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(e) => {
			console.error(`pi-micro: ${e instanceof Error ? e.message : String(e)}`);
			process.exitCode = 1;
		},
	);
}
