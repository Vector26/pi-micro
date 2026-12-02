<div align="center">

# 🧩 pi-micro

### A small local model, held to an engineer's process.

pi-micro is a harness for [pi](https://github.com/badlogic/pi) that turns models **under 20B parameters** into
coding agents that ask before they build, write the test first, prove every change, and cannot wreck your files.

[![pi 0.67.1](https://img.shields.io/badge/pi-0.67.1-7c3aed)](https://github.com/badlogic/pi)
[![models under 20B](https://img.shields.io/badge/models-under%2020B-0ea5e9)](#-pick-a-model)
[![Docker sandbox](https://img.shields.io/badge/sandbox-Docker-2496ED?logo=docker&logoColor=white)](#-safety-always-on)
[![tests](https://img.shields.io/badge/tests-51%20passing-22c55e)](#-tests)
[![eval](https://img.shields.io/badge/eval-98%25%20vs%20stock%20pi%2082%25-f59e0b)](#-results)

[Install](#-install) · [Run](#-run) · [Why](#-why-pi-micro) · [How it works](#-how-it-works) · [Results](#-results) · [Safety](#-safety-always-on)

</div>

---

## 🚀 Install

```bash
curl -fsSL https://raw.githubusercontent.com/Vector26/pi-micro/main/install.sh | bash
```

The script clones pi-micro to `~/.local/share/pi-micro`, links `pi-micro` and `pi-micro-sandbox` into `~/.local/bin`,
and installs pi 0.67.1 with npm **only if no pi is installed** (an existing pi is left alone). Run it again to update.

| Needs | Why |
|---|---|
| **Docker** | every tool call runs in a sandbox container (the image is built locally, nothing is pulled) |
| **Node.js ≥ 20.6** | pi; **≥ 22.18** for `pi-micro-sandbox` and the tests |
| **git** | the install |
| **a model server** | llama-server, ollama, or any OpenAI-compatible endpoint |

<details>
<summary><b>Manual install</b></summary>

```bash
npm install -g @mariozechner/pi-coding-agent@0.67.1
git clone https://github.com/Vector26/pi-micro && cd pi-micro
ln -s "$PWD/bin/pi-micro" "$PWD/bin/pi-micro-sandbox" ~/.local/bin/   # or put bin/ on PATH
npm test                                                             # Node >= 22.18
```

</details>

## ▶️ Run

Run it **inside the project folder**: that folder is the only place the model can write.

```bash
cd my-project
pi-micro                                                      # interactive TUI
pi-micro -p "the test in tests/test_parser.py fails, fix it"  # headless, one request
pi-micro-sandbox python3 -m pytest -q                         # run the model's code yourself, sandboxed
```

In the TUI, `/goal` shows the goal it is holding and `/agenda` shows its plan. pi-micro keeps its own settings,
models and sessions in its `agent/` folder, so your normal `~/.pi` setup is never touched.

### 🧠 Pick a model

```bash
ollama pull qwen2.5:7b
PI_MICRO_PROVIDER=ollama PI_MICRO_MODEL=qwen2.5:7b pi-micro
```

The default is **Gemma 4 26B-A4B** (mixture of experts, 4B active) on a llama-server at `127.0.0.1:8081`. Add or
change servers in [`agent/models.json`](agent/models.json). The launcher warns when a model looks like 20B or more
(for MoE names such as `26b-a4b` it counts the active parameters).

---

## 💡 Why pi-micro

Stock pi is a great general agent: it trusts the model to plan, test and stop at the right time. A frontier model
can. A 4B-active model loses the goal, loops in its thinking, types tool calls as text, skips the tests and says
"done" when it is not. pi-micro takes those decisions away from the model and gives them to **code**.

```mermaid
flowchart LR
    subgraph A["🤖 Stock pi / a typical coding agent"]
        direction TB
        a1["A general prompt"] --> a2["The model decides<br/>what to do next"]
        a2 --> a3["Runs commands<br/>on your machine"]
        a3 --> a4{"The model says<br/>'done'"}
        a4 --> a5["You find out<br/>whether it works"]
    end
    subgraph B["🧩 pi-micro"]
        direction TB
        b1["140-word prompt +<br/>one instruction per call"] --> b2["The harness picks the phase<br/>from measured facts"]
        b2 --> b3["Every tool call runs<br/>in a Docker sandbox"]
        b3 --> b4["The harness runs the tests<br/>after every change"]
        b4 --> b5{"Tests green and every<br/>criterion reviewed"}
    end
```

| | Stock pi / typical agent | 🧩 pi-micro |
|---|---|---|
| **Process** | left to the model's judgment | a state machine in code: one phase, one instruction, only that phase's tools |
| **Requirements** | starts from the first message | at most 3 numbered questions, then a **brief** with testable criteria you confirm |
| **Tests** | if the model thinks of them | written **first**, for each step; code changes are refused until a test fails |
| **Proof** | the model runs tests when it remembers to | the harness runs the check after **every** change and shows the result |
| **"Done"** | when the model says so | when the check passes and each criterion is traced to code and a test |
| **Small-model failures** | thinking loops, text tool calls, cut-off writes, lost goal | watchdog, text-call detection, cut-off notes, goal pinned to every call |
| **Your files** | commands run on your machine | sandbox with no network; destructive actions need your typed approval after a dry run |
| **Context** | compacted at the end of a run or after an overflow | old tool output clipped; agenda-shaped compaction mid-run |

**The price:** on easy tasks pi-micro spends 2-3x the turns of stock pi. On the hard project the extra rigor paid
off: 44/46 hidden tests against 38/46 ([results](#-results)).

---

## ⚙️ How it works

### The engineering process

The harness knows which phase the work is in. The model never has to remember the method: every call ends with one
line that names the phase and the one thing to do now.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> UNDERSTAND: your request
    UNDERSTAND --> PLAN: brief recorded
    PLAN --> TEST: 2-6 steps
    TEST --> BUILD: a test fails
    BUILD --> BUILD: still red
    BUILD --> TEST: green, next step
    BUILD --> REVIEW: last step green
    REVIEW --> [*]: every criterion proven
```

| Phase | When | The model is told | Refused |
|---|---|---|---|
| 🔎 **UNDERSTAND** | a goal, no brief | ask at most 3 numbered questions and stop, or call `brief` (headless: call `brief`, open points become assumptions) | any file change; more than 3 questions |
| 🗺️ **PLAN** | brief, no plan | 2-6 steps, step 1 the smallest version that runs end to end | any file change; more than 6 steps |
| 🧪 **TEST** | open step, no failing test | write a test that fails until this step works | changing code that is not a test |
| 🔨 **BUILD** | the check fails | make it pass with the least code; the failing line is in view | closing the step while the check fails |
| ✅ **REVIEW** | all steps closed | the goal verbatim and every criterion: where it is done, which test proves it | — |

What the model actually sees at the end of each call:

```text
[pi-micro] GOAL: «Build a todo CLI with priorities and JSON storage» · STEP 2/3 «priorities» · BUILD: make the check pass with the least code. CHECK FAILING — 1 failed, 4 passed.
```

### One tool call, end to end

```mermaid
sequenceDiagram
    autonumber
    participant M as 🤖 Model
    participant H as 🧩 Harness
    participant S as 📦 Sandbox
    M->>H: edit todo.py
    H->>H: allowed in this phase? file seen? not a mass delete?
    H->>S: apply the edit (no network, only the project is writable)
    S-->>H: ok
    H->>S: run the brief's check (python3 -m pytest -q)
    S-->>H: exit 1 · 1 failed, 4 passed
    H-->>M: edit result + CHECK FAILING (exit 1) and the last lines
    Note over M,H: green in BUILD: the harness closes the step and names the next one
```

<details>
<summary><b>The details of the process</b></summary>

- **The brief** (summary ≤100 words, 2-12 testable criteria, the check command, assumptions) is confirmed or
  corrected by you in a dialog; a headless run records it. The harness runs the check right away, so a bug fix
  starts from its measured failure.
- **The check is run by the harness**, in the sandbox, after every change. Its result is appended to that change's
  tool result (`[pi-micro] CHECK FAILING (exit 1): <last 15 lines>`). When it turns green in BUILD, the harness
  closes the step. Nothing is inferred from what the model says or which commands it runs.
- **Test before code**: "no failing test" means the check passes, or it fails while the project has no test file at
  all. A test file is one by convention (`tests/`, `test_*.py`, `*_test.go`, `*.test.ts`) or the file the brief's
  check names. After 3 refusals in one step a code change goes through (logged), so a weak tool-caller never gets stuck.
- **Stuck in BUILD**: after 3 changes in a row that leave the check failing, the line adds: stop editing, read the
  failure, name its cause in one line, then change one thing. Exit code 126/127 (the check command itself is
  missing) says to fix the brief's check.
- **Stopping early**: a headless run that stops in PLAN, TEST or BUILD is sent back with its phase line (twice per
  request at most). With a UI, a stop with a question is legitimate; a status report without one is sent back once.
  A tool call written as text (`brief(summary=…)` in a code block) is named and sent back. A request that never
  tried to change a file is a question, and its answer stands.
- **Short replies**: prose is capped at 100 words (code blocks do not count).
- **Thinking cap**: local reasoning models get `thinking_budget_tokens: 4096` per request.
- **Prompt size**, measured on the first request of a build task: injected messages 737 → 114 tokens, appended
  system prompt 562 → 140 words, tool schemas 1,356 → 1,194 tokens. In UNDERSTAND and PLAN the model sees only the
  read-only tools plus `brief` or `agenda`.

</details>

### The layers

| Layer | What it does | Where |
|---|---|---|
| 📌 **anchor** | ends every LLM call with the goal, the step and the one thing to do; never stored, never piles up | `context` hook |
| 🧭 **flow** | the phases above, moved by measured facts | `lib/flow.ts` |
| ⏱️ **watchdog** | thinking over budget or repeating itself: steer to "decide now" and drop one thinking level; a reply cut off at the output limit gets a note to write big files in pieces | `message_update` |
| 📋 **agenda** | the goal verbatim, later instructions, the plan with one NOW item; survives compaction and resume | `lib/agenda.ts` |
| ✂️ **aging** | tool output older than the newest 4 is clipped, in steps of 4 so the KV cache stays warm | `lib/compact.ts` |
| 🗜️ **compact** | mid-run virtual cut at 40-70% fill, replaced by an agenda checkpoint (pi itself only compacts at the end of a run) | `lib/compact.ts` |
| 🚧 **gates** | phase gates; an unseen edit gets the file's text back; a write that deletes most of a big file is stopped once; the 3rd identical call is blocked | `lib/gates.ts` |

<details>
<summary><b>More on the layers</b></summary>

- The prompt budget is the window minus the reply reserve, and fill is measured from the server's own token counts
  (chars/4 undercounts code, and an undercount is how a long headless run overflows the window).
- Compaction keeps the goal and instructions verbatim, collapses finished milestones to one line, expands the active
  one, and keeps failed approaches, files touched and optional model-written working notes.
- All layers fail open. Switch any off for A/B runs: `PI_MICRO_OFF=anchor,gates`. Every harness action is logged as
  JSONL to `logs/<session-id>.jsonl`.

</details>

---

## 🛡️ Safety (always on)

`extensions/safety.ts` is separate from the layers, and `PI_MICRO_OFF` cannot switch it off.

```mermaid
flowchart LR
    A["Model: rm -rf src/"] --> B{"Destroys your<br/>existing work?"}
    B -- no --> R["Runs in the sandbox"]
    B -- yes --> C["Blocked: find a safe way<br/>edit, or mv to .bak"]
    C --> D["Or propose_action<br/>with a reason and an undo plan"]
    D --> E["You see a card: what it does,<br/>dry-run impact, git status"]
    E -->|you type the phrase| F["Snapshot, then it runs<br/>exactly once"]
    E -->|deny, timeout, headless| G["Refused"]
```

<details>
<summary><b>Every guard in detail</b></summary>

| Guard | What it does |
|---|---|
| **sandbox** | `read`, `write`, `edit` and `bash` run in a throwaway Docker container built from read-only host mounts (`/usr`, a few `/etc` files, your Python packages) plus the workspace: no network, the workspace is the only writable path, `/home` and the Docker socket are absent, no capabilities, no-new-privileges (sudo fails), no supplementary groups, 2 GB / 4 CPU / 256 process limits, `HOME=/tmp` (private, thrown away), bash timeout 300 s. `.git/config` and `.git/hooks` are mounted read-only so the model cannot plant code that runs when *you* use git; new ones are reported. No Docker = the tools fail; nothing falls back to the host. The image is a 31-byte skeleton built locally. |
| **workspace** | Refuses to give the model `/`, your home folder, system folders, a folder holding `.ssh`/`.gnupg`/`.aws`, or any folder containing pi-micro itself (it could rewrite its own safety layer). |
| **approval** | Destructive actions on your *existing* work are blocked: `rm`/`find -delete`/`git rm`/`git clean`, overwriting a file with `>`, `mv`/`cp` onto an existing file, `truncate`, `git reset --hard`, `git checkout --`/`restore`, stash drop, history rewrites, `dd`, recursive `chmod`, SQL `DROP/DELETE`, inline `os.remove`/`rmtree`, a `write` that drops most of a file, an `edit` that removes 30+ lines. The model is told to find a safe way first, or call `propose_action` with the proposal id, a full-sentence reason and an undo plan. You then see a card: the exact action, what it does **in harness-written words**, the impact **measured by a dry run** in the sandbox (files, sizes, git-tracked vs uncommitted, a sample), the model's reason and undo plan, the safety net and your goal. Deny / Approve / Ask the model to explain more; approving needs typing a phrase that contains the measured count (`delete 3`). Default deny, 10-minute timeout = deny, headless (`-p`) = always deny, a denied action is refused if retried, approval runs exactly the stored call once. |
| **free zone** | Files the model created this session, caches (`__pycache__`, `.pytest_cache`, `*.pyc`), paths that do not exist, and anything outside the workspace need no approval. |
| **snapshot** | Before the first change of a session and before every approved action, the workspace is archived to `~/.local/state/pi-micro/snapshots/` (newest 40 kept; skipped above 300 MB, and the card says so). |

Every block and decision is logged (`safety_block`, `safety_proposal`, `safety_decision`, `safety_snapshot`, `safety_git_trap`).

</details>

---

## 📊 Results

Graded by **hidden tests** the agent never sees, run inside the sandbox. Same model (Gemma 4 26B-A4B, 256k context),
same safety layer; *stock pi* gets no phases, gates or system prompt. Every build was also tested by hand.

| Weighted score, run `phases-20261202-1718` | |
|---|---|
| 🧩 **pi-micro** | `███████████████████▋` **98%** |
| 🤖 stock pi | `████████████████▍   ` 82% |

| Project | Level | Task | 🧩 pi-micro | 🤖 stock pi |
|---|---|---|---|---|
| e1-wordfreq | easy | new CLI + function from a spec | 11/11 | 11/11 |
| e2-roman-fix | easy | fix a buggy module against failing tests | 34/35 | 35/35 |
| m1-todo-cli | medium | multi-command CLI, JSON persistence, exit codes | **14/14** | 6/14 |
| m2-shop-discounts | medium | extend a package (Decimal money rules) without breaking it | 19/19 | 19/19 |
| h1-calc | hard | interpreter: tokenizer, precedence, functions, recursion limit, CLI | **44/46** | 38/46 |

> [!NOTE]
> One run per variant, and runs vary: stock pi scored 43, 31 and 38/46 on h1 in three runs, and 14/14 and 6/14 on
> m1. Compare means with `eval/run.py --repeat 3`.

<details>
<summary><b>Every run so far, and what each one taught</b></summary>

| run | context | e1 | e2 | m1 | m2 | h1 | weighted micro / plain |
|---|---|---|---|---|---|---|---|
| `full-20261202-1253` | 16k | 11/11 · 11/11 | 35/35 · 34/35 | 12/14 · 14/14 | 19/19 · 19/19 | 1/46 · 0/1 | 64% / 66% |
| `h1-256k-20261202-1350` | 256k | | | | | 27/46 · 43/46 | |
| `full3-20261202-1514` | 256k | 11/11 · 11/11 | 35/35 · 35/35 | 14/14 · 14/14 | 19/19 · 19/19 | 0/1 (timeout) · 31/46 | 67% / 89% |
| `phases-20261202-1718` (per-step phases, short prompt) | 256k | 11/11 · 11/11 | 34/35 · 35/35 | 14/14 · 6/14 | 19/19 · 19/19 | **44/46** · 38/46 | **98% / 82%** |
| `v3-20261202-1812` (whole-spec tests first; micro only, not adopted) | 256k | 11/11 | 35/35 | 14/14 | 19/19 | 35/46 | 92% / — |

Cells are micro · plain.
- Easy and medium: both pass nearly every hidden test; pi-micro takes 2-4x the time and 3-10x the prompt tokens.
- Early hard-project losses were harness bugs, each fixed after the run that exposed it: test scripts not recognized
  as checks, runaway thinking ending a headless run, stale edits followed by whole-file rewrites, a partial write that
  deleted the model's own lexer and evaluator.
- `phases` is the first version that beats stock pi: the process moved from the prompt into the harness, the prompt
  shrank to a quarter, and the skills and recall steers were removed. On h1 its interpreter handles `2 ** -1`,
  functions, scoping and the recursion limit; stock pi's rejects `2 ** -1`, chains comparisons and misreports syntax
  errors.
- `v3` (tests for the whole spec first, then the whole build) matched stock pi's turn count but lost h1: its own tests
  passed while functions and the CLI were never built. Per-step tests keep whole features from being skipped.
- Hand-testing finds what hidden tests miss: both variants crash on a directory argument (e1), accept
  `to_roman(3.5)` (e2), accept empty task text (m1) and raise AttributeError for `apply_code(None)` (m2).

</details>

### 🧪 The eval suite

```bash
eval/run.py --self-check                     # reference solutions score 100%, seeds score low (no model needed)
eval/run.py                                  # pi-micro vs stock pi, every project, sequential
eval/run.py --variants micro --projects e1-wordfreq,e2-roman-fix
eval/run.py --projects h1-calc --repeat 3    # compare means, not single runs
eval/run.py --projects x1-redis              # expert: a Redis-compatible server, up to 1 h per variant
```

`x1-redis` (opt-in) asks for a Redis-compatible server: RESP2 with pipelining, expiry, lists with BLPOP, hashes,
MULTI/EXEC, pub/sub and append-only persistence, graded by 59 tests that start the server and talk to it over a socket.
The seed is committed to git first (the "user's existing work"); grading copies the result plus the hidden tests to
a fresh folder and runs pytest in the sandbox. Each run writes `eval/results/<stamp>/scorecard.md` with score, time,
turns, tokens and every harness event. `--notify` POSTs a one-line summary to `127.0.0.1:8001/notify`.

---

## 🎛️ Settings

| Env | Default | Meaning |
|---|---|---|
| `PI_MICRO_PROVIDER`, `PI_MICRO_MODEL` | `llama-gpu`, `gemma-4-26b-a4b` | Model (from `agent/models.json`) |
| `PI_MICRO_THINKING` | `low` | Starting thinking level |
| `PI_MICRO_OFF` | — | Layers to disable: anchor, watchdog, aging, compact, gates (safety is not a layer) |
| `PI_MICRO_THINK_BUDGET` | `6000` | Thinking chars per message before the watchdog fires |
| `PI_MICRO_AGING_KEEP` | `4` | Tool results kept whole |
| `PI_MICRO_COMPACT_AT` / `_AT_MILESTONE` | `0.7` / `0.4` | Context fill for a virtual cut |
| `PI_MICRO_COMPACT_NOTES` | `1` | Ask the model for working notes during compaction (`0` = harness-only summary) |
| `PI_MICRO_LOG_DIR` | `logs/` | JSONL event log |
| `PI_MICRO_SNAPSHOT_DIR` / `_SNAPSHOT_MAX_MB` | `~/.local/state/pi-micro/snapshots` / `300` | Workspace archives |
| `PI_MICRO_NODE` | — | Node ≥ 22.18 for `pi-micro-sandbox` and the tests |

Tuned for small windows and slow decoding: every threshold is a fraction of the context window, compaction reserves
2k for the reply and keeps 5k of recent turns, thinking budgets are short, and few full tool outputs are kept.
The default Gemma server runs 256k context with 2 slots; on a 16 GB GPU `--fit` moves some weights to CPU
(about 82 tok/s instead of 110).

## 🧪 Tests

```bash
npm test   # = scripts/test.sh, Node >= 22.18
```

- `tests/lib.test.ts` covers every pure module.
- `tests/harness.test.ts` runs real pi `AgentSession`s with pi's faux model playing a small model, and asserts on the
  exact context it receives.
- `tests/safety.test.ts` covers the classifier, the workspace guard, the sandbox with real containers (network, home,
  `/etc`, `/usr`, sudo, docker socket, groups, timeout kill, git hooks) and the approval flow end to end. Docker tests
  are skipped when Docker is absent.

## ⚠️ Known limits

- The destructive-command classifier is heuristic (a script file that deletes things, `sed -i` that drops lines).
  What it misses is still confined to the workspace and covered by the session-start snapshot.
- Code the model writes is untrusted when *you* run it outside the sandbox; use `pi-micro-sandbox`.
- Your own `!command` lines in the TUI run on the host, as in stock pi.
- pi does not await `turn_end`/`agent_end` handlers, so a follow-up queued there can miss a run that is already
  stopping. The CHECK line in the pin covers it; in `-p` mode a missed follow-up is only logged (`gate_missed`).
- The anchor, gates and follow-ups act between LLM calls; only the watchdog intervenes mid-reply.
- The check runs after every change, inside the 120 s sandbox limit: name a fast subset as the brief's check when
  the full suite takes minutes.
- Measured on one live model so far (Gemma 4 26B-A4B).

---

<div align="center">
<sub>Built on <a href="https://github.com/badlogic/pi">pi</a> by Mario Zechner (MIT). pi-micro adds extensions, a 140-word system prompt and a launcher; pi's own source is unchanged.</sub>
</div>
