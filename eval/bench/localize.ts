/**
 * How well the code index localizes each benchmark bug from the issue text alone, before any agent runs:
 * the rank of the first definition in a file the upstream fix changed (lower is better; the index pins the top 5).
 *   node eval/bench/localize.ts [state dir]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildIndex, searchIndex } from "../../extensions/lib/index.ts";

const state = process.argv[2] ?? join(homedir(), ".local/state/pi-micro-bench");
for (const id of readdirSync(join(state, "tasks")).sort()) {
	const dir = join(state, "tasks", id);
	if (!existsSync(join(dir, "seed")) || !existsSync(join(dir, "meta.json"))) continue;
	const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { source_files: string[] };
	const issue = readFileSync(join(dir, "issue.md"), "utf8");
	const t0 = Date.now();
	const { index } = buildIndex(join(dir, "seed"));
	const built = Date.now() - t0;
	const hits = searchIndex(join(dir, "seed"), index, issue, 50, undefined, "code");
	const rank = hits.findIndex((h) => meta.source_files.includes(h.file));
	console.log(
		`${id}\tfiles ${Object.keys(index.files).length}\tbuilt ${built} ms\tfix file rank ${rank < 0 ? ">50" : rank + 1}\t${rank >= 0 ? `${hits[rank].file}:${hits[rank].line} ${hits[rank].name}` : meta.source_files.join(",")}`,
	);
}
