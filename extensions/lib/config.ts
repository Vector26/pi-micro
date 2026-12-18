/**
 * Runtime knobs, read once from PI_MICRO_* env vars. Defaults are tuned for models under 20B
 * parameters: short thinking, few full tool outputs, early compaction.
 */

export const LAYERS = ["anchor", "watchdog", "aging", "compact", "gates", "knowledge", "grammar", "syntax", "rollback", "mutants", "ask", "scout", "research", "claims", "index", "plain", "finish", "trace", "impact"] as const;
export type Layer = (typeof LAYERS)[number];

export interface MicroConfig {
	/** Layers switched off via PI_MICRO_OFF=anchor,gates (for A/B runs). */
	off: Set<Layer>;
	/** Thinking characters allowed per assistant message before the watchdog aborts it. */
	thinkBudget: number;
	/** Keep this many most-recent tool results intact; older ones are clipped. */
	agingKeep: number;
	/** Share of the message room (budget minus system prompt and tools) that triggers a mid-run cut. */
	compactAt: number;
	/** Lower share used when a milestone just finished (cut at a clean boundary). */
	compactAtMilestone: number;
	/** Ask the model for working notes during compaction (falls back to harness-only summary). */
	compactNotes: boolean;
	/** JSONL event log directory ("" = no log). */
	logDir: string;
	/** Mutants tried at REVIEW to test the tests (0 = none). */
	mutants: number;
	/** Where to write the run's outcome as JSON for pi-micro-best ("" = nowhere). */
	resultFile: string;
	/** SearXNG base URL for the research tool ("" = no web research). */
	searchUrl: string;
	/** Headless runs may research without asking (PI_MICRO_WEB=1); with a UI the user allows it once per session. */
	webHeadless: boolean;
	/** URL substrings the research tool never fetches or shows. */
	webDeny: string[];
	/** OpenAI-style embeddings endpoint for the code index ("" = BM25 and the graph only), and its model. */
	embedUrl: string;
	embedModel: string;
	/** Put before a search text that is embedded (some models want an instruction on queries, e.g. Qwen3-Embedding). */
	embedQueryPrefix: string;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
	const v = Number(env[key]);
	return Number.isFinite(v) && env[key] !== "" && env[key] !== undefined ? v : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MicroConfig {
	const off = new Set<Layer>();
	for (const raw of (env.PI_MICRO_OFF ?? "").split(",")) {
		const name = raw.trim() as Layer;
		if ((LAYERS as readonly string[]).includes(name)) off.add(name);
	}
	return {
		off,
		thinkBudget: Math.max(500, num(env, "PI_MICRO_THINK_BUDGET", 6000)),
		agingKeep: Math.max(1, num(env, "PI_MICRO_AGING_KEEP", 4)),
		compactAt: num(env, "PI_MICRO_COMPACT_AT", 0.7),
		compactAtMilestone: num(env, "PI_MICRO_COMPACT_AT_MILESTONE", 0.4),
		compactNotes: env.PI_MICRO_COMPACT_NOTES !== "0",
		logDir: env.PI_MICRO_LOG_DIR ?? "",
		mutants: Math.max(0, Math.floor(num(env, "PI_MICRO_MUTANTS", 5))),
		resultFile: env.PI_MICRO_RESULT_FILE ?? "",
		searchUrl: env.PI_MICRO_SEARCH_URL ?? "",
		webHeadless: env.PI_MICRO_WEB === "1",
		webDeny: (env.PI_MICRO_WEB_DENY ?? "").split(",").map((s) => s.trim()).filter(Boolean),
		embedUrl: env.PI_MICRO_EMBED_URL ?? "",
		embedModel: env.PI_MICRO_EMBED_MODEL ?? "embed",
		embedQueryPrefix: env.PI_MICRO_EMBED_QUERY_PREFIX ?? "",
	};
}
