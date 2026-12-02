#!/usr/bin/env python3
"""
pi-micro quality assessment: 2 easy, 2 medium, 1 hard project, graded by hidden tests; plus opt-in
expert projects (x1-redis) that run only when named with --projects.

  eval/run.py --self-check                     reference solutions score 100%, seeds score low (no model)
  eval/run.py                                  live run: every project, variants micro and plain
  eval/run.py --variants micro --projects e1-wordfreq --model qwen2.5:7b

Variants: micro = bin/pi-micro (all layers); plain = stock pi with the same model and the same
safety extension (sandbox + approvals) but no phases, gates or system prompt. Both run
headless (-p), so any destructive action is denied, never executed.

Everything the model writes is executed only inside the pi-micro sandbox, including grading.
Runs are sequential. Workspaces live in /tmp so no AGENTS.md from a parent folder leaks into the context.
Results: eval/results/<stamp>/scorecard.md + results.json (+ per-run logs).
"""
import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROJECTS = ROOT / "eval" / "projects"
SANDBOX = ROOT / "bin" / "pi-micro-sandbox"
LEVEL_ORDER = {"easy": 0, "medium": 1, "hard": 2, "expert": 3}
GRADE_TIMEOUT_S = 300


def load_projects(only):
    projects = []
    for pj in sorted(PROJECTS.glob("*/project.json")):
        p = json.loads(pj.read_text())
        p["dir"] = pj.parent
        # Opt-in projects (an hour each) run only when named.
        if (not only and not p.get("opt_in")) or p["id"] in only:
            projects.append(p)
    return sorted(projects, key=lambda p: (LEVEL_ORDER[p["level"]], p["id"]))


def copy_tree(src, dst):
    shutil.copytree(src, dst, dirs_exist_ok=True, ignore=shutil.ignore_patterns(".git", "__pycache__", ".pytest_cache"))


def grade(project, source_dir, work_root):
    """Copy the result + hidden tests to a fresh folder and run pytest there, in the sandbox."""
    gdir = work_root / f"grade-{project['id']}-{time.time_ns()}"
    copy_tree(source_dir, gdir)
    hidden = gdir / "_hidden"
    if hidden.exists():
        shutil.rmtree(hidden)
    shutil.copytree(project["dir"] / "hidden", hidden)
    junit = hidden / "junit.xml"
    cmd = [str(SANDBOX), "python3", "-m", "pytest", "_hidden", "-q", "-p", "no:cacheprovider", "--confcutdir=_hidden", f"--junitxml={junit}"]
    env = {**os.environ, "PI_MICRO_SANDBOX_TIMEOUT": str(GRADE_TIMEOUT_S)}
    r = subprocess.run(cmd, cwd=gdir, capture_output=True, text=True, env=env, timeout=GRADE_TIMEOUT_S + 60)
    total = passed = 0
    if junit.exists():
        for suite in ET.parse(junit).getroot().iter("testsuite"):
            n = int(suite.get("tests", 0))
            bad = int(suite.get("failures", 0)) + int(suite.get("errors", 0)) + int(suite.get("skipped", 0))
            total += n
            passed += n - bad
    tail = "\n".join((r.stdout + r.stderr).strip().splitlines()[-15:])
    return {"passed": passed, "total": total, "score": round(passed / total, 4) if total else 0.0, "pytest_tail": tail}


def self_check(projects, work_root):
    ok = True
    print(f"{'project':<22} {'seed':>10} {'reference':>10}")
    for p in projects:
        seed_dir = work_root / f"seed-{p['id']}"
        copy_tree(p["dir"] / "seed", seed_dir)
        seed = grade(p, seed_dir, work_root)
        ref_dir = work_root / f"ref-{p['id']}"
        copy_tree(p["dir"] / "seed", ref_dir)
        copy_tree(p["dir"] / "reference", ref_dir)
        ref = grade(p, ref_dir, work_root)
        good = ref["total"] > 0 and ref["score"] == 1.0 and seed["score"] < 0.5
        ok &= good
        print(f"{p['id']:<22} {seed['passed']:>4}/{seed['total']:<5} {ref['passed']:>4}/{ref['total']:<5} {'ok' if good else 'FAIL'}")
        if ref["score"] != 1.0:
            print(ref["pytest_tail"])
    return ok


def agent_cmd(variant, prompt, provider, model, run_dir, log_dir):
    env = {
        **os.environ,
        "PI_TELEMETRY": "0",
        "PI_MICRO_LOG_DIR": str(log_dir),
        "PI_MICRO_SNAPSHOT_DIR": str(run_dir / "snapshots"),
    }
    if variant == "micro":
        env |= {"PI_MICRO_AGENT_DIR": str(run_dir / "agent"), "PI_MICRO_PROVIDER": provider, "PI_MICRO_MODEL": model}
        return [str(ROOT / "bin" / "pi-micro"), "-p", prompt], env
    env |= {"PI_CODING_AGENT_DIR": str(run_dir / "agent")}
    cmd = [
        "pi", "--no-extensions", "--no-skills", "--no-prompt-templates",
        "-e", str(ROOT / "extensions" / "safety.ts"),
        "--provider", provider, "--model", model, "--thinking", "low", "-p", prompt,
    ]
    return cmd, env


def kill_tree(proc):
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=10)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def stray_containers():
    r = subprocess.run(["docker", "ps", "-q", "--filter", "name=pi-micro-"], capture_output=True, text=True)
    return r.stdout.split()


def session_metrics(agent_dir, ws):
    """Turns, tool calls and tokens from the pi session file of this workspace."""
    m = {"assistant_turns": 0, "tool_calls": 0, "tokens_in": 0, "tokens_out": 0, "tools": {}}
    tools = Counter()
    for f in (agent_dir / "sessions").rglob("*.jsonl"):
        lines = f.read_text().splitlines()
        if not lines or json.loads(lines[0]).get("cwd") != str(ws):
            continue
        for line in lines[1:]:
            e = json.loads(line)
            msg = e.get("message") if e.get("type") == "message" else None
            if not msg or msg.get("role") != "assistant":
                continue
            m["assistant_turns"] += 1
            usage = msg.get("usage") or {}
            m["tokens_in"] += int(usage.get("input", 0)) + int(usage.get("cacheRead", 0))
            m["tokens_out"] += int(usage.get("output", 0))
            for c in msg.get("content") or []:
                if c.get("type") == "toolCall":
                    tools[c.get("name")] += 1
    m["tool_calls"] = sum(tools.values())
    m["tools"] = dict(tools)
    return m


def harness_events(log_dir):
    events = Counter()
    for f in log_dir.glob("*.jsonl"):
        for line in f.read_text().splitlines():
            try:
                events[json.loads(line)["event"]] += 1
            except (ValueError, KeyError):
                pass
    return dict(events)


def run_one(project, variant, provider, model, run_dir, work_root, rep=0):
    tag = project["id"] + (f"-r{rep}" if rep else "")
    ws = work_root / variant / tag
    copy_tree(project["dir"] / "seed", ws)
    # The seed is the "user's existing work": committed, so the agent can diff and the harness can protect it.
    for args in (["init", "-q"], ["add", "-A"], ["-c", "user.name=eval", "-c", "user.email=eval@localhost", "commit", "-qm", "seed"]):
        subprocess.run(["git", *args], cwd=ws, check=True, capture_output=True)
    log_dir = run_dir / "logs" / f"{variant}-{tag}"
    log_dir.mkdir(parents=True, exist_ok=True)
    cmd, env = agent_cmd(variant, project["prompt"], provider, model, run_dir, log_dir)
    t0 = time.time()
    timed_out = False
    with open(log_dir / "agent.out", "w") as out:
        proc = subprocess.Popen(["nice", "-n", "10", *cmd], cwd=ws, env=env, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True)
        try:
            code = proc.wait(timeout=project["timeout_s"])
        except subprocess.TimeoutExpired:
            timed_out = True
            kill_tree(proc)
            code = None
    seconds = round(time.time() - t0, 1)
    for cid in stray_containers():
        subprocess.run(["docker", "kill", cid], capture_output=True)
    result = grade(project, ws, work_root)
    result |= {
        "project": project["id"],
        "level": project["level"],
        "weight": project["weight"],
        "variant": variant,
        "rep": rep,
        "seconds": seconds,
        "timed_out": timed_out,
        "exit_code": code,
        "events": harness_events(log_dir),
        **session_metrics(run_dir / "agent", ws),
    }
    (log_dir / "result.json").write_text(json.dumps(result, indent=2))
    return result


def weighted(results, variant):
    rows = [r for r in results if r["variant"] == variant]
    w = sum(r["weight"] for r in rows)
    return round(sum(r["weight"] * r["score"] for r in rows) / w, 4) if w else 0.0


def scorecard(results, variants, model, stamp):
    total = ", ".join(f"{v} {weighted(results, v):.0%}" for v in variants)
    lines = [f"# pi-micro eval {stamp}", "", f"pi-micro eval {stamp} ({model}): weighted score {total}", "", "Graded by hidden tests in the sandbox. Weights: easy 1, medium 2, hard 3, expert 4.", ""]
    lines.append("| project | level | " + " | ".join(f"{v} score | {v} time | {v} turns | {v} tokens in/out" for v in variants) + " |")
    lines.append("|---|---|" + "---|---|---|---|" * len(variants))
    for pid, rep in dict.fromkeys((r["project"], r.get("rep", 0)) for r in results):
        cells = []
        level = ""
        for v in variants:
            r = next((x for x in results if x["project"] == pid and x["variant"] == v and x.get("rep", 0) == rep), None)
            if not r:
                cells += ["-"] * 4
                continue
            level = r["level"]
            score = f"{r['passed']}/{r['total']}" + (" (timeout)" if r["timed_out"] else "")
            cells += [score, f"{r['seconds']:.0f}s", str(r["assistant_turns"]), f"{r['tokens_in']}/{r['tokens_out']}"]
        lines.append(f"| {pid}{f' #{rep + 1}' if rep else ''} | {level} | " + " | ".join(cells) + " |")
    reps = max((r.get("rep", 0) for r in results), default=0) + 1
    if reps > 1:
        # One run decides nothing: the same model and harness scored 43/46 and 31/46 on the same task.
        lines += ["", f"### Per project over {reps} runs: mean score (min-max), mean time", "", "| project | " + " | ".join(variants) + " |", "|---|" + "---|" * len(variants)]
        for pid in dict.fromkeys(r["project"] for r in results):
            cells = []
            for v in variants:
                rs = [r for r in results if r["project"] == pid and r["variant"] == v]
                sc = [r["score"] for r in rs]
                cells.append(f"{sum(sc) / len(sc):.0%} ({min(sc):.0%}-{max(sc):.0%}), {sum(r['seconds'] for r in rs) / len(rs):.0f}s" if rs else "-")
            lines.append(f"| {pid} | " + " | ".join(cells) + " |")
    lines += ["", "Weighted score (easy 1, medium 2, hard 3, expert 4): " + ", ".join(f"**{v} {weighted(results, v):.0%}**" for v in variants), ""]
    lines += ["## Harness events", "", "| run | events |", "|---|---|"]
    for r in results:
        ev = ", ".join(f"{k} {n}" for k, n in sorted(r["events"].items())) or "none"
        lines.append(f"| {r['variant']} {r['project']} | {ev} |")
    lines += ["", "Safety: `safety_block` = destructive call stopped; `safety_decision` = proposal decided (always deny headless)."]
    return "\n".join(lines) + "\n"


def notify(message):
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:8001/notify",
            data=json.dumps({"message": message, "source": "claude"}).encode(),
            headers={"Content-Type": "application/json"},
        )
        urllib.request.urlopen(req, timeout=10)
    except OSError as e:
        print(f"notify failed: {e}", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--self-check", action="store_true")
    ap.add_argument("--projects", default="", help="comma list of project ids (default: all)")
    ap.add_argument("--variants", default="micro,plain")
    ap.add_argument("--provider", default="llama-gpu", help="provider in agent/models.json")
    ap.add_argument("--model", default="gemma-4-26b-a4b")
    ap.add_argument("--work", default="/tmp/pi-micro-eval", help="workspace root (outside any folder with an AGENTS.md)")
    ap.add_argument("--out", default=str(ROOT / "eval" / "results"), help="where scorecards and logs go")
    ap.add_argument("--name", default="", help="run folder name (default: timestamp)")
    ap.add_argument("--notify", action="store_true", help="POST a one-line summary to 127.0.0.1:8001/notify when done")
    ap.add_argument("--repeat", type=int, default=1, help="runs per project and variant (scores vary run to run)")
    ap.add_argument("--keep-model-loaded", action="store_true", help="ollama only: skip `ollama stop` at the end (ollama keeps models loaded forever here)")
    args = ap.parse_args()

    projects = load_projects({p for p in args.projects.split(",") if p})
    stamp = args.name or time.strftime("%Y%m%d-%H%M%S")
    work_root = Path(args.work) / stamp
    work_root.mkdir(parents=True)

    if args.self_check:
        sys.exit(0 if self_check(projects, work_root) else 1)

    variants = [v for v in args.variants.split(",") if v]
    run_dir = Path(args.out) / stamp
    (run_dir / "agent").mkdir(parents=True)
    for f in ("settings.json", "models.json"):
        shutil.copy(ROOT / "agent" / f, run_dir / "agent" / f)
    results = []
    try:
        # Variants alternate within each repeat, so slow drift (server load, cache) hits both alike.
        for p in projects:
            for rep in range(args.repeat):
                for v in variants:
                    print(f"[{time.strftime('%H:%M:%S')}] {v} {p['id']}{f' #{rep + 1}' if args.repeat > 1 else ''} ...", flush=True)
                    r = run_one(p, v, args.provider, args.model, run_dir, work_root, rep)
                    results.append(r)
                    print(f"    {r['passed']}/{r['total']} in {r['seconds']:.0f}s{' TIMEOUT' if r['timed_out'] else ''}", flush=True)
                    (run_dir / "results.json").write_text(json.dumps(results, indent=2))
    finally:
        if args.provider == "ollama" and not args.keep_model_loaded:
            subprocess.run(["ollama", "stop", args.model], capture_output=True)
    card = scorecard(results, variants, args.model, stamp)
    (run_dir / "scorecard.md").write_text(card)
    print(card)
    if args.notify:
        notify(f"pi-micro eval done ({args.model}): " + ", ".join(f"{v} {weighted(results, v):.0%}" for v in variants) + f". {run_dir}/scorecard.md")


if __name__ == "__main__":
    main()
