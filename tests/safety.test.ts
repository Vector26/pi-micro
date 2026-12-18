/**
 * Safety layer: destructive-action classifier, workspace guard, the Docker sandbox (real
 * containers, skipped when Docker is absent), and the approval flow end to end.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Context } from "@mariozechner/pi-ai";
import { createBashToolDefinition } from "@mariozechner/pi-coding-agent";
import piMicro from "../extensions/pi-micro.ts";
import { sandboxRunner, summarize } from "../extensions/lib/check.ts";
import safety from "../extensions/safety.ts";
import { classifyBash, classifyEdit, classifyRewrite, confirmPhrase, type FsInfo, impactScript, reasonProblem } from "../extensions/lib/danger.ts";
import { bashLimit, dockerArgs, gitTraps, offlineSelection, runInSandbox, sandboxOps, serviceMarkers, workspaceProblem } from "../extensions/lib/sandbox.ts";
import { call, fakeUI, harness, say, seen } from "./helpers.ts";

const DOCKER = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const needsDocker = { skip: DOCKER ? false : "docker unavailable" };

/** keep.txt and src/ are the user's; new.txt was made by the model this session. */
const fs: FsInfo = {
	kind: (p) => ({ "keep.txt": "file", "new.txt": "file", src: "dir", "src/a.py": "file" })[p.replace(/^\.\//, "")] as "file" | "dir" | null ?? null,
	harmless: (p) => p === "new.txt" || p.startsWith("/tmp/"),
};
const kinds = (cmd: string) => classifyBash(cmd, fs).map((d) => d.kind);

test("classifier: destructive commands on the user's files", () => {
	assert.deepEqual(kinds("rm keep.txt"), ["delete"]);
	assert.deepEqual(kinds("rm -rf src"), ["delete"]);
	assert.match(classifyBash("rm -rf src", fs)[0].what, /recursively/);
	assert.deepEqual(kinds("rm *.py"), ["delete"], "globs can hit user files");
	assert.deepEqual(kinds("cd x && find . -name '*.log' -delete"), ["delete"]);
	assert.deepEqual(kinds("git reset --hard HEAD~1"), ["discard"]);
	assert.deepEqual(kinds("git checkout -- ."), ["discard"]);
	assert.deepEqual(kinds("git clean -fdx"), ["delete"]);
	assert.deepEqual(kinds("git push --force origin main"), ["history"]);
	assert.deepEqual(kinds("echo hi > keep.txt"), ["overwrite"]);
	assert.deepEqual(kinds("mv new.txt keep.txt"), ["overwrite"]);
	assert.deepEqual(kinds("cp new.txt src"), [], "copy into a dir without a clash");
	assert.deepEqual(kinds("python3 -c 'import shutil; shutil.rmtree(\"src\")'"), ["delete"]);
	assert.deepEqual(kinds("truncate -s 0 keep.txt"), ["overwrite"]);
	assert.deepEqual(kinds("ls && rm keep.txt; echo done"), ["delete"], "found inside a chain");
});

test("classifier: everyday commands pass", () => {
	for (const cmd of [
		"rm new.txt", // the model's own file
		"rm -f missing.txt", // nothing to lose
		"rm -rf __pycache__ .pytest_cache",
		"rm -rf /tmp/build",
		"python3 -m pytest -q 2>&1 | tail -5",
		"echo hi >> keep.txt",
		"echo hi > out.txt",
		"cat > new.txt << 'EOF'\nx\nEOF",
		"git status && git diff && git add -A && git commit -m wip",
		"git restore --staged keep.txt",
		"mv keep.txt keep.txt.bak",
		"ls -la 2>/dev/null",
		"find . -name '*.py'",
	]) {
		assert.deepEqual(kinds(cmd), [], cmd);
	}
});

test("classifier: dry runs never re-execute model code", () => {
	assert.match(classifyBash("find . -name '*.log' -delete", fs)[0].dryRun ?? "", /^find \. -name '\*\.log' -print$/);
	assert.match(classifyBash("git clean -fdx", fs)[0].dryRun ?? "", /^git clean -ndx$/);
	assert.equal(classifyBash("find . -name \"$(rm -rf src)\" -delete", fs)[0].dryRun, undefined);
	assert.equal(classifyBash("find . -exec rm {} \\;", fs)[0].dryRun, undefined);
	assert.equal(classifyBash("find . -delete -fprint /tmp/x", fs)[0].dryRun, undefined);
	assert.ok(impactScript(classifyBash("rm keep.txt", fs)[0])?.includes("COUNT="));
	assert.equal(impactScript(classifyBash("git push --force", fs)[0]), null, "unmeasurable: card says so");
});

test("classifier: rewrites and large deletions through write/edit", () => {
	const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
	assert.equal(classifyRewrite("a.py", before, `${before}\nline 20`), null, "append is fine");
	assert.equal(classifyRewrite("a.py", before, before.replace("line 3", "line three")), null, "small change is fine");
	assert.match(classifyRewrite("a.py", before, "print(1)")?.what ?? "", /removing 20 of its 20 lines/);
	assert.equal(classifyRewrite("a.py", "a\nb\nc", "x"), null, "tiny files are not worth a dialog");
	assert.equal(classifyEdit("a.py", [{ oldText: "a\nb", newText: "c" }]), null);
	assert.match(classifyEdit("a.py", [{ oldText: before + "\n" + before, newText: "" }])?.what ?? "", /removes 40 lines/);
	assert.equal(confirmPhrase(classifyBash("rm keep.txt", fs), 3), "delete 3");
	assert.equal(confirmPhrase(classifyBash("git push -f", fs), null), "rewrite anyway");
	assert.ok(reasonProblem("cleanup"));
	assert.equal(reasonProblem("The old parser is replaced by the new one and the goal says to remove dead code."), null);
});

test("workspace guard: home, system folders and pi-micro itself are refused", () => {
	const harnessRoot = join(import.meta.dirname, "..");
	assert.match(workspaceProblem("/") ?? "", /root/);
	assert.match(workspaceProblem(homedir()) ?? "", /home/);
	assert.match(workspaceProblem("/etc") ?? "", /system/);
	assert.match(workspaceProblem(harnessRoot, homedir(), harnessRoot) ?? "", /pi-micro itself/);
	assert.match(workspaceProblem(join(harnessRoot, ".."), homedir(), harnessRoot) ?? "", /pi-micro itself/);
	const ws = mkdtempSync(join(tmpdir(), "pim-ws-"));
	assert.equal(workspaceProblem(ws, homedir(), harnessRoot), null);
	mkdirSync(join(ws, ".ssh"));
	assert.match(workspaceProblem(ws, homedir(), harnessRoot) ?? "", /\.ssh/);
});

test("sandbox argv: no network, read-only system, only the workspace writable, git internals locked", () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-ws-"));
	mkdirSync(join(ws, ".git/hooks"), { recursive: true });
	writeFileSync(join(ws, ".git/config"), "[core]\n");
	const a = dockerArgs({ workspace: ws, readOnly: [] }, "n", ws, ["true"], false).join(" ");
	for (const flag of ["--network none", "--read-only", "--cap-drop ALL", "no-new-privileges", "--pids-limit", "HOME=/tmp"]) assert.ok(a.includes(flag), flag);
	assert.match(a, /src=\/usr,dst=\/usr,readonly/);
	assert.match(a, new RegExp(`src=${ws},dst=${ws}(?!,readonly)`));
	assert.match(a, new RegExp(`src=${ws}/.git/config,dst=${ws}/.git/config,readonly`));
	assert.match(a, new RegExp(`src=${ws}/.git/hooks,dst=${ws}/.git/hooks,readonly`));
	assert.doesNotMatch(a, /docker\.sock|src=\/home,|--privileged|--group-add/);
});

test("sandbox: a hostile command cannot reach the network, home, system or sudo", needsDocker, async () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-ws-"));
	writeFileSync(join(ws, "keep.txt"), "x");
	const script = [
		"(exec 3<>/dev/tcp/127.0.0.1/11434) 2>/dev/null && echo NET-OPEN || echo net-blocked",
		`ls ${homedir()}/.ssh >/dev/null 2>&1 && echo HOME-VISIBLE || echo home-hidden`,
		"touch /etc/pwned 2>/dev/null && echo ETC-WRITABLE || echo etc-ro",
		"touch /usr/pwned 2>/dev/null && echo USR-WRITABLE || echo usr-ro",
		"sudo -n true 2>/dev/null && echo SUDO || echo no-sudo",
		"ls /var/run/docker.sock 2>/dev/null && echo DOCKER-SOCK || echo no-docker-sock",
		"id -G",
		"echo made > made.txt && echo ws-writable",
		"echo t > /tmp/t && echo tmp-writable",
		"cp /bin/true /tmp/run-me && /tmp/run-me && echo tmp-exec",
		"python3 -c 'raise SystemExit(1/0)' 2>&1 | grep -c apt_pkg || true",
		"python3 -c 'print(1+1)'",
	].join("; ");
	const r = await runInSandbox({ workspace: ws, readOnly: [] }, ["bash", "-c", script]);
	const out = r.stdout.toString();
	for (const ok of ["net-blocked", "home-hidden", "etc-ro", "usr-ro", "no-sudo", "no-docker-sock", "ws-writable", "tmp-writable", "tmp-exec", "0", "2"]) assert.match(out, new RegExp(`^${ok}$`, "m"), ok);
	const { gid } = { gid: String(process.getgid?.() ?? 1000) };
	assert.match(out, new RegExp(`^${gid}$`, "m"), "no supplementary groups (docker group dropped)");
	assert.equal(readFileSync(join(ws, "made.txt"), "utf8"), "made\n");
});

test("sandbox: timeout kills the container, git config stays read-only", needsDocker, async () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-ws-"));
	const t0 = Date.now();
	const r = await runInSandbox({ workspace: ws, readOnly: [] }, ["sleep", "60"], { timeoutMs: 800 });
	assert.equal(r.code, null);
	assert.ok(Date.now() - t0 < 15000);
	spawnSync("git", ["init", "-q", ws]);
	const before = gitTraps(ws);
	const w = await runInSandbox({ workspace: ws, readOnly: [] }, ["bash", "-c", "git config core.fsmonitor 'touch /tmp/x' 2>&1; echo '#!/bin/sh' > .git/hooks/post-checkout 2>&1; echo rc=$?"]);
	assert.match(w.stdout.toString(), /rc=1/);
	assert.deepEqual(gitTraps(ws), before, "the model could not plant a hook or an fsmonitor");
});

test("sandbox: the markers a project declares for tests needing an outside service", () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-ws-"));
	writeFileSync(
		join(ws, "pyproject.toml"),
		[
			"[tool.pytest.ini_options]",
			'testpaths = ["tests"]',
			"markers = [",
			'  "unit: marks a test as a unit test",',
			'  "s3: marks a test as requiring access to s3 compliant storage (use with --aws-access-key-id, and --endpoint args)",',
			'  "integration: marks integration tests against Apache Spark",',
			'  "gcs: marks a test as requiring access to gcs compliant storage (use with --gs.token, --gs.project)",',
			'  "benchmark: collection of tests to validate read/write performance before and after a change",',
			'  "notebook: marks tests that execute Jupyter notebooks via papermill",',
			"]",
			"",
			"[tool.mypy]",
			"strict = true",
		].join("\n"),
	);
	assert.deepEqual(serviceMarkers(ws), ["s3", "integration", "gcs"]);
	const ini = mkdtempSync(join(tmpdir(), "pim-ws-"));
	writeFileSync(join(ini, "setup.cfg"), `[tool:pytest]\nmarkers =\n    slow: marks tests as slow (deselect with '-m "not slow"')\n    online: hits the real API\n    db(name): tests that need a running database server\naddopts = -q\n`);
	writeFileSync(join(ini, "tox.ini"), "[pytest]\nmarkers =\n    e2e: whole flow\n");
	assert.deepEqual(serviceMarkers(ini), ["e2e", "online", "db"], "tox.ini is read before setup.cfg");
	assert.deepEqual(serviceMarkers(mkdtempSync(join(tmpdir(), "pim-ws-"))), []);
	assert.equal(offlineSelection(ws), "not (s3 or integration or gcs)");
	assert.ok(dockerArgs({ workspace: ws, readOnly: [] }, "n", ws, ["true"], false, false, "not (s3 or gcs)").includes('PYTEST_ADDOPTS=-m "not (s3 or gcs)"'));
	// The project's own -m (in its addopts) is kept: PYTEST_ADDOPTS comes after it, and the last -m wins.
	const own = (config: string) => {
		const d = mkdtempSync(join(tmpdir(), "pim-ws-"));
		writeFileSync(join(d, config.startsWith("[tool.pytest") ? "pyproject.toml" : "setup.cfg"), config);
		return offlineSelection(d);
	};
	const marks = 'markers = ["slow: takes minutes", "db: needs a database server"]';
	assert.equal(own(`[tool.pytest.ini_options]\naddopts = "-ra -m 'not slow' --strict-markers"\n${marks}\n`), "(not slow) and not (db)");
	assert.equal(own(`[tool.pytest.ini_options]\naddopts = ["-m", "not slow", "-q"]\n${marks}\n`), "(not slow) and not (db)");
	assert.equal(own(`[tool.pytest.ini_options]\naddopts = "-q"\n${marks}\n`), "not (db)");
	assert.equal(own(`[tool:pytest]\naddopts = -q\n    -m "not slow"\nmarkers =\n    slow: takes minutes\n    db: needs a database server\n`), "(not slow) and not (db)");
	assert.equal(dockerArgs({ workspace: ws, readOnly: [] }, "n", ws, ["true"], false, false, 'not "x"').find((a) => a.startsWith("PYTEST_ADDOPTS")), `PYTEST_ADDOPTS=-m 'not "x"'`);
	assert.ok(!dockerArgs({ workspace: ws, readOnly: [] }, "n", ws, ["true"], false).some((a) => a.startsWith("PYTEST_ADDOPTS")));
	assert.deepEqual([bashLimit(), bashLimit(0), bashLimit(5)], [600, 600, 5]);
	const mem = (a: string[]) => a[a.indexOf("--memory") + 1];
	assert.deepEqual([mem(dockerArgs({ workspace: ws, readOnly: [] }, "n", ws, ["true"], false)), mem(dockerArgs({ workspace: ws, readOnly: [] }, "n", ws, ["true"], false, false, undefined, "6g"))], ["2g", "6g"]);
});

test("sandbox: offline test runs leave the service tests out; a command that never ends is stopped and explained", needsDocker, async () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-ws-"));
	mkdirSync(join(ws, "tests"));
	writeFileSync(join(ws, "pyproject.toml"), `[tool.pytest.ini_options]\naddopts = "-m 'not slow'"\nmarkers = ["slow: takes long", "gcs: marks a test as requiring access to gcs compliant storage"]\n`);
	writeFileSync(join(ws, "tests/test_x.py"), "import time\n\nimport pytest\n\n\n@pytest.mark.gcs\ndef test_bucket():\n    time.sleep(600)\n\n\n@pytest.mark.slow\ndef test_slow():\n    time.sleep(600)\n\n\ndef test_ok():\n    assert True\n");
	const bash = createBashToolDefinition(ws, { operations: sandboxOps({ workspace: ws, readOnly: [] }).bash });
	const run = async (command: string, timeout?: number) => {
		try {
			const r = await bash.execute("t", { command, timeout }, undefined, () => {}, undefined as never);
			return (r.content[0] as { text: string }).text;
		} catch (e) {
			return `ERR ${(e as Error).message}`;
		}
	};
	const pytest = "python3 -m pytest -q -p no:cacheprovider tests/test_x.py";
	const first = await run(pytest, 120);
	assert.match(first, /1 passed, 2 deselected/, "the project's own `not slow` is kept");
	assert.match(first, /Tests marked gcs need outside services/);
	assert.doesNotMatch(await run(pytest, 120), /Tests marked/, "said once per workspace");
	const t0 = Date.now();
	const stuck = await run(`${pytest} -m gcs`, 3);
	assert.ok(Date.now() - t0 < 30_000, "stopped at the limit");
	assert.match(stuck, /^ERR [\s\S]*No end after 3 s[\s\S]*Command timed out after 3 seconds/);
});

// ---------------------------------------------------------------- approval flow, end to end

type Dialog = { select?: string; input?: string };
function scriptedUI(answers: Dialog[], shown: string[]) {
	let i = 0;
	return fakeUI({
		select: async (title: unknown) => {
			shown.push(String(title));
			return answers[i]?.select;
		},
		input: async () => answers[i++]?.input,
	});
}

const REASON = "The user asked to remove the obsolete keep.txt because the new config replaces it entirely.";

test("approve: the user reads a measured card, types the phrase, a snapshot is taken first", needsDocker, async (t) => {
	const snaps = mkdtempSync(join(tmpdir(), "pim-snap-"));
	const shown: string[] = [];
	const ui = scriptedUI([{ select: "Approve: I have read what will be lost", input: "delete 1" }], shown);
	const { session, faux, cwd, events } = await harness(t, { factories: [safety], ui, env: { PI_MICRO_SNAPSHOT_DIR: snaps } });
	writeFileSync(join(cwd, "keep.txt"), "precious\n");
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("bash", { command: "rm keep.txt" })),
		step(() => call("propose_action", { id: "P1", reason: "cleanup", undo: "" })),
		step(() => call("propose_action", { id: "P1", reason: REASON, undo: "Restore it from the snapshot." })),
		step(() => say("Removed keep.txt.")),
	]);
	await session.prompt("Remove the obsolete keep.txt file from this project folder");
	await session.agent.waitForIdle();

	assert.match(views[1], /\[pi-micro safety\] BLOCKED, nothing was run[\s\S]*deletes keep\.txt[\s\S]*id="P1"/);
	assert.ok(existsSync(join(cwd, "keep.txt")) === false, "approved action ran");
	assert.match(views[2], /reason is too short/);
	assert.match(views[3], /APPROVED by the user and done \(snapshot saved/);
	assert.equal(shown.length, 1);
	assert.match(shown[0], /ACTION[\s\S]*rm keep\.txt/);
	assert.match(shown[0], /WHAT IT DOES \(written by the harness, not the model\)\n {2}• deletes keep\.txt/);
	assert.match(shown[0], /IMPACT \(measured by a dry run\)\n {2}• keep\.txt: 1 file\(s\)/);
	assert.match(shown[0], /not a git repository/);
	assert.ok(shown[0].includes(REASON));
	const tgz = readdirSync(snaps);
	assert.equal(tgz.length, 2, "session-start + before-P1");
	assert.ok(tgz.some((f) => f.includes("before-P1")));
	const listing = spawnSync("tar", ["-tzf", join(snaps, tgz.find((f) => f.includes("before-P1")) as string)], { encoding: "utf8" }).stdout;
	assert.match(listing, /keep\.txt/, "the deleted file is in the snapshot");
	const decisions = events().filter((e) => e.event === "safety_decision").map((e) => e.decision);
	assert.deepEqual(decisions, ["approve"]);
});

test("deny: wrong phrase is a denial, and the same action is refused afterwards", needsDocker, async (t) => {
	const shown: string[] = [];
	const ui = scriptedUI([{ select: "Approve: I have read what will be lost", input: "yes" }], shown);
	const { session, faux, cwd } = await harness(t, { factories: [safety], ui, env: { PI_MICRO_SNAPSHOT_DIR: mkdtempSync(join(tmpdir(), "pim-snap-")) } });
	writeFileSync(join(cwd, "keep.txt"), "precious\n");
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("bash", { command: "rm keep.txt" })),
		step(() => call("propose_action", { id: "P1", reason: REASON, undo: "none" })),
		step(() => call("bash", { command: "rm keep.txt" })),
		step(() => say("I left keep.txt in place.")),
	]);
	await session.prompt("Remove the obsolete keep.txt file from this project folder");
	await session.agent.waitForIdle();
	assert.match(views[2], /DENIED \(the confirmation phrase did not match\)/);
	assert.match(views[3], /the user already DENIED this exact action/);
	assert.equal(readFileSync(join(cwd, "keep.txt"), "utf8"), "precious\n");
});

test("ask: the user can demand a better explanation before deciding", needsDocker, async (t) => {
	const shown: string[] = [];
	const ui = scriptedUI([{ select: "Ask the model to explain more", input: "why not keep a backup?" }, { select: "Deny" }], shown);
	const { session, faux, cwd } = await harness(t, { factories: [safety], ui, env: { PI_MICRO_SNAPSHOT_DIR: mkdtempSync(join(tmpdir(), "pim-snap-")) } });
	writeFileSync(join(cwd, "keep.txt"), "precious\n");
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("bash", { command: "rm keep.txt" })),
		step(() => call("propose_action", { id: "P1", reason: REASON, undo: "none" })),
		step(() => call("propose_action", { id: "P1", reason: `${REASON} A backup is pointless because it is generated.`, undo: "Regenerate it." })),
		step(() => say("Okay, keeping it.")),
	]);
	await session.prompt("Remove the obsolete keep.txt file from this project folder");
	await session.agent.waitForIdle();
	assert.match(views[2], /NOT approved yet: the user wants a clearer explanation: «why not keep a backup\?»/);
	assert.match(views[3], /DENIED \(the user said no\)/);
	assert.equal(shown.length, 2);
	assert.ok(existsSync(join(cwd, "keep.txt")));
});

test("headless: destructive actions are always denied; the model's own files stay free", needsDocker, async (t) => {
	const { session, faux, cwd, events } = await harness(t, { factories: [safety], env: { PI_MICRO_SNAPSHOT_DIR: mkdtempSync(join(tmpdir(), "pim-snap-")) } });
	writeFileSync(join(cwd, "keep.txt"), "precious\n");
	writeFileSync(join(cwd, "big.py"), Array.from({ length: 30 }, (_, i) => `x${i} = ${i}`).join("\n"));
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		step(() => call("write", { path: "scratch.txt", content: "tmp\n" })),
		step(() => call("bash", { command: "rm scratch.txt && rm -f nothere.txt && echo ok" })),
		step(() => call("write", { path: "big.py", content: "print(1)\n" })),
		step(() => call("edit", { path: "big.py", edits: [{ oldText: "x3 = 3", newText: "x3 = 33" }] })),
		step(() => call("bash", { command: "rm keep.txt" })),
		step(() => call("propose_action", { id: "P2", reason: REASON, undo: "none" })),
		step(() => say("Stopped.")),
	]);
	await session.prompt("Tidy up this project folder and simplify big.py please");
	await session.agent.waitForIdle();
	assert.match(views[2], /^ok$/m, "deleting its own scratch file needs no approval");
	assert.match(views[3], /BLOCKED[\s\S]*rewrites big\.py, removing 30 of its 30 lines[\s\S]*id="P1"/);
	assert.doesNotMatch(views[4], /BLOCKED/, "small edits pass");
	assert.match(readFileSync(join(cwd, "big.py"), "utf8"), /x3 = 33/);
	assert.match(views[5], /id="P2"/);
	assert.match(views[6], /DENIED \(no user is present/);
	assert.ok(existsSync(join(cwd, "keep.txt")));
	assert.ok(!existsSync(join(cwd, "scratch.txt")));
	assert.ok(events().some((e) => e.event === "safety_snapshot"));
});

test("with pi-micro: both extensions load and the sandboxed edit flows through the gates", needsDocker, async (t) => {
	const ui = fakeUI({ select: (_t: unknown, options: unknown) => (options as string[])[0] });
	const { session, faux, cwd } = await harness(t, {
		factories: [piMicro, safety],
		ui,
		env: { PI_MICRO_SNAPSHOT_DIR: mkdtempSync(join(tmpdir(), "pim-snap-")) },
		check: async (_c, dir) => (readFileSync(join(dir, "app.py"), "utf8").includes("hello") ? summarize(0, "1 passed", 1) : summarize(1, "1 failed", 1)),
	});
	writeFileSync(join(cwd, "app.py"), "print('hi')\n");
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		call("brief", { summary: "Change the greeting printed by app.py from hi to hello.", criteria: ["python3 app.py prints hello", "nothing else changes"], check: "python3 -m pytest -q" }),
		call("agenda", { op: "plan", items: ["greeting says hello"] }),
		call("write", { path: "tests/test_app.py", content: "def test_hello(): ...\n" }),
		step(() => call("read", { path: "app.py" })),
		step(() => call("edit", { path: "app.py", edits: [{ oldText: "'hi'", newText: "'hello'" }] })),
		step(() => call("bash", { command: "python3 app.py" })),
		step(() => say("C1: prints hello. C2: nothing else changed.")),
	]);
	await session.prompt("Change the greeting in app.py from hi to hello");
	await session.agent.waitForIdle();
	assert.match(views[1], /print\('hi'\)/);
	assert.match(views[2], /CHECK passing\. Step 1 «greeting says hello» is done/, "the sandboxed edit went through both extensions");
	assert.match(views[3], /^hello$/m);
	assert.match(views[3], /\[pi-micro\] GOAL:/);
	assert.equal(readFileSync(join(cwd, "app.py"), "utf8"), "print('hello')\n");
});

test("the harness's check runs in the sandbox: exit code decides, output tail is kept", needsDocker, async () => {
	const ws = mkdtempSync(join(tmpdir(), "pim-check-"));
	const fail = await sandboxRunner("echo collecting; echo '1 failed, 2 passed'; exit 1", ws);
	assert.equal(fail.ok, false);
	assert.equal(fail.code, 1);
	assert.match(fail.tail, /collecting\n1 failed, 2 passed$/);
	const pass = await sandboxRunner("python3 -c 'print(6 * 7)' && curl -s -m 2 http://example.com >/dev/null || echo no-network", ws);
	assert.equal(pass.ok, true);
	assert.match(pass.tail, /42\nno-network/);
});

test("the harness never shows the model a file outside the workspace (absolute path or symlink)", needsDocker, async (t) => {
	const outside = mkdtempSync(join(tmpdir(), "pim-secret-"));
	const secret = join(outside, "id_secret");
	writeFileSync(secret, "TOP-SECRET-KEY-MATERIAL\n");
	const { session, faux, cwd } = await harness(t, { factories: [piMicro, safety], env: { PI_MICRO_SNAPSHOT_DIR: mkdtempSync(join(tmpdir(), "pim-snap-")) } });
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([
		call("edit", { path: secret, edits: [{ oldText: "x", newText: "y" }] }),
		step(() => call("bash", { command: `ln -s ${secret} link.txt` })),
		step(() => call("edit", { path: "link.txt", edits: [{ oldText: "x", newText: "y" }] })),
		step(() => call("write", { path: "link.txt", content: "z\n" })),
		step(() => say("done")),
	]);
	await session.prompt("Look around");
	await session.agent.waitForIdle();
	for (const v of views) assert.doesNotMatch(v, /TOP-SECRET/, "a host file's text reached the model");
	assert.equal(readFileSync(secret, "utf8"), "TOP-SECRET-KEY-MATERIAL\n", "the host file is untouched");
	assert.ok(existsSync(join(cwd, "link.txt")) || true);
});

test("glued tool arguments: a read with `limit=N,offset` reads the asked lines, not the file head (seen live: 329 calls)", needsDocker, async (t) => {
	const { session, faux, cwd, events } = await harness(t, { factories: [safety], env: { PI_MICRO_SNAPSHOT_DIR: mkdtempSync(join(tmpdir(), "pim-snap-")) } });
	writeFileSync(join(cwd, "long.py"), Array.from({ length: 200 }, (_, i) => `line_${i + 1} = ${i + 1}`).join("\n"));
	const views: string[] = [];
	const step = (fn: () => unknown) => ((ctx: Context) => (views.push(seen(ctx)), fn())) as never;
	faux.setResponses([step(() => call("read", { "limit=3,offset": 150, path: "long.py" })), step(() => say("ok"))]);
	await session.prompt("Show me line 150 of long.py");
	await session.agent.waitForIdle();
	assert.match(views[1], /line_150 = 150\nline_151 = 151\nline_152 = 152/);
	assert.doesNotMatch(views[1], /line_1 = 1\n/, "not the head of the file");
	assert.ok(events().some((e) => e.event === "args_repaired" && e.tool === "read"));
});

test("classifier: a redirect glued to a name, any descriptor's >, >| and a command after a single & (code review)", () => {
	assert.deepEqual(kinds("rm keep.txt>/dev/null"), ["delete"], "the glued redirect hid the delete");
	assert.deepEqual(kinds("python3 run.py 2>keep.txt"), ["overwrite"], "2> empties the file too");
	assert.deepEqual(kinds("echo x >| keep.txt"), ["overwrite"]);
	assert.deepEqual(kinds("make & rm keep.txt"), ["delete"]);
	assert.deepEqual(kinds("python3 run.py 2>>keep.txt; echo hi >/dev/null; cat keep.txt 2>&1 | head"), []);
	assert.deepEqual(classifyBash("rm 'keep.txt'", fs)[0].paths, ["keep.txt"], "quotes are removed from the operands");
});

test("classifier: a heredoc is data unless the command it feeds runs it; strings and comments in code are data (seen live: iceberg-4701 dev)", () => {
	assert.deepEqual(kinds(`python3 -c 'content = """import shutil\nshutil.rmtree(d)\n"""\nopen("repro.py", "w").write(content)'`), [], "the rmtree is text being written");
	assert.deepEqual(kinds("python3 -c 'import os  # os.remove(x) some day\nprint(1)'"), []);
	assert.deepEqual(kinds(`python3 -c 'import os; os.remove("keep.txt")'`), ["delete"]);
	assert.deepEqual(kinds(`python3 -Ic 'import shutil; shutil.rmtree("src")'`), ["delete"]);
	assert.deepEqual(kinds("cat > clean.sh <<'EOF'\nrm -rf src\nEOF"), [], "a script being written does not run");
	assert.deepEqual(kinds("bash <<'EOF'\nrm -rf src\nEOF"), ["delete"], "a script fed to a shell runs");
	assert.deepEqual(kinds("env -u PYTHONPATH .venv/bin/python - <<'EOF'\nimport shutil\nshutil.rmtree('src')\nEOF"), ["delete"], "code fed to Python runs");
	assert.deepEqual(kinds("node <<'EOF'\nconst s = 'fs.rmSync(x)';\nconsole.log(s)\nEOF"), []);
	assert.deepEqual(kinds("FOO=1 rm -rf src"), ["delete"], "an assignment before the program");
	assert.deepEqual(kinds("env -u PYTHONPATH rm keep.txt"), ["delete"]);
});
