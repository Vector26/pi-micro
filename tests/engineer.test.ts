/**
 * The engineer's habits the harness adds: approved clone, git checkpoints, the measured YAGNI
 * audit, and project knowledge carried between sessions.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { CHECKPOINT_REF, changedSince, checkpoint, checkpointMode, listCheckpoints, restoreFiles } from "../extensions/lib/checkpoint.ts";
import { cloneArgv, cloneRequest, headlessAllowed } from "../extensions/lib/fetch.ts";
import { addLessons, knowledgePath, knowledgePrompt, lessonsIn, readKnowledge, writeKnowledge } from "../extensions/lib/knowledge.ts";
import { audit, manifestChanges, readManifests } from "../extensions/lib/yagni.ts";
import piMicro from "../extensions/pi-micro.ts";
import safety, { useCloneRunner } from "../extensions/safety.ts";
import { call, fakeUI, harness, hostExec, say, seen } from "./helpers.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const git = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });

test("clone: only plain https repository URLs and new folders inside the project", () => {
	const ws = tmp("pim-clone-");
	const ok = cloneRequest("https://github.com/badlogic/pi.git", undefined, ws);
	assert.ok(typeof ok !== "string");
	assert.equal(ok.host, "github.com");
	assert.equal(ok.rel, "pi");
	assert.deepEqual(cloneArgv(ok).slice(-3), ["--", "https://github.com/badlogic/pi.git", join(ws, "pi")]);
	assert.ok(cloneArgv(ok).includes("protocol.allow=never") && cloneArgv(ok).includes("--no-recurse-submodules"));
	for (const bad of ["http://github.com/a/b", "ssh://git@github.com/a/b", "git@github.com:a/b.git", "file:///etc", "ext::sh -c id", "https://user:pw@github.com/a/b", "https://github.com/a/../b", "https://github.com/a/b?x=1", "https://localhost/a", "--upload-pack=x"]) {
		assert.equal(typeof cloneRequest(bad, undefined, ws), "string", bad);
	}
	for (const dir of ["../out", "/etc/x", "-x", "a/../../b"]) assert.equal(typeof cloneRequest("https://github.com/a/b", dir, ws), "string", dir);
	assert.ok(typeof cloneRequest("https://github.com/a/b", ".", ws) !== "string", "an empty project folder may receive the clone");
	writeFileSync(join(ws, "x.txt"), "x");
	assert.match(String(cloneRequest("https://github.com/a/b", ".", ws)), /not empty/);
	mkdirSync(join(ws, "b"));
	assert.match(String(cloneRequest("https://github.com/a/b", undefined, ws)), /already exists/);
	assert.equal(headlessAllowed("github.com", "gitlab.com, GitHub.com"), true);
	assert.equal(headlessAllowed("github.com", ""), false);
});

test("clone tool: the user decides; headless only for listed hosts; files land in the project", async (t) => {
	const runs: string[][] = [];
	const restore = useCloneRunner(async (_spec, argv) => {
		runs.push(argv);
		const dest = argv[argv.length - 1];
		mkdirSync(join(dest, ".git"), { recursive: true });
		writeFileSync(join(dest, "README.md"), "hello\n");
		return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
	});
	t.after(restore);
	const shown: string[] = [];
	const answers = ["Deny", "Allow this download"];
	const ui = fakeUI({ select: (title: unknown) => (shown.push(String(title)), answers.shift()) });
	const { session, faux, cwd, events } = await harness(t, { factories: [piMicro, safety], ui, env: { PI_MICRO_SNAPSHOT_DIR: tmp("pim-snap-") } });
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		call("clone", { url: "https://github.com/acme/widget", reason: "The user asked to add a feature to this repository." }),
		step(() => call("clone", { url: "https://github.com/acme/widget", reason: "The user asked to add a feature to this repository." })),
		step(() => call("clone", { url: "git@github.com:acme/widget.git", reason: "x" })),
		step(() => say("Cloned; reading it next?")),
	]);
	await session.prompt("Clone acme/widget and tell me what it does");
	await session.agent.waitForIdle();
	assert.match(shown[0], /DOWNLOAD a repository[\s\S]*URL {6}https:\/\/github\.com\/acme\/widget[\s\S]*INTO {5}\.\/widget \(new folder\)/);
	assert.match(views[0], /DENIED by the user: nothing was downloaded/);
	assert.match(views[1], /Cloned https:\/\/github\.com\/acme\/widget into \.\/widget \(1 files\)/);
	assert.match(views[2], /Not cloned: the URL must be a plain https:\/\//);
	assert.equal(runs.length, 1, "git ran once, after the approval");
	assert.ok(existsSync(join(cwd, "widget", "README.md")));
	assert.deepEqual(events().filter((e) => e.event === "safety_clone").map((e) => e.decision), ["deny", "allow"]);
});

test("clone tool headless: denied unless the host is listed in PI_MICRO_CLONE_HOSTS", async (t) => {
	const restore = useCloneRunner(async (_s, argv) => (mkdirSync(argv[argv.length - 1], { recursive: true }), { code: 0, stdout: Buffer.alloc(0), stderr: "" }));
	t.after(restore);
	const { session, faux } = await harness(t, { factories: [piMicro, safety], env: { PI_MICRO_SNAPSHOT_DIR: tmp("pim-snap-"), PI_MICRO_CLONE_HOSTS: "gitlab.com" } });
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		call("clone", { url: "https://github.com/acme/widget", reason: "needed" }),
		step(() => call("clone", { url: "https://gitlab.com/acme/widget", reason: "needed" })),
		step(() => say("ok")),
	]);
	await session.prompt("What does acme/widget do? Just tell me.");
	await session.agent.waitForIdle();
	assert.match(views[0], /DENIED: nobody can approve downloads in this run and github\.com is not in PI_MICRO_CLONE_HOSTS/);
	assert.match(views[1], /Cloned https:\/\/gitlab\.com\/acme\/widget/);
});

test("checkpoints: commits on refs/pi-micro/checkpoints, never on the user's branch or index", async () => {
	const ws = tmp("pim-cp-");
	const exec = hostExec();
	git(ws, "init", "-q");
	writeFileSync(join(ws, "a.py"), "x = 1\n");
	writeFileSync(join(ws, ".gitignore"), "secret.txt\n");
	writeFileSync(join(ws, "secret.txt"), "nope\n");
	git(ws, "add", "a.py");
	git(ws, "-c", "user.name=u", "-c", "user.email=u@u", "commit", "-qm", "user work");
	const head = git(ws, "rev-parse", "HEAD").stdout.trim();
	writeFileSync(join(ws, "b.py"), "y = 2\n");
	git(ws, "add", "b.py"); // the user's own staged change
	const one = await checkpoint(exec, ws, "pi-micro: step 1");
	assert.match(one.note, /^checkpoint [0-9a-f]{7,} saved$/);
	const again = await checkpoint(exec, ws, "pi-micro: step 1 again");
	assert.match(again.note, /^no change since checkpoint/);
	writeFileSync(join(ws, "c.py"), "z = 3\n");
	await checkpoint(exec, ws, "pi-micro: step 2");
	assert.equal(git(ws, "rev-parse", "HEAD").stdout.trim(), head, "HEAD did not move");
	assert.equal(git(ws, "diff", "--cached", "--name-only").stdout.trim(), "b.py", "the user's index is as they left it");
	assert.deepEqual(git(ws, "log", "--format=%s", CHECKPOINT_REF).stdout.trim().split("\n"), ["pi-micro: step 2", "pi-micro: step 1", "user work"]);
	assert.deepEqual(git(ws, "ls-tree", "--name-only", CHECKPOINT_REF).stdout.trim().split("\n").sort(), [".gitignore", "a.py", "b.py", "c.py"], ".gitignore is honoured");
	assert.match(await listCheckpoints(exec, ws), /pi-micro: step 2[\s\S]*git restore --source=<sha> -- \./);

	const fresh = tmp("pim-cp2-");
	writeFileSync(join(fresh, "m.py"), "1\n");
	assert.match((await checkpoint(exec, fresh, "first")).note, /saved \(a new git repository holds them\)/);
	const nested = join(ws, "sub");
	mkdirSync(nested);
	assert.equal(checkpointMode(nested).mode, "off", "inside a repository the sandbox cannot see");
	assert.match((await checkpoint(exec, nested, "x")).note, /^no git checkpoint: it is inside the repository/);
});

test("YAGNI audit: new dependencies, unused definitions and orphan files, measured", async () => {
	const ws = tmp("pim-yagni-");
	const exec = hostExec();
	writeFileSync(join(ws, "requirements.txt"), "pytest\n");
	const before = readManifests(ws);
	writeFileSync(join(ws, "requirements.txt"), "pytest\nrequests==2.31\n");
	mkdirSync(join(ws, "app"));
	writeFileSync(join(ws, "app", "__init__.py"), "from .core import run\n");
	writeFileSync(
		join(ws, "app", "core.py"),
		[
			"import json, requests",
			"from http.server import BaseHTTPRequestHandler",
			"def run(x):\n    return helper(x)",
			"def helper(x):\n    return x",
			"def speculative_cache(x):\n    return x",
			"class Store:\n    def get(self, k):\n        return k\n    def flush_all_later(self):\n        pass\n    def c_ping(self):\n        return 'PONG'\n    def dispatch(self, name):\n        return getattr(self, 'c_' + name)()",
			"class Handler(BaseHTTPRequestHandler):\n    def do_GET(self):\n        pass",
			"Store().get(1); Store().dispatch('ping')",
		].join("\n"),
	);
	writeFileSync(join(ws, "app", "legacy.py"), "def old():\n    return 1\n");
	writeFileSync(join(ws, "script.py"), "print('hi')\n");
	mkdirSync(join(ws, "tests"));
	writeFileSync(join(ws, "tests", "test_core.py"), "from app import run\ndef test_run():\n    assert run(1) == 1\ndef unused_test_helper():\n    pass\n");
	const findings = await audit(exec, ws, before, "python3 -m pytest -q");
	const text = findings.join("\n");
	assert.match(text, /requirements\.txt: \+ requests==2\.31/);
	assert.match(text, /new dependency: requests \(app\/core\.py:1\)/);
	assert.match(text, /never used: function speculative_cache \(app\/core\.py:\d+\)/);
	assert.match(text, /never used: method Store\.flush_all_later/);
	assert.match(text, /never imported or run: app\/legacy\.py/);
	assert.match(text, /never used: class Handler/, "nothing refers to it");
	assert.doesNotMatch(text, /json|helper \(|c_ping|do_GET|script\.py|unused_test_helper|never used: function run/, text);
	assert.deepEqual(manifestChanges(before, readManifests(ws)), [findings[0]]);
});

test("knowledge: lessons are parsed, deduplicated, stored outside the project and read back", () => {
	const dir = tmp("pim-k-");
	const ws = tmp("pim-kws-");
	const path = knowledgePath(ws, dir);
	assert.ok(path.startsWith(dir) && !path.startsWith(ws));
	assert.deepEqual(lessonsIn("All criteria met.\nLESSON: the tests import from src/, so run pytest from the project root\n**LESSON:** none"), [
		"the tests import from src/, so run pytest from the project root",
	]);
	const k = readKnowledge(path);
	assert.deepEqual(k, { lessons: [] });
	assert.equal(knowledgePrompt(k), "");
	assert.equal(addLessons(k, ["run pytest from the root"], "2026-12-02"), 1);
	assert.equal(addLessons(k, ["Run pytest from the root"], "2026-12-03"), 0, "duplicates are dropped");
	k.check = "python3 -m pytest -q";
	writeKnowledge(path, ws, k);
	const back = readKnowledge(path);
	assert.deepEqual(back, { check: "python3 -m pytest -q", lessons: ["2026-12-02: run pytest from the root"] });
	assert.match(knowledgePrompt(back), /earlier sessions learned[\s\S]*`python3 -m pytest -q`[\s\S]*2026-12-02: run pytest from the root/);
});

test("knowledge across sessions: the passing check and the model's lesson reach the next session's system prompt", async (t) => {
	const dir = tmp("pim-k2-");
	const env = { PI_MICRO_KNOWLEDGE_DIR: dir };
	const first = await harness(t, { env });
	first.faux.setResponses([
		call("brief", { summary: "Fix calc.py so add() adds.", criteria: ["add(1, 2) == 3", "tests pass"], check: "python3 -m pytest -q" }),
		say("Nothing to change: the check already passes.\nLESSON: calc.py is imported by tests/test_calc.py from the project root"),
	]);
	await first.session.prompt("Is add() in calc.py correct?");
	await first.session.agent.waitForIdle();
	const k = readKnowledge(knowledgePath(first.cwd, dir));
	assert.equal(k.check, "python3 -m pytest -q", "recorded when the harness saw it pass");

	// A second session in the same folder starts with what the first one learned.
	writeKnowledge(knowledgePath(first.cwd, dir), first.cwd, { check: k.check, lessons: ["2026-12-02: calc.py is imported from the project root"] });
	const second = await harness(t, { env });
	let system = "";
	second.faux.setResponses([(ctx: Context) => ((system = ctx.systemPrompt ?? ""), say("ok")) as never]);
	// harness() makes a new temp cwd, so point the knowledge file at it.
	writeKnowledge(knowledgePath(second.cwd, dir), second.cwd, readKnowledge(knowledgePath(first.cwd, dir)));
	await second.session.prompt("hello");
	await second.session.agent.waitForIdle();
	assert.match(system, /What earlier sessions learned about this project[\s\S]*`python3 -m pytest -q`[\s\S]*calc\.py is imported from the project root/);
	assert.ok(readFileSync(knowledgePath(second.cwd, dir), "utf8").includes("Verified check"));
});

test("checkpoint: files with unusual names are listed and put back exactly; a name is never a pattern (code review)", async () => {
	const ws = tmp("pim-cp3-");
	const exec = hostExec();
	for (const n of ["café.py", 'we"ird.py', "[ab].py", "a.py", "sp ace.py", ":x.py"]) writeFileSync(join(ws, n), `${n} v1\n`);
	const cp = await checkpoint(exec, ws, "pi-micro: baseline");
	const sha = cp.sha as string;
	assert.ok(sha);
	writeFileSync(join(ws, "café.py"), "v2\n");
	rmSync(join(ws, 'we"ird.py'));
	writeFileSync(join(ws, "[ab].py"), "v2\n");
	writeFileSync(join(ws, "a.py"), "v2 kept\n");
	writeFileSync(join(ws, ":x.py"), "v2\n");
	writeFileSync(join(ws, "new é.py"), "new\n");
	const changed = (await changedSince(exec, ws, sha)) ?? [];
	assert.deepEqual(changed.map((c) => c.join(" ")).sort(), ["A new é.py", 'D we"ird.py', "M :x.py", "M [ab].py", "M a.py", "M café.py"]);
	assert.equal(await restoreFiles(exec, ws, sha, changed.filter(([, p]) => p !== "a.py")), true);
	assert.equal(readFileSync(join(ws, "café.py"), "utf8"), "café.py v1\n");
	assert.equal(readFileSync(join(ws, 'we"ird.py'), "utf8"), 'we"ird.py v1\n');
	assert.equal(readFileSync(join(ws, "[ab].py"), "utf8"), "[ab].py v1\n");
	assert.equal(readFileSync(join(ws, "a.py"), "utf8"), "v2 kept\n", "[ab].py is a name, not a pattern that also matches a.py");
	assert.equal(readFileSync(join(ws, ":x.py"), "utf8"), ":x.py v1\n", "a leading colon is part of the name, not git's pattern syntax");
	assert.equal(existsSync(join(ws, "new é.py")), false);
	assert.equal(await restoreFiles(exec, ws, sha, [["M", "café.py"], ["M", "never-there.py"], ["A", "sp ace.py"]]), false);
	assert.equal(existsSync(join(ws, "sp ace.py")), true, "nothing is removed when the rest could not come back");
});
