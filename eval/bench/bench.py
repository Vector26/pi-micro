#!/usr/bin/env python3
"""
Real-bug benchmark (SWE-bench style) on Apache projects: the agent gets the upstream issue text and a checkout of
the commit before the upstream fix; it is graded by the tests that fix added (FAIL_TO_PASS) plus the tests in
those files that already passed (PASS_TO_PASS). Everything the agent writes runs in the pi-micro sandbox,
grading included.

  bench.py setup                       mirrors, seeds (tree at the base commit, fresh git, environment), issue text,
                                       validation: FAIL_TO_PASS fail at the base and pass with the fix
  bench.py run --name R1 [--reps 2] [--variants plain,main,dev] [--tasks a,b]
                                       resumable: every finished run is appended to runs.jsonl at once; a restart
                                       skips finished runs and redoes the one that was cut off
  bench.py report --name R1            runs.csv + summary.md from runs.jsonl

Variants run from frozen snapshots of the code (git worktrees at a fixed commit), so editing pi-micro while the
benchmark runs changes nothing:  plain = stock pi + pi-micro's safety extension;  main = pi-micro at the main
branch;  dev = pi-micro at the developement branch, with web research (SearXNG) and a deny list that keeps the
upstream fix out of reach. Every URL it fetched is logged and audited in the report.
State lives in ~/.local/state/pi-micro-bench (PI_MICRO_BENCH_DIR).
"""
import argparse
import csv
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
STATE = Path(os.environ.get("PI_MICRO_BENCH_DIR", Path.home() / ".local/state/pi-micro-bench"))
MIRRORS = STATE / "mirrors"
TASKS = STATE / "tasks"
CODE = STATE / "code"
RUNS = STATE / "runs"
SANDBOX = ROOT / "bin" / "pi-micro-sandbox"
SEARCH_URL = os.environ.get("PI_MICRO_SEARCH_URL", "http://127.0.0.1:8098")
# Dev's meaning search: an OpenAI-style embeddings endpoint (a CPU-only server, never the GPU's); empty = off.
EMBED_URL = os.environ.get("BENCH_EMBED_URL", "")
EMBED_MODEL = os.environ.get("BENCH_EMBED_MODEL", "qwen3-embedding-0.6b")
EMBED_QUERY_PREFIX = "Instruct: Given a bug report about a code base, retrieve the code it is about\nQuery: "
PROVIDER, MODEL = os.environ.get("BENCH_PROVIDER", "llama-gpu"), os.environ.get("BENCH_MODEL", "gemma-4-26b-a4b")
RUN_TIMEOUT_S = int(os.environ.get("BENCH_RUN_TIMEOUT", 2400))
TEST_TIMEOUT_S = 900
# Tests the project marks as needing a service (cloud storage, Spark): offline they wait forever (pyiceberg's
# test_getting_length_of_file_gcs hung every validation of a task with tests/io/test_pyarrow.py for 15 min, so those
# tasks came out "not valid"). `-o addopts=` drops the project's own options, so the markers are left out here.
NO_SERVICES = "not (s3 or adls or gcs or integration or benchmark or notebook)"
ENV_DIRS = [".venv", ".m2repo", ".maven", ".jdk"]
# Commons builds need Maven >= 3.9 (the system has 3.8): a checksum-verified Apache Maven, copied into the workspace.
MAVEN_DIST = STATE / "tools" / "apache-maven-3.9.11"
MVN_SKIPS = "-Drat.skip -Djacoco.skip -Dcheckstyle.skip -Dspotbugs.skip -Dpmd.skip -Djapicmp.skip -Danimal.sniffer.skip -Dmaven.javadoc.skip -Dcyclonedx.skip -Dmoditect.skip -Denforcer.skip"
MVN = f".maven/bin/mvn -o -q -Dmaven.repo.local=.m2repo {MVN_SKIPS}"
# pyiceberg's compiled Avro decoder is built by its install step; here the code runs from the source tree, so every
# manifest read warns "Falling back to pure Python Avro decoder" and filterwarnings = error turns that into a failure.
# Seen 2026-12-18: 135 of 194 tests of iceberg-4188 failed with the upstream fix applied, so most tasks lost their
# pass-to-pass tests and 7 were rejected. The filter makes the environment behave like an installed checkout.
PY_TEST = "env -u PYTHONPATH .venv/bin/python -m pytest -q -p no:cacheprovider -W 'ignore:Falling back to pure Python Avro decoder:UserWarning'"
# Enough to import the test modules of the chosen tasks (conftest pulls boto3/moto); no editable install: the code
# under test is imported from the working tree (python -m puts it first on sys.path), so copies test their own code.
PY_DEPS = ["pyarrow>=18", "pandas", "duckdb", "sqlalchemy>=2.0.18,<3", "boto3", "moto", "fastavro", "requests-mock", "pytest==9.2.0",
           "pytest-mock", "pytest-lazy-fixtures", "typing-extensions", "s3fs", "gcsfs", "adlfs", "thrift", "google-cloud-bigquery"]


def sh(cmd, cwd=None, check=True, timeout=None, env=None):
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=env, shell=isinstance(cmd, str))
    if check and r.returncode != 0:
        raise RuntimeError(f"{cmd if isinstance(cmd, str) else ' '.join(map(str, cmd))} -> {r.returncode}\n{(r.stdout + r.stderr)[-2000:]}")
    return r


def load_tasks(only=()):
    tasks = json.loads((HERE / "tasks.json").read_text())
    return [t for t in tasks if not only or t["id"] in only]


def write_json(path, data):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    os.replace(tmp, path)


# ---------------------------------------------------------------- setup


def issue_text(t):
    i = t["issue"]
    if i["kind"] == "github":
        d = json.loads(sh(["gh", "issue", "view", str(i["number"]), "-R", t["gh"], "--json", "title,body"]).stdout)
        return f"{d['title']}\n\n{d['body']}".strip()
    import urllib.request
    url = f"https://issues.apache.org/jira/rest/api/2/issue/{i['key']}?fields=summary,description"
    d = json.loads(urllib.request.urlopen(url, timeout=30).read())["fields"]
    return f"{i['key']}: {d['summary']}\n\n{(d.get('description') or '').replace(chr(13), '')}".strip()


def fix_info(t):
    d = json.loads(sh(["gh", "pr", "view", str(t["fix_pr"]), "-R", t["gh"], "--json", "mergeCommit,files"]).stdout)
    fix = d["mergeCommit"]["oid"]
    files = [f["path"] for f in d["files"]]
    tests = [f for f in files if f.startswith("tests/") or "/src/test/" in f or f.startswith("src/test/")]
    return fix, tests, [f for f in files if f not in tests]


def deny_list(t, fix):
    owner_repo = t["gh"]
    name = owner_repo.split("/")[1]
    deny = [f"github.com/{owner_repo}", f"githubusercontent.com/{owner_repo}", f"gitbox.apache.org/repos/asf?p={name}", f"gitbox.apache.org/repos/asf/{name}", fix[:10]]
    if t["issue"]["kind"] == "jira":
        deny.append(t["issue"]["key"])
    return deny


def make_env(t, seed):
    if t["lang"] == "python":
        sh([sys.executable, "-m", "venv", str(seed / ".venv")])
        pip = [str(seed / ".venv/bin/python"), "-m", "pip", "install", "-q", "--disable-pip-version-check"]
        # The project's own runtime dependencies, then drop the package itself (see PY_DEPS).
        sh([*pip, str(seed)], timeout=1800)
        sh([*pip, *PY_DEPS], timeout=1800)
        sh([str(seed / ".venv/bin/python"), "-m", "pip", "uninstall", "-q", "-y", "pyiceberg"])
        for p in seed.glob("build"):
            shutil.rmtree(p, ignore_errors=True)
    else:
        # Everything the offline build and the tests need, fetched once, into the project's own Maven repo.
        shutil.copytree(MAVEN_DIST, seed / ".maven", symlinks=True)
        # A self-contained JDK (symlinks into /etc resolved): the sandbox of every variant can run it as it is.
        jdk = Path(os.path.realpath(shutil.which("java"))).parent.parent
        shutil.copytree(jdk, seed / ".jdk", symlinks=False, ignore_dangling_symlinks=True)
        mvn = seed / ".maven/bin/mvn"
        mvn.write_text(mvn.read_text().replace("#!/bin/sh\n", '#!/bin/sh\n[ -n "$JAVA_HOME" ] || JAVA_HOME="$(cd "$(dirname "$0")/../../.jdk" && pwd)"; export JAVA_HOME\n', 1))
        sh(f".maven/bin/mvn -q -Dmaven.repo.local=.m2repo {MVN_SKIPS} dependency:go-offline test-compile", cwd=seed, timeout=3600)
        sh(f".maven/bin/mvn -q -Dmaven.repo.local=.m2repo {MVN_SKIPS} test -Dtest=StringUtilsTest -Dsurefire.failIfNoSpecifiedTests=false", cwd=seed, timeout=3600)
        shutil.rmtree(seed / "target", ignore_errors=True)


def checkout(mirror, rev, dest):
    dest.mkdir(parents=True)
    archive = subprocess.Popen(["git", "-C", str(mirror), "archive", rev], stdout=subprocess.PIPE)
    subprocess.run(["tar", "-x", "-C", str(dest)], stdin=archive.stdout, check=True)
    archive.wait()


def git_seed(seed):
    """A fresh repository holding only the base tree: no upstream history, so the fix cannot be looked up in git."""
    sh(["git", "init", "-q"], cwd=seed)
    # The environment is not the work: kept out of commits, checkpoints and the final diff.
    (seed / ".git/info/exclude").write_text("\n".join(f"/{d}/" for d in ENV_DIRS) + "\n__pycache__/\ntarget/\n")
    sh(["git", "add", "-A"], cwd=seed)
    sh(["git", "-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-qm", "seed"], cwd=seed)
    return sh(["git", "rev-parse", "HEAD"], cwd=seed).stdout.strip()


def setup(tasks):
    MIRRORS.mkdir(parents=True, exist_ok=True)
    for t in tasks:
        mirror = MIRRORS / t["mirror"]
        if not mirror.exists():
            sh(["git", "clone", "-q", "--mirror", t["repo"], str(mirror)], timeout=1800)
        else:
            sh(["git", "-C", str(mirror), "fetch", "-q", "--prune"], timeout=1800)
        tdir = TASKS / t["id"]
        meta_file = tdir / "meta.json"
        if meta_file.exists() and json.loads(meta_file.read_text()).get("validated"):
            print(f"{t['id']}: ready")
            continue
        shutil.rmtree(tdir, ignore_errors=True)
        tdir.mkdir(parents=True)
        fix, tests, sources = fix_info(t)
        base = sh(["git", "-C", str(mirror), "rev-parse", f"{fix}^1"]).stdout.strip()
        issue = issue_text(t)
        (tdir / "issue.md").write_text(issue + "\n")
        hidden = tdir / "hidden"
        for f in tests:
            r = sh(["git", "-C", str(mirror), "show", f"{fix}:{f}"], check=False)
            if r.returncode == 0:
                (hidden / f).parent.mkdir(parents=True, exist_ok=True)
                (hidden / f).write_text(r.stdout)
        seed = tdir / "seed"
        checkout(mirror, base, seed)
        print(f"{t['id']}: environment ...", flush=True)
        make_env(t, seed)
        seed_commit = git_seed(seed)
        meta = {"id": t["id"], "lang": t["lang"], "base": base, "fix": fix, "test_files": tests, "source_files": sources,
                "seed_commit": seed_commit, "deny": deny_list(t, fix), "validated": False}
        write_json(meta_file, meta)
        validate(t, meta, tdir)


def revalidate(tasks):
    """Validates tasks already set up again, keeping their seed and hidden tests (after a change to how tests run)."""
    for t in tasks:
        tdir = TASKS / t["id"]
        meta_file = tdir / "meta.json"
        if not meta_file.exists() or not (tdir / "seed").exists():
            print(f"{t['id']}: not set up", flush=True)
            continue
        meta = json.loads(meta_file.read_text())
        was = f"was FAIL_TO_PASS {len(meta.get('fail_to_pass', []))}, PASS_TO_PASS {len(meta.get('pass_to_pass', []))}, {'valid' if meta.get('validated') else 'not valid'}"
        meta.pop("validation", None)
        validate(t, meta, tdir)
        print(f"   ({was})", flush=True)


def run_tests(lang, wd, test_files, timeout=TEST_TIMEOUT_S):
    """Runs the given test files in the sandbox. Returns {test id: passed} (empty when nothing ran) and the output tail."""
    if lang == "python":
        junit = wd / "_bench_junit.xml"
        cmd = f"{PY_TEST} -o addopts= -m '{NO_SERVICES}' --junitxml=_bench_junit.xml {' '.join(test_files)}"
        reports = [junit]
    else:
        classes = ",".join(Path(f).stem for f in test_files)
        cmd = f"{MVN} test -Dtest={classes} -Dsurefire.failIfNoSpecifiedTests=false"
        reports = None
    env = {**os.environ, "PI_MICRO_SANDBOX_TIMEOUT": str(timeout)}
    r = subprocess.run([str(SANDBOX), "bash", "-c", cmd], cwd=wd, capture_output=True, text=True, env=env, timeout=timeout + 120)
    if reports is None:
        reports = list((wd / "target/surefire-reports").glob("TEST-*.xml"))
    out = {}
    for rep in reports:
        if not rep.exists():
            continue
        for case in ET.parse(rep).getroot().iter("testcase"):
            tid = f"{case.get('classname')}::{case.get('name')}"
            bad = any(c.tag in ("failure", "error") for c in case)
            skipped = any(c.tag == "skipped" for c in case)
            if not skipped:
                out[tid] = not bad
    return out, "\n".join((r.stdout + r.stderr).strip().splitlines()[-25:])


def overlay(src_root, dst_root, files):
    for f in files:
        s = src_root / f
        if s.exists():
            (dst_root / f).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(s, dst_root / f)


# Test files and what tests load (conftest.py), as graded: put back as the seed has them before grading.
TEST_PATH = re.compile(r"(^|/)(tests?|src/test)/|(^|/)(test_[^/]*\.py|[^/]*_test\.py|conftest\.py)$")


def restore_tests(wd, seed):
    """Puts back every test file the seed has, as it was there: a run's edits to existing tests are not graded."""
    sh(["git", "add", "-A"], cwd=wd, check=False)
    st = sh(["git", "diff", "--cached", "--name-status", "--no-renames", seed], cwd=wd, check=False).stdout
    files = [l.split("\t", 1)[1] for l in st.splitlines() if l[:1] in "MD" and TEST_PATH.search(l.split("\t", 1)[1])]
    if files:
        sh(["git", "checkout", seed, "--", *files], cwd=wd, check=False)
    return files


def copy_ws(src, dst):
    shutil.copytree(src, dst, symlinks=True, ignore=shutil.ignore_patterns("__pycache__", ".pytest_cache", "target"))


def validate(t, meta, tdir):
    mirror = MIRRORS / t["mirror"]
    work = tdir / "validate"
    shutil.rmtree(work, ignore_errors=True)
    # Base code + the fix's tests.
    copy_ws(tdir / "seed", work / "base")
    overlay(tdir / "hidden", work / "base", meta["test_files"])
    at_base, tail_b = run_tests(t["lang"], work / "base", meta["test_files"])
    # The fix: its source files too.
    copy_ws(work / "base", work / "fix")
    fixsrc = work / "fixsrc"
    for f in meta["source_files"]:
        r = sh(["git", "-C", str(mirror), "show", f"{meta['fix']}:{f}"], check=False)
        if r.returncode == 0:
            (fixsrc / f).parent.mkdir(parents=True, exist_ok=True)
            (fixsrc / f).write_text(r.stdout)
    overlay(fixsrc, work / "fix", meta["source_files"])
    at_fix, tail_f = run_tests(t["lang"], work / "fix", meta["test_files"])
    f2p = sorted(k for k, ok in at_fix.items() if ok and not at_base.get(k, False))
    p2p = sorted(k for k, ok in at_fix.items() if ok and at_base.get(k, False))
    meta |= {"fail_to_pass": f2p, "pass_to_pass": p2p, "validated": bool(f2p) and len(at_fix) > 0,
             "validation": {"base_tests": len(at_base), "base_passed": sum(at_base.values()), "fix_tests": len(at_fix), "fix_passed": sum(at_fix.values())}}
    if not meta["validated"]:
        meta["validation"] |= {"base_tail": tail_b, "fix_tail": tail_f}
    write_json(tdir / "meta.json", meta)
    shutil.rmtree(work, ignore_errors=True)
    print(f"{t['id']}: FAIL_TO_PASS {len(f2p)}, PASS_TO_PASS {len(p2p)}, {'valid' if meta['validated'] else 'NOT VALID: ' + tail_f[-400:]}")


# ---------------------------------------------------------------- run


def prompt_for(t, meta):
    issue = (TASKS / t["id"] / "issue.md").read_text().strip()
    if t["lang"] == "python":
        env = (f"The Python environment is ready in .venv (no network). Run tests with `{PY_TEST} tests/<file>.py`; "
               "the whole suite is slow and includes integration tests that cannot run here, so run the relevant test files.")
    else:
        env = (f"Maven and every dependency are available offline in .m2repo (no network). Build and test with "
               f"`{MVN} test -Dtest=<TestClass>`; run the relevant test classes, not the whole suite.")
    return (f"You are working in a checkout of {t['repo']} (Apache). Fix the following issue, and add or update tests for it.\n\n"
            f"--- ISSUE ---\n{issue}\n--- END OF ISSUE ---\n\n{env}")


def snapshot_code(branch_dir, label):
    """A detached worktree at the branch's current commit: the variant runs from it for the whole benchmark."""
    sha = sh(["git", "-C", str(branch_dir), "rev-parse", "HEAD"]).stdout.strip()
    dest = CODE / f"{label}-{sha[:10]}"
    if not dest.exists():
        CODE.mkdir(parents=True, exist_ok=True)
        sh(["git", "-C", str(branch_dir), "worktree", "add", "-q", "--detach", str(dest), sha])
    return dest, sha


def agent(variant, code, prompt, run_dir, ws, meta, embed=False):
    env = {**os.environ, "PI_TELEMETRY": "0", "PI_MICRO_LOG_DIR": str(run_dir / "events"), "PI_MICRO_KNOWLEDGE_DIR": str(run_dir / "knowledge"),
           "PI_MICRO_SNAPSHOT_DIR": str(run_dir / "snapshots")}
    agent_dir = run_dir / "agent"
    if variant == "plain":
        env["PI_CODING_AGENT_DIR"] = str(agent_dir)
        return ["pi", "--no-extensions", "--no-skills", "--no-prompt-templates", "-e", str(code / "extensions/safety.ts"),
                "--provider", PROVIDER, "--model", MODEL, "--thinking", "low", "-p", prompt], env
    # The code index (dev builds an exact call map, about 26 MB for pyiceberg) stays with the run, not in the shared folder.
    env |= {"PI_MICRO_AGENT_DIR": str(agent_dir), "PI_MICRO_PROVIDER": PROVIDER, "PI_MICRO_MODEL": MODEL, "PI_MICRO_INDEX_DIR": str(run_dir / "index")}
    for k in ("PI_MICRO_EMBED_URL", "PI_MICRO_EMBED_MODEL", "PI_MICRO_EMBED_CACHE", "PI_MICRO_EMBED_QUERY_PREFIX", "PI_MICRO_SCIP"):
        env.pop(k, None)
    if variant in ("dev", "devnoidx"):
        env |= {"PI_MICRO_WEB": "1", "PI_MICRO_SEARCH_URL": SEARCH_URL, "PI_MICRO_WEB_DENY": ",".join(meta["deny"])}
    if variant == "dev" and embed:
        # Vectors are kept by content in one shared cache: a version of the code is embedded once, not once per run.
        env |= {"PI_MICRO_EMBED_URL": EMBED_URL, "PI_MICRO_EMBED_MODEL": EMBED_MODEL, "PI_MICRO_EMBED_CACHE": str(STATE / "embed-cache"),
                "PI_MICRO_EMBED_QUERY_PREFIX": EMBED_QUERY_PREFIX}
    if variant == "devnoidx":
        env["PI_MICRO_SCIP"] = "0"  # dev's own code without the call map and the meaning search: does the index save time?
    return [str(code / "bin/pi-micro"), "-p", prompt], env


def kill_tree(proc):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
            proc.wait(timeout=15)
            return
        except ProcessLookupError:
            return
        except subprocess.TimeoutExpired:
            continue


def kill_strays():
    """Sandbox containers whose pi process is gone (killed at the time limit). Only orphans: a container whose owner,
    the pid in its name, still runs belongs to someone else: a setup, another session, the user's own work. Seen: killing
    every pi-micro container cut setup validations short, so they looked invalid."""
    rows = sh(["docker", "ps", "--filter", "name=pi-micro-", "--format", "{{.ID}} {{.Names}}"], check=False).stdout.splitlines()
    for row in rows:
        cid, _, name = row.partition(" ")
        owner = re.match(r"pi-micro-(\d+)-", name)
        if cid and owner and not Path(f"/proc/{owner.group(1)}").exists():
            sh(["docker", "kill", cid], check=False)


def sessions_of(agent_dir, ws):
    out = []
    for f in (agent_dir / "sessions").rglob("*.jsonl") if (agent_dir / "sessions").exists() else []:
        first = f.read_text().split("\n", 1)[0]
        try:
            if json.loads(first).get("cwd") == str(ws):
                out.append(f)
        except ValueError:
            pass
    return out


def metrics(session_files):
    m = {"assistant_turns": 0, "tool_calls": 0, "tokens_in": 0, "tokens_out": 0, "tools": {}}
    for f in session_files:
        for line in f.read_text().splitlines()[1:]:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            msg = e.get("message") if e.get("type") == "message" else None
            if not msg or msg.get("role") != "assistant":
                continue
            m["assistant_turns"] += 1
            u = msg.get("usage") or {}
            m["tokens_in"] += int(u.get("input", 0)) + int(u.get("cacheRead", 0))
            m["tokens_out"] += int(u.get("output", 0))
            for c in msg.get("content") or []:
                if c.get("type") == "toolCall":
                    m["tools"][c.get("name")] = m["tools"].get(c.get("name"), 0) + 1
    m["tool_calls"] = sum(m["tools"].values())
    return m


def events_of(run_dir):
    counts, urls = {}, []
    for f in (run_dir / "events").glob("*.jsonl") if (run_dir / "events").exists() else []:
        for line in f.read_text().splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                continue
            counts[e["event"]] = counts.get(e["event"], 0) + 1
            if e["event"] == "research":
                urls += e.get("results", []) + e.get("fetched", [])
    return counts, sorted(set(urls))


def one_run(t, meta, variant, rep, code, run_root, embed=False):
    key = f"{t['id']}__{variant}__r{rep}"
    run_dir = run_root / "raw" / key
    shutil.rmtree(run_dir, ignore_errors=True)  # a run cut off by a crash or reboot starts over
    run_dir.mkdir(parents=True)
    (run_dir / "agent").mkdir()
    for f in ("settings.json", "models.json"):
        shutil.copy(code / "agent" / f, run_dir / "agent" / f)
    ws = run_root / "ws" / key
    shutil.rmtree(ws, ignore_errors=True)
    copy_ws(TASKS / t["id"] / "seed", ws)
    prompt = prompt_for(t, meta)
    (run_dir / "prompt.md").write_text(prompt)
    cmd, env = agent(variant, code, prompt, run_dir, ws, meta, embed)
    t0 = time.time()
    timed_out = False
    with open(run_dir / "agent.out", "w") as out:
        proc = subprocess.Popen(["nice", "-n", "10", *cmd], cwd=ws, env=env, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
        try:
            code_ = proc.wait(timeout=RUN_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            timed_out, code_ = True, None
            kill_tree(proc)
    seconds = round(time.time() - t0, 1)
    kill_strays()
    # The change, as a patch (environment excluded by the seed's .git/info/exclude).
    sh(["git", "add", "-A"], cwd=ws, check=False)
    diff = sh(["git", "diff", "--cached", meta["seed_commit"]], cwd=ws, check=False).stdout
    (run_dir / "diff.patch").write_text(diff)
    # Grade: the work with the upstream tests on top, in the sandbox.
    grade_ws = run_root / "grade" / key
    shutil.rmtree(grade_ws, ignore_errors=True)
    copy_ws(ws, grade_ws)
    restored = restore_tests(grade_ws, meta["seed_commit"])
    overlay(TASKS / t["id"] / "hidden", grade_ws, meta["test_files"])
    got, tail = run_tests(t["lang"], grade_ws, meta["test_files"])
    (run_dir / "grade.json").write_text(json.dumps(got, indent=1))
    (run_dir / "grade.tail.txt").write_text(tail)
    f2p_ok = sum(got.get(k, False) for k in meta["fail_to_pass"])
    p2p_ok = sum(got.get(k, False) for k in meta["pass_to_pass"])
    sessions = sessions_of(run_dir / "agent", ws)
    if not timed_out and metrics(sessions)["assistant_turns"] == 0:
        raise InfraError(f"{key}: no model reply at all (exit {code_}); see {run_dir / 'agent.out'}")
    for f in sessions:
        shutil.copy(f, run_dir / f"session-{f.name}")
    counts, urls = events_of(run_dir)
    leaked = [u for u in urls if any(d.lower() in u.lower() for d in meta["deny"]) or str(t["fix_pr"]) in u]
    result = {
        "key": key, "task": t["id"], "lang": t["lang"], "variant": variant, "rep": rep, "code_sha": code.name,
        "resolved": f2p_ok == len(meta["fail_to_pass"]) and p2p_ok == len(meta["pass_to_pass"]),
        "f2p_passed": f2p_ok, "f2p_total": len(meta["fail_to_pass"]), "p2p_passed": p2p_ok, "p2p_total": len(meta["pass_to_pass"]),
        "seconds": seconds, "timed_out": timed_out, "exit_code": code_, "embed": embed and variant == "dev",
        "diff_lines": sum(1 for l in diff.splitlines() if l[:1] in "+-" and l[:3] not in ("+++", "---")),
        "files_changed": len(re.findall(r"^diff --git", diff, re.M)), "restored_tests": restored,
        "events": counts, "web_urls": urls, "web_leak": leaked, **metrics(sessions),
        "finished": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    write_json(run_dir / "result.json", result)
    shutil.rmtree(ws, ignore_errors=True)
    shutil.rmtree(grade_ws, ignore_errors=True)
    return result


def done_keys(run_root):
    f = run_root / "runs.jsonl"
    if not f.exists():
        return set()
    keys = set()
    for line in f.read_text().splitlines():
        try:
            keys.add(json.loads(line)["key"])
        except (ValueError, KeyError):
            pass  # a line cut off mid-write: that run is redone
    return keys


def append_result(run_root, result):
    with open(run_root / "runs.jsonl", "a") as f:
        f.write(json.dumps(result) + "\n")
        f.flush()
        os.fsync(f.fileno())


def wait_for_infra(variant=""):
    """The model server and Docker (and for dev the embeddings server) must be up: a run against a dead server measures nothing."""
    import urllib.request
    base = os.environ.get("BENCH_HEALTH_URL", "http://127.0.0.1:8081/health")
    while True:
        try:
            ok = json.loads(urllib.request.urlopen(base, timeout=10).read()).get("status") == "ok"
        except (OSError, ValueError):
            ok = False
        docker = subprocess.run(["docker", "info"], capture_output=True).returncode == 0
        emb = True
        if variant == "dev" and EMBED_URL:
            try:
                emb = json.loads(urllib.request.urlopen(EMBED_URL.rsplit("/v1", 1)[0] + "/health", timeout=10).read()).get("status") == "ok"
            except (OSError, ValueError):
                emb = False
        if ok and docker and emb:
            return
        print(f"[{time.strftime('%H:%M:%S')}] waiting for the model server ({'up' if ok else 'down'}) and docker ({'up' if docker else 'down'}){'' if emb else ' and the embeddings server (down)'} ...", flush=True)
        time.sleep(60)


class InfraError(RuntimeError):
    """The run did not measure the agent (no model reply at all): not recorded, the service restarts and redoes it."""


def wait_for_gpu_jobs():
    """Another eval on the same model server would skew both: wait for it (pgrep by pattern, never kill)."""
    while True:
        r = subprocess.run(["pgrep", "-f", r"eval/run\.py|pi-micro-dev-eval/ab\.sh"], capture_output=True, text=True)
        if not r.stdout.strip():
            return
        print(f"[{time.strftime('%H:%M:%S')}] waiting for another eval to finish ...", flush=True)
        time.sleep(120)


def run(args):
    run_root = RUNS / args.name
    run_root.mkdir(parents=True, exist_ok=True)
    if (run_root / "DONE").exists():
        print(f"{args.name} is complete: {run_root / 'summary.md'}")
        return
    plan_file = run_root / "plan.json"
    if plan_file.exists():
        plan = json.loads(plan_file.read_text())  # a resumed run keeps its plan and its code snapshots
    else:
        main_code, main_sha = snapshot_code(Path.home() / "fortress/pi-micro", "main")
        dev_code, dev_sha = snapshot_code(Path.home() / "fortress/pi-micro-dev", "dev")
        plan = {"tasks": args.tasks.split(",") if args.tasks else [t["id"] for t in load_tasks()], "variants": args.variants.split(","), "reps": args.reps,
                "code": {"plain": str(main_code), "main": str(main_code), "dev": str(dev_code), "devnoidx": str(dev_code)},
                "shas": {"main": main_sha, "dev": dev_sha}, "embed": EMBED_MODEL if EMBED_URL else None,
                "model": f"{PROVIDER}/{MODEL}", "created": time.strftime("%Y-%m-%dT%H:%M:%S")}
        write_json(plan_file, plan)
    tasks = {t["id"]: t for t in load_tasks(plan["tasks"])}
    metas = {}
    for tid in plan["tasks"]:
        meta = json.loads((TASKS / tid / "meta.json").read_text())
        if not meta.get("validated"):
            sys.exit(f"{tid} is not validated: run bench.py setup")
        metas[tid] = meta
    wait_for_gpu_jobs()
    # Meaning search as the plan says (a batch planned without it resumes without it), and only with a server to ask.
    embed = bool(plan.get("embed")) and bool(EMBED_URL)
    done = done_keys(run_root)
    # Interleaved: each repetition visits every task with every variant before the next one starts.
    order = [(tid, v, rep) for rep in range(1, plan["reps"] + 1) for tid in plan["tasks"] for v in plan["variants"]]
    todo = [o for o in order if f"{o[0]}__{o[1]}__r{o[2]}" not in done]
    print(f"{len(order) - len(todo)}/{len(order)} runs done; {len(todo)} to go", flush=True)
    for i, (tid, v, rep) in enumerate(todo, 1):
        wait_for_infra(v if embed else "")
        print(f"[{time.strftime('%H:%M:%S')}] ({i}/{len(todo)}) {tid} {v} r{rep} ...", flush=True)
        r = one_run(tasks[tid], metas[tid], v, rep, Path(plan["code"][v]), run_root, embed)
        append_result(run_root, r)
        print(f"    {'RESOLVED' if r['resolved'] else 'unresolved'} f2p {r['f2p_passed']}/{r['f2p_total']} p2p {r['p2p_passed']}/{r['p2p_total']} "
              f"{r['seconds']:.0f}s{' TIMEOUT' if r['timed_out'] else ''}{' WEB-LEAK' if r['web_leak'] else ''}", flush=True)
        report_files(run_root, plan)
    report_files(run_root, plan)
    (run_root / "DONE").write_text(time.strftime("%Y-%m-%dT%H:%M:%S") + "\n")


# ---------------------------------------------------------------- report


def report_files(run_root, plan):
    rows = [json.loads(l) for l in (run_root / "runs.jsonl").read_text().splitlines() if l.strip()] if (run_root / "runs.jsonl").exists() else []
    cols = ["key", "task", "lang", "variant", "rep", "resolved", "f2p_passed", "f2p_total", "p2p_passed", "p2p_total", "seconds", "timed_out",
            "assistant_turns", "tool_calls", "tokens_in", "tokens_out", "diff_lines", "files_changed", "code_sha", "finished"]
    with open(run_root / "runs.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(cols + ["web_urls", "web_leak", "events"])
        for r in rows:
            w.writerow([r.get(c) for c in cols] + [len(r.get("web_urls", [])), len(r.get("web_leak", [])), json.dumps(r.get("events", {}))])
    variants = plan["variants"]
    lines = [f"# Real-bug benchmark {run_root.name}", "", f"Model {plan['model']}; code main {plan['shas']['main'][:10]}, dev {plan['shas']['dev'][:10]}; "
             f"{len(rows)} of {len(plan['tasks']) * len(variants) * plan['reps']} runs done.", "",
             "| task | " + " | ".join(variants) + " |", "|---|" + "---|" * len(variants)]
    for tid in plan["tasks"]:
        cells = []
        for v in variants:
            rs = [r for r in rows if r["task"] == tid and r["variant"] == v]
            cells.append(" ".join(("✅" if r["resolved"] else f"❌{r['f2p_passed']}/{r['f2p_total']}") + ("⏱" if r["timed_out"] else "") for r in rs) or "-")
        lines.append(f"| {tid} | " + " | ".join(cells) + " |")
    lines += ["", "| variant | resolved | mean time | mean turns | mean tokens in |", "|---|---|---|---|---|"]
    for v in variants:
        rs = [r for r in rows if r["variant"] == v]
        if rs:
            n = len(rs)
            lines.append(f"| {v} | {sum(r['resolved'] for r in rs)}/{n} | {sum(r['seconds'] for r in rs) / n:.0f}s | "
                         f"{sum(r['assistant_turns'] for r in rs) / n:.0f} | {sum(r['tokens_in'] for r in rs) / n:.0f} |")
    leaks = [r["key"] for r in rows if r.get("web_leak")]
    lines += ["", f"Web contamination audit: {'none of the fetched URLs touched the upstream repo, issue or fix' if not leaks else 'LEAK in ' + ', '.join(leaks)}.",
              "Raw data per run: raw/<key>/ (prompt, agent.out, session, harness events, diff.patch, grade.json, result.json)."]
    (run_root / "summary.md").write_text("\n".join(lines) + "\n")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("setup")
    s.add_argument("--tasks", default="")
    r = sub.add_parser("run")
    r.add_argument("--name", required=True)
    r.add_argument("--reps", type=int, default=2)
    r.add_argument("--variants", default="plain,main,dev")
    r.add_argument("--tasks", default="")
    v = sub.add_parser("revalidate")
    v.add_argument("--tasks", default="")
    p = sub.add_parser("report")
    p.add_argument("--name", required=True)
    args = ap.parse_args()
    if args.cmd == "setup":
        setup(load_tasks(set(filter(None, args.tasks.split(",")))))
    elif args.cmd == "revalidate":
        revalidate(load_tasks(set(filter(None, args.tasks.split(",")))))
    elif args.cmd == "run":
        run(args)
    else:
        root = RUNS / args.name
        report_files(root, json.loads((root / "plan.json").read_text()))
        print((root / "summary.md").read_text())


if __name__ == "__main__":
    main()
