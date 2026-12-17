<div align="center">

# 🧩 pi-micro

### A small local model, held to an engineer's process.

pi-micro is a harness for [pi](https://github.com/badlogic/pi) that turns models **under 20B parameters** into
coding agents that ask before they build, write the test first, prove every change, and cannot wreck your files.

[![pi 0.67.1](https://img.shields.io/badge/pi-0.67.1-7c3aed)](https://github.com/badlogic/pi)
[![models under 20B](https://img.shields.io/badge/models-under%2020B-0ea5e9)](#-pick-a-model)
[![Docker sandbox](https://img.shields.io/badge/sandbox-Docker-2496ED?logo=docker&logoColor=white)](#-safety-always-on)
[![tests](https://img.shields.io/badge/tests-89%20passing-22c55e)](#-tests)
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
pi-micro-best -n 3 "add a --json flag to report.py"          # 3 candidates, cross-checked; the winner is applied
pi-micro-sandbox python3 -m pytest -q                         # run the model's code yourself, sandboxed
```

In the TUI, `/goal` shows the goal it is holding, `/agenda` its plan, `/checkpoints` its git checkpoints,
`/knowledge` what it remembers about this project, and `/index` indexes the project deeply (see the index layer). pi-micro keeps its own settings,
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
        b1["150-word prompt +<br/>one instruction per call"] --> b2["The harness picks the phase<br/>from measured facts"]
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
| **Downloads** | the model runs `git clone` itself | a `clone` tool the harness runs: https only, no hooks or submodules, you approve each download |
| **History** | commits when asked, or never | a git checkpoint after every green step, on a private ref; your branch, HEAD and staged files untouched |
| **YAGNI** | a line in the prompt | measured at review: new dependencies, new manifests, functions nothing calls |
| **Memory** | none between sessions | a per-project file with the verified check command and lessons, kept outside the project |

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
| 🔎 **UNDERSTAND** | a goal, no brief | settle open points with `ask` (one multiple-choice question per call), then call `brief` (headless: call `brief`, open points become assumptions) | any file change; a 2nd question in one ask; a slot asked twice; more than 5 asks |
| 🗺️ **PLAN** | brief, no plan | 2-6 steps, step 1 the smallest version that runs end to end | any file change; more than 6 steps |
| 🧪 **TEST** | open step, no failing test | write a test that fails until this step works | changing code that is not a test |
| 🔨 **BUILD** | the check fails | make it pass with the least code; the failing line is in view | closing the step while the check fails |
| ✅ **REVIEW** | all steps closed | the goal verbatim and every criterion: where it is done, which test proves it | — |

What the model actually sees at the end of each call:

```text
[pi-micro] GOAL: «Build a todo CLI with priorities and JSON storage» · STEP 2/3 «priorities» · BUILD: make the check pass with the least code. CHECK FAILING — 1 failed, 4 passed.
```

### Working like an engineer

| | What happens | You see |
|---|---|---|
| 📥 **clone** | The model asks for a repository with a reason. The harness checks the URL (https only, no credentials or `..`), shows you a card, then clones it in the sandbox with network on for that one command: `--depth 1`, no submodules, hooks off, objects checked. Headless runs clone only from hosts listed in `PI_MICRO_CLONE_HOSTS` (none by default). | the URL, the folder, the reason; Deny / Allow |
| 💾 **checkpoints** | Each step that turns the check green is committed to `refs/pi-micro/checkpoints` through a private git index. A folder without git gets a new repository; a subfolder of another repository gets none. Your branch, HEAD and staged files are never touched. | `Git checkpoint 3bc5262 saved` in the step's result; `/checkpoints`; go back with `git restore --source=<sha> -- .` |
| ✂️ **YAGNI audit** | At REVIEW the harness measures what was added: new dependencies (manifests and imports), top-level functions and classes nothing calls, files nothing imports. The model removes each one or says in one line why it stays. | `[pi-micro YAGNI] Measured by the harness…` |
| 🧠 **knowledge** | The check command that passed and up to 20 `LESSON:` lines the model writes at review go to `~/.local/state/pi-micro/knowledge/<hash of the project path>.md`, outside the project so a cloned repository cannot plant one. The next session starts with them. | `/knowledge` |

### Model-proofing: the harness does what a weak model cannot

The aim: the result should not depend on how good the model is. Every layer below replaces a judgment the model
used to make with something the harness measures or enforces.

| | What happens | Why a weak model needs it |
|---|---|---|
| 🔒 **grammar** | Headless PLAN, TEST and BUILD requests carry `tool_choice: "required"`. llama.cpp then samples under a strict grammar built from the offered tools: the reply cannot end until it holds a well-formed call to one of them. (After 30 calls in a row without a file change the requirement lifts, so a run can always end.) | Tool calls typed as prose, calls in the model's own markup, "I will now…" stops: they can no longer be produced, instead of being caught and sent back afterwards. |
| 🧾 **syntax** | Every changed `.py`, `.js`, `.sh` or `.json` file is parsed at once in the sandbox. An edit that breaks a file which parsed before is **undone** and returned as an error with the parser's line; a whole-file write that does not parse is reported (big files are written in pieces). | The exact error, on the file just changed, before a test run turns it into a confusing traceback three steps later. |
| ⏪ **rollback** | A baseline checkpoint is saved at the brief. In BUILD, the same failure 4 times in a row (timings and counts masked) or 8 red changes put the **code, never the tests,** back to the last checkpoint; the approach goes on the failed list and the model's view restarts from the agenda summary. The third time the step is given up (blocked). | A weak model patches on top of its own broken patches. A loop is now reversed and bounded, not just named. |
| 🧬 **mutants** | At REVIEW the harness plants up to 5 small bugs (flipped comparison, swapped boolean, off-by-one) one at a time in the code the run changed, in a scratch copy, and runs the check on each. Survivors are listed for the model to pin with an assertion. | The same model wrote the tests that judge its code; a test that asserts nothing is green too. |
| 🙋 **ask** | Clarification as a form: five slots (interface, behaviour, errors, constraints, done_when), one 2-4-option question per call, `You decide` and `Other` always offered. The answers go into the brief as *decided by the user*, and the question turns leave the model's view once the brief stands. | Intent comes out of clicks instead of a chat the model has to steer; the build context holds a spec, not a conversation. |
| 🔭 **scout** | "Where is X done?" with 1-5 search terms: the harness greps (sandboxed), then one model call that sees only the question and the hits answers in ≤80 words with `file:line`. | The main context gets three lines instead of a long hunt through search output. |
| 🎲 **best-of-N** | `pi-micro-best -n 3` runs three full pi-micro candidates on copies of the project, runs **every candidate's code against every candidate's tests**, and applies only the winner: its own check passes, it passes the most suites, smallest change on a tie. | One rollout of a small model is a coin flip; code that passes independently written tests is far more likely right than code that passes its own. |

### For people who do not program, and for honest answers

With a UI and the `plain` layer on, the user never has to read code or technical terms. Everything the harness puts
in front of them is measured by a deterministic jargon meter (code, file and function names, technical terms and
abbreviations count) and rewritten until at most **5%** of its words are technical.

| | What happens | Why |
|---|---|---|
| 💬 **side chat** | Each `ask` becomes a short side conversation: the question in everyday words, the user's answer (a choice, "you choose", or their own words), the model's technical reading of it, then a teach-back ("So, …") the user confirms. Up to 4 rounds until both sides agree; the build sees only the settled decision. | A weak model guesses when it is unsure; a person who does not program cannot answer a technical question. |
| ✋ **one example** | Before the first brief the user is asked for one example of use in their own words ("I type … and it shows …"); the brief must match its names, commands and outputs. | Preference questions ("a website or typing?") never surfaced the exact use: live runs built working programs under made-up names. |
| ⚠️ **unusual situations** | Up to 3 plain questions about what the request leaves open (the same thing twice, something missing, zero, wrong input); the answers become criteria with the user's exact wording for any message shown. | People know these answers but never volunteer them: every hidden test that failed in the live runs was one of them. |
| 🗣️ **plain summary** | A final reply above 5% gets a plain-words version, with the commands to type copied as written. A rewrite that changes a number or its kind (a 20% tip told as "$20") or opens by repeating the request is redone. | The model's own report is written for an engineer. |
| 🏁 **finish audit** | At REVIEW the harness reads the whole change since the baseline: empty function bodies, TODO/FIXME, `NotImplemented`, debug leftovers, silenced errors, skipped tests, removed assertions, deleted test files, steps given up. "I can't" and hedged answers are sent back once, or put to the user. | "Done" from a weak model often means "done except the hard part". |
| 🔍 **claims** | Names a change introduces are imported in the sandbox (`json.dumpz` → "did you mean dump or dumps?"); citations in the final answer (`file:line`, test names, URLs) are checked to exist. A test written first may name project code that does not exist yet. | Hallucinated APIs and invented proof. |
| 🗺️ **index** | A per-project code index (symbols, definitions, callers, tests; BM25, plus vectors when `PI_MICRO_EMBED_URL` is set) behind a `lookup` tool (search, def, refs, callers, tests, related files); a bug report gets the likely files pinned at UNDERSTAND. `/index` goes deeper and may take long: SCIP indexers (`scip-python`, `scip-typescript`, `scip-java`, `scip-go`, from PATH or `PI_MICRO_TOOLS_DIR`) give exact uses and callers, then the model writes a note on what each file and definition does, searched with the code and shown next to hits. Saved in the project's `.pi-micro/` folder (git-ignored), signed with a key outside the project, so a cloned repository cannot plant one. `/index status`, `/index stop`; headless: `pi-micro -p /index`. | A small model lost in a large repository reads the wrong files; a bug report's words are not the code's names. |
| 🌐 **research** | `research` searches the web through `PI_MICRO_SEARCH_URL`, reads the top pages and answers with sources; https only, private addresses refused. A UI user allows it once per session; headless runs need `PI_MICRO_WEB=1`. | Current docs beat a small model's memory. |
| 📍 **trace** | A failing check is read for its stack frames (Python, pytest, Java, JS, Go, Rust), innermost first, with the source line; a missing package, an unknown command or no network is named as the environment, not the code. | The model fixes where it fails instead of where it guesses. |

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
  starts from its measured failure. A check that runs the program instead of tests is refused once (naming the
  request's own test command, if it gives one); the same brief sent again is accepted, so a refusal never stalls a run.
- **The check is run by the harness**, in the sandbox, after every change. Its result is appended to that change's
  tool result (`[pi-micro] CHECK FAILING (exit 1): <last 15 lines>`). When it turns green in BUILD, the harness
  closes the step. Nothing is inferred from what the model says or which commands it runs.
- **Test before code**: "no failing test" means the check passes, or it fails while the project has no test file at
  all. A test file is one by convention (`tests/`, `test_*.py`, `*_test.go`, `*.test.ts`) or the file the brief's
  check names. After 3 refusals in one step a code change goes through (logged), so a weak tool-caller never gets stuck.
- **Stuck in BUILD**: after 3 changes in a row that leave the check failing, the line adds: stop editing, read the
  failure, name its cause in one line, then change one thing; if the failure does not show its cause (an empty
  reply, a dropped connection), call the failing code directly and print the full error; a test can be wrong too,
  judged by the goal's words. Exit code 126/127 (the check command itself is
  missing) says to fix the brief's check.
- **Stopping early**: a headless run that stops in PLAN, TEST or BUILD is sent back with its phase line. A model that
  changed files since the last follow-up is working, so only stops in a row without a change count: the second ends
  the run. With a UI, a stop with a question is legitimate; a status report without one is sent back once.
  A tool call written as text (`brief(summary=…)` in a code block), or left in the model's own markup in the reply
  or the reasoning (Gemma's `<|tool_call>call:bash{…}`), is quoted and sent back: that is an attempt, not a stop,
  so it has its own cap (3 in a row) and leaves the stop cap alone. A request that never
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
| ⏱️ **watchdog** | thinking over budget (only where the server does not cap thinking itself: a local reasoning model gets a 4096-token cap and keeps its reasoning) or repeating itself (a passage on its third pass), or 200 blank characters in a row: the reply is stopped and resumed with the end of its reasoning ("act on it"; a loop is not handed back); each stop with no action in between doubles the next budget (up to 4x); one thinking level down where the provider takes levels. Over 4000 chars of text before any tool call is code typed as text: stopped, "write files". A reply cut off at the output limit gets a note to write big files in pieces | `message_update` |
| 📋 **agenda** | the goal verbatim, later instructions, the plan with one NOW item; survives compaction and resume | `lib/agenda.ts` |
| ✂️ **aging** | tool output older than the newest 4 is clipped, in steps of 4 so the KV cache stays warm | `lib/compact.ts` |
| 🗜️ **compact** | mid-run virtual cut at 40-70% fill, replaced by an agenda checkpoint (pi itself only compacts at the end of a run) | `lib/compact.ts` |
| 🚧 **gates** | phase gates; an unseen edit gets the file's text back; a write that deletes most of a big file is stopped once; the 3rd identical call is blocked | `lib/gates.ts` |
| 🧠 **knowledge** | what earlier sessions verified and learned about this project, added to the system prompt | `lib/knowledge.ts` |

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
- `redis-20261202-1938` (x1-redis, expert, opt-in, 60 minutes): pi-micro **2/59**, stock pi **0/59**. Both are
  beyond this model in one run. Stock pi's server never starts (`Any` used without its import) and it stopped after
  13 minutes without running it. pi-micro's server takes 200 clients and pub/sub, but drops the connection on
  SET, GET and INCR; it was tracing that crash when its second follow-up ran out at 35 minutes. The cap now counts
  only stops without a file change. An earlier run was cut short by a power failure.
- `redis-20261202-2144` (pi-micro only, after the headless runner): **18/59**. Its log showed where the hour went:
  replies that typed ~34k chars of code as text until the output limit, 11 minutes of test runs hung on a server
  that never answered (120 s each), and 19 thinking stops in a row, each just as the reasoning reached its answer
  (its own test expected the wrong LPUSH count). Fixed after it: headless replies are stopped and resumed,
  code typed as text is cut early, a stopped reply's reasoning is handed back, and a hung check is cut at 5x its
  slowest finished run.

</details>

### 🧪 The eval suite

```bash
eval/run.py --self-check                     # reference solutions score 100%, seeds score low (no model needed)
eval/run.py                                  # pi-micro vs stock pi, every project, sequential
eval/run.py --variants micro --projects e1-wordfreq,e2-roman-fix
eval/run.py --projects h1-calc --repeat 3    # compare means, not single runs
eval/run.py --projects x1-redis              # expert: a Redis-compatible server, up to 1 h per variant
eval/run.py --variants micro,best --repeat 3 # best-of-3 against one rollout
eval/run.py --models llama-gpu/gemma-4-26b-a4b,ollama/qwen2.5:7b --repeat 3 --variants micro,plain
```

A claim that the harness makes the model matter less needs more than one model and one run: `--models` runs a
model x variant matrix and the scorecard adds mean ± stdev over runs and **pass^k**, the projects that every run
solved completely.

Two more suites test with real people's situations, on the model already loaded:

```bash
eval/live/live.py run --name live1 --reps 2   # real interactive sessions (RPC); a simulated non-programmer answers every dialog
eval/live/live.py report --name live1
eval/bench/bench.py run --name real1 --reps 2 --variants plain,main,dev --tasks iceberg-4514,lang-1840
```

`eval/live` drives pi-micro in RPC mode with the same local model playing a person who has never programmed (a short
persona: what they want and the exact words they expect to see). It answers each question, example and confirmation,
reads the final message, and replies or says it is done. The result is graded by hidden tests in the sandbox, and
every text shown to the person is measured for jargon. `eval/bench` replays real, already-fixed bugs from Apache
projects (pyiceberg, Commons Lang) at their parent commit, with the fix's tests hidden (fail-to-pass and
pass-to-pass), dependencies installed inside the workspace, and is resumable after a crash.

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
| `PI_MICRO_OFF` | — | Layers to disable: anchor, watchdog, aging, compact, gates, knowledge, grammar, syntax, rollback, mutants, ask, scout, research, claims, index, plain, finish, trace (safety is not a layer) |
| `PI_MICRO_MUTANTS` | `5` | Mutants tried at REVIEW (`0` = none) |
| `PI_MICRO_RESULT_FILE` | — | Write the run's brief and last check here as JSON (used by `pi-micro-best`) |
| `PI_MICRO_BEST_TIMEOUT` | `40` | Minutes per `pi-micro-best` candidate |
| `PI_MICRO_CLONE_HOSTS` | — (none) | Hosts a headless run may clone from, e.g. `github.com,gitlab.com`; with a UI you approve each clone |
| `PI_MICRO_KNOWLEDGE_DIR` | `~/.local/state/pi-micro/knowledge` | Per-project knowledge files |
| `PI_MICRO_THINK_BUDGET` | `6000` | Thinking chars per message before the watchdog fires (models without a server-side thinking cap) |
| `PI_MICRO_AGING_KEEP` | `4` | Tool results kept whole |
| `PI_MICRO_COMPACT_AT` / `_AT_MILESTONE` | `0.7` / `0.4` | Context fill for a virtual cut |
| `PI_MICRO_COMPACT_NOTES` | `1` | Ask the model for working notes during compaction (`0` = harness-only summary) |
| `PI_MICRO_LOG_DIR` | `logs/` | JSONL event log |
| `PI_MICRO_SNAPSHOT_DIR` / `_SNAPSHOT_MAX_MB` | `~/.local/state/pi-micro/snapshots` / `300` | Workspace archives |
| `PI_MICRO_EMBED_URL`, `PI_MICRO_EMBED_MODEL` | — , `embed` | OpenAI-compatible embeddings endpoint for the code index (none = keyword search only) |
| `PI_MICRO_INDEX_DIR` | `~/.local/state/pi-micro/index` | Code indexes of projects without `/index`, and the signing key |
| `PI_MICRO_TOOLS_DIR` | `~/.local/state/pi-micro/tools` | Where `/index` also looks for SCIP indexers (`node_modules/.bin`) |
| `PI_MICRO_SEARCH_URL` | — | Web search endpoint for `research` |
| `PI_MICRO_WEB` / `PI_MICRO_WEB_DENY` | — | `1` lets headless runs research; hosts never fetched |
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
- `tests/engineer.test.ts` covers clone validation and approval, checkpoints, the YAGNI audit and knowledge across
  sessions; `tests/headless.test.ts` covers the headless runner's loop rules and command line.
- `tests/sota.test.ts` covers the model-proofing layers: the grammar requirement, the syntax undo, rollback with a
  fresh view, mutants, the ask form and its removal from the view, and the scout's fresh context;
  `tests/best.test.ts` covers best-of-N ranking with a candidate whose own tests are too weak to catch its bug.
- `tests/safety.test.ts` covers the classifier, the workspace guard, the sandbox with real containers (network, home,
  `/etc`, `/usr`, sudo, docker socket, groups, timeout kill, git hooks) and the approval flow end to end. Docker tests
  are skipped when Docker is absent.

## ⚠️ Known limits

- The destructive-command classifier is heuristic (a script file that deletes things, `sed -i` that drops lines).
  What it misses is still confined to the workspace and covered by the session-start snapshot.
- Code the model writes is untrusted when *you* run it outside the sandbox; use `pi-micro-sandbox`.
- Your own `!command` lines in the TUI run on the host, as in stock pi.
- pi does not await `turn_end`/`agent_end` handlers, so a follow-up queued there can miss a run that is already
  stopping. `pi-micro -p` therefore runs through pi-micro's own runner (`bin/headless.mjs`), which waits for every
  handler before it ends a run; with a UI a missed follow-up is sent once the session is idle. Bare
  `pi -p -e extensions/pi-micro.ts` would drop it.
- `LESSON:` lines are written by the model, so text in a cloned repository could steer what it remembers. Read them
  with `/knowledge`; delete the file to forget.
- `clone` needs Docker containers to resolve DNS (default bridge network, the host's DNS servers).
- The anchor, gates and follow-ups act between LLM calls; only the watchdog intervenes mid-reply.
- The check runs after every change, for at most 5x its slowest finished run (30-120 s): name a fast subset as the
  brief's check when the full suite takes minutes.
- Measured on one live model so far (Gemma 4 26B-A4B); the eval now supports a model matrix, but it has not been run.
- The grammar needs a server that honours `tool_choice: "required"` (llama.cpp with `--jinja` does). For Gemma 4,
  llama.cpp's grammar fixes the tool names and the argument syntax but not yet the argument schema.
- Mutants are line-based and language-agnostic: they find unpinned comparisons and booleans, not every gap.

---

<div align="center">
<sub>Built on <a href="https://github.com/badlogic/pi">pi</a> by Mario Zechner (MIT). pi-micro adds extensions, a 150-word system prompt, a launcher and a headless runner; pi's own source is unchanged.</sub>
</div>
