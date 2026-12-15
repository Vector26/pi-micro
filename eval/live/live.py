#!/usr/bin/env python3
"""Real interactive sessions: pi-micro in RPC mode on the local GPU model, every dialog answered by a simulated
non-programmer (the same model, playing a persona that knows only what it wants). Everything the agent runs is in
pi-micro's Docker sandbox; hidden tests grade the result in the sandbox afterwards. Resumable: finished runs are
kept in runs.jsonl and skipped.
  python3 eval/live/live.py run [--reps 1] [--scenarios a,b]   |   python3 eval/live/live.py report
"""
import argparse, json, os, shutil, subprocess, sys, threading, time, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
STATE = Path(os.environ.get("LIVE_STATE", Path.home() / ".local/state/pi-micro-live"))
LLM = os.environ.get("LIVE_LLM", "http://127.0.0.1:8081/v1/chat/completions")
MODEL = "gemma-4-26b-a4b"
RUN_TIMEOUT_S = 2400
USER_TURNS = 3


def user_llm(prompt, max_tokens=2000):
    body = json.dumps({"model": MODEL, "messages": [{"role": "user", "content": prompt}], "max_tokens": max_tokens,
                       "temperature": 0.3, "thinking_budget_tokens": 1024}).encode()
    req = urllib.request.Request(LLM, body, {"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        return (json.load(r)["choices"][0]["message"].get("content") or "").strip()


PERSONA = ("You are a person who has never programmed. You only know what you want, in everyday words:\n{persona}\n"
           "Never use technical words. If you do not understand something, say so. Keep answers short.\n")


def answer_select(persona, title, options):
    listing = "\n".join(f"{i + 1}. {o}" for i, o in enumerate(options))
    out = user_llm(PERSONA.format(persona=persona) + f"\nThe program asks you:\n{title}\n\nChoices:\n{listing}\n\n"
                   "Pick the choice that matches what you want. If none matches, pick the one about explaining it yourself. "
                   "Reply with the number only.")
    digits = "".join(c for c in out if c.isdigit())
    i = int(digits[:2]) - 1 if digits else 0
    return options[i] if 0 <= i < len(options) else options[0]


def answer_text(persona, title, context=""):
    return user_llm(PERSONA.format(persona=persona) + (f"\nWhat the program said before:\n{context[-1500:]}\n" if context else "")
                    + f"\nThe program asks you:\n{title}\n\nWrite your answer (one to three sentences).")


def next_turn(persona, last):
    out = user_llm(PERSONA.format(persona=persona) + f"\nThe program just told you:\n{last[-2500:]}\n\n"
                   "If it is finished and you are happy, reply exactly DONE. If it asks you something, or something is missing "
                   "or wrong for what you want, reply with what you would tell it (one to three sentences).")
    return None if out.strip().upper().startswith("DONE") else out


class Session:
    def __init__(self, cmd, cwd, env, log):
        self.p = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=open(log, "w"), text=True, bufsize=1, start_new_session=True)
        self.events, self.lock = [], threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            with self.lock:
                self.events.append(ev)

    def send(self, obj):
        self.p.stdin.write(json.dumps(obj) + "\n")
        self.p.stdin.flush()

    def kill(self):
        try:
            os.killpg(self.p.pid, 9)
        except ProcessLookupError:
            pass


def text_of(msg):
    c = msg.get("content")
    if isinstance(c, str):
        return c
    return "\n".join(b.get("text", "") for b in (c or []) if isinstance(b, dict) and b.get("type") == "text")


def one_run(sc, rep, root):
    key = f"{sc['id']}-r{rep}"
    rd = root / "raw" / key
    shutil.rmtree(rd, ignore_errors=True)
    ws = rd / "ws"
    ws.mkdir(parents=True)
    for name, text in (sc.get("seed") or {}).items():
        (ws / name).write_text(text)
    shutil.copytree(ROOT / "agent", rd / "agent")
    env = {**os.environ, "PI_TELEMETRY": "0", "PI_MICRO_AGENT_DIR": str(rd / "agent"), "PI_MICRO_PROVIDER": "llama-gpu",
           "PI_MICRO_MODEL": MODEL, "PI_MICRO_LOG_DIR": str(rd / "logs")}
    s = Session([str(ROOT / "bin" / "pi-micro"), "--mode", "rpc"], ws, env, rd / "stderr.log")
    shown = []  # everything put in front of the user: (kind, text)
    t0, seen, turns, timed_out = time.time(), 0, 0, False
    s.send({"type": "prompt", "message": sc["request"]})
    last_reply, idle_since, waiting_plain = "", None, False
    while True:
        if time.time() - t0 > RUN_TIMEOUT_S:
            timed_out = True
            break
        with s.lock:
            new = s.events[seen:]
            seen = len(s.events)
        if not new:
            if s.p.poll() is not None:
                break
            if idle_since and time.time() - idle_since > (45 if waiting_plain else 2):
                # The run ended: the simulated user reads it and replies, or is done.
                idle_since, waiting_plain = None, False
                if turns >= USER_TURNS:
                    break
                said = next_turn(sc["persona"], last_reply)
                if said is None:
                    break
                turns += 1
                shown.append(("user", said))
                s.send({"type": "prompt", "message": said})
            time.sleep(0.5)
            continue
        for ev in new:
            t = ev.get("type")
            if t == "extension_ui_request":
                m = ev.get("method")
                if m == "select":
                    shown.append(("dialog", ev.get("title", "") + "\n" + "\n".join(ev.get("options", []))))
                    picked = answer_select(sc["persona"], ev.get("title", ""), ev.get("options", []))
                    shown.append(("answer", picked))
                    s.send({"type": "extension_ui_response", "id": ev["id"], "value": picked})
                elif m == "input":
                    shown.append(("dialog", ev.get("title", "")))
                    said = answer_text(sc["persona"], ev.get("title", ""), last_reply)
                    shown.append(("answer", said))
                    s.send({"type": "extension_ui_response", "id": ev["id"], "value": said})
                elif m == "confirm":
                    shown.append(("dialog", f"{ev.get('title', '')}\n{ev.get('message', '')}"))
                    s.send({"type": "extension_ui_response", "id": ev["id"], "confirmed": True})
                elif m == "editor":
                    s.send({"type": "extension_ui_response", "id": ev["id"], "cancelled": True})
                elif m == "notify":
                    shown.append(("notify", ev.get("message", "")))
            elif t == "message_end":
                msg = ev.get("message") or {}
                if msg.get("role") == "assistant" and text_of(msg).strip():
                    last_reply = text_of(msg)
                    shown.append(("reply", last_reply))
                if msg.get("customType") == "pi-micro-plain":
                    shown.append(("plain", text_of(msg)))
                    last_reply = text_of(msg)
                    waiting_plain = False
                    idle_since = time.time()
            elif t == "agent_start":
                idle_since = None
            elif t == "agent_end":
                idle_since, waiting_plain = time.time(), True
    s.kill()
    secs = round(time.time() - t0)
    (rd / "events.jsonl").write_text("\n".join(json.dumps(e) for e in s.events))
    (rd / "shown.json").write_text(json.dumps(shown, indent=1))
    # Grade: the workspace plus the hidden tests, in the sandbox.
    g = rd / "grade"
    shutil.copytree(ws, g, ignore=shutil.ignore_patterns(".git", "__pycache__", ".pytest_cache"))
    (g / "test_hidden_zz.py").write_text(sc["hidden"])
    r = subprocess.run([str(ROOT / "bin" / "pi-micro-sandbox"), "bash", "-c", "python3 -m pytest -q -p no:cacheprovider test_hidden_zz.py 2>&1 | tail -n 15"],
                       cwd=g, capture_output=True, text=True, timeout=300)
    tail = r.stdout.strip()
    import re
    passed = int((re.search(r"(\d+) passed", tail) or [0, 0])[1])
    failed = int((re.search(r"(\d+) failed", tail) or [0, 0])[1]) + int((re.search(r"(\d+) error", tail) or [0, 0])[1])
    # The commands to type are the user's input, quoted as is: the prose around them is what is measured.
    texts = [t.split("\n\nTo use it, type:")[0] if k == "plain" else t for k, t in shown]
    meter = json.loads(subprocess.run([os.environ.get("NODE22", "node"), str(HERE / "jargon.ts")], input=json.dumps(texts), capture_output=True, text=True).stdout or "[]")
    by = {}
    for (kind, _), m in zip(shown, meter):
        if kind not in ("user", "answer"):
            by.setdefault(kind, []).append(m["share"])
    sim_user = [m["share"] for (kind, _), m in zip(shown, meter) if kind in ("user", "answer")]
    events = []
    for f in (rd / "logs").glob("*.jsonl"):
        events += [json.loads(l) for l in f.read_text().splitlines() if l.strip()]
    res = {"key": key, "scenario": sc["id"], "rep": rep, "secs": secs, "timed_out": timed_out, "user_turns": turns,
           "hidden_passed": passed, "hidden_failed": failed, "solved": passed > 0 and failed == 0,
           "dialogs": len(by.get("dialog", [])), "max_jargon": {k: round(max(v), 3) for k, v in by.items()},
           "dialogs_over_5pct": sum(1 for x in by.get("dialog", []) if x > 0.05),
           "asks": sum(1 for e in events if e.get("event") == "ask_plain"), "stuck_asks": sum(1 for e in events if e.get("event") == "stuck_ask"),
           "confirmed": sum(1 for e in events if e.get("event") == "ask_plain" and e.get("confirmed")),
           "sim_user_jargon": round(max(sim_user), 3) if sim_user else 0, "grade_tail": tail[-400:]}
    (rd / "result.json").write_text(json.dumps(res, indent=1))
    shutil.rmtree(rd / "agent", ignore_errors=True)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["run", "report"])
    ap.add_argument("--name", default="live1")
    ap.add_argument("--reps", type=int, default=1)
    ap.add_argument("--scenarios", default="")
    a = ap.parse_args()
    root = STATE / a.name
    root.mkdir(parents=True, exist_ok=True)
    out = root / "runs.jsonl"
    done = {json.loads(l)["key"] for l in out.read_text().splitlines()} if out.exists() else set()
    if a.cmd == "run":
        scs = [s for s in json.loads((HERE / "scenarios.json").read_text()) if not a.scenarios or s["id"] in a.scenarios.split(",")]
        for rep in range(1, a.reps + 1):
            for sc in scs:
                if f"{sc['id']}-r{rep}" in done:
                    continue
                print(f"[{time.strftime('%T')}] {sc['id']} r{rep} ...", flush=True)
                res = one_run(sc, rep, root)
                with open(out, "a") as f:
                    f.write(json.dumps(res) + "\n")
                    f.flush()
                    os.fsync(f.fileno())
                print(f"    solved={res['solved']} hidden {res['hidden_passed']}/{res['hidden_passed'] + res['hidden_failed']} {res['secs']}s asks={res['asks']} jargon={res['max_jargon']}", flush=True)
    rows = [json.loads(l) for l in out.read_text().splitlines()] if out.exists() else []
    for r in rows:
        print(json.dumps({k: r[k] for k in ("key", "solved", "hidden_passed", "hidden_failed", "secs", "user_turns", "asks", "confirmed", "dialogs", "dialogs_over_5pct", "max_jargon", "sim_user_jargon")}))


if __name__ == "__main__":
    main()
