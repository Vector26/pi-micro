# pi-micro

pi (`@mariozechner/pi-coding-agent` 0.67.1) tuned for **local models under 20B parameters**. Small models lose the
goal, loop in their thinking, skip process steps, drown in long contexts and destroy work carelessly. pi-micro handles
these failures in harness code, so nothing depends on the model remembering a rule: the harness walks the model through
a fixed engineering process and tells it one thing to do at a time.

Packaging: stock pi (unchanged) plus extensions, a short appended system prompt and a launcher. pi-micro gets its
**own agent dir** (`agent/`: settings, models, sessions), so it never touches `~/.pi`.

```bash
cd ~/some-project && pi-micro               # interactive (TUI); the current folder is the only writable place
pi-micro -p "fix the failing test in tests/test_parser.py"
pi-micro-sandbox python3 -m pytest -q       # run the model's code yourself, inside the same sandbox
```

## Setup

Needs pi 0.67.1, Docker (for the sandbox; the image is built locally, nothing is downloaded) and a model server.
`agent/models.json` lists a local OpenAI-compatible llama-server at `127.0.0.1:8081` (Gemma 4 26B-A4B) and ollama's
`qwen2.5:7b`; point it at your own server.

```bash
npm install -g @mariozechner/pi-coding-agent@0.67.1
git clone https://github.com/Vector26/pi-micro && cd pi-micro
ln -s "$PWD/bin/pi-micro" "$PWD/bin/pi-micro-sandbox" ~/.local/bin/   # or put bin/ on PATH
npm test                                                             # Node >= 22.18
```

## Safety (always on)

`extensions/safety.ts` is separate from the pi-micro layers and `PI_MICRO_OFF` cannot switch it off.

| Guard | What it does |
|---|---|
| **sandbox** | `read`, `write`, `edit` and `bash` run in a throwaway Docker container built from read-only host mounts (`/usr`, a few `/etc` files, your Python packages) plus the workspace: no network, the workspace is the only writable path, `/home` and the Docker socket are absent, no capabilities, no-new-privileges (sudo fails), no supplementary groups, 2 GB / 4 CPU / 256 process limits, `HOME=/tmp` (private, thrown away), bash timeout 300 s. `.git/config` and `.git/hooks` are mounted read-only so the model cannot plant code that runs when *you* use git; new ones are reported. No Docker = the tools fail; nothing falls back to the host. The image is a 31-byte skeleton built locally, nothing is downloaded. |
| **workspace** | Refuses to give the model `/`, your home folder, system folders, a folder holding `.ssh`/`.gnupg`/`.aws`, or any folder containing pi-micro itself (it could rewrite its own safety layer). |
| **approval** | Destructive actions on your *existing* work are blocked: `rm`/`find -delete`/`git rm`/`git clean`, overwriting a file with `>`, `mv`/`cp` onto an existing file, `truncate`, `git reset --hard`, `git checkout --`/`restore`, stash drop, history rewrites, `dd`, recursive `chmod`, SQL `DROP/DELETE`, inline `os.remove`/`rmtree`, a `write` that drops most of a file, an `edit` that removes 30+ lines. The block tells the model to find a safe way first (edit, `mv x x.bak`), or call `propose_action` with the proposal id, a full-sentence reason and an undo plan. You then see a card: the exact action, what it does **in harness-written words**, the impact **measured by a dry run** in the sandbox (files, sizes, git-tracked vs uncommitted, a sample), the model's reason and undo plan, the safety net and your goal. You choose Deny / Approve / Ask the model to explain more; approving needs typing a phrase that contains the measured count (`delete 3`). Default deny, 10-minute timeout = deny, headless (`-p`) = always deny, a denied action is refused if retried, approval runs exactly the stored call once. |
| **free zone** | Files the model created this session, caches (`__pycache__`, `.pytest_cache`, `*.pyc`), paths that do not exist, and anything outside the workspace (not writable in the sandbox anyway) need no approval. |
| **snapshot** | Before the first change of a session and before every approved action, the workspace is archived to `~/.local/state/pi-micro/snapshots/` (newest 40 kept; skipped above 300 MB, and the card says so). Anything the classifier misses is still confined to the workspace and recoverable. |

Every block and decision is logged (`safety_block`, `safety_proposal`, `safety_decision`, `safety_snapshot`, `safety_git_trap`).

## Layers

| Layer | What it does | Where |
|---|---|---|
| **anchor** | Every LLM call ends with one line: `[pi-micro] GOAL: «…» · STEP 2/4 «…» · BUILD: make the check pass with the least code. CHECK FAILING — <last line>`. It names the phase and the one thing to do now. Ephemeral: never stored, never piles up. | `context` hook |
| **flow** | The process as fixed phases, moved by measured facts; see [Engineering process](#engineering-process-the-harness-drives-it). | `lib/flow.ts` |
| **watchdog** | Thinking over budget (6000 chars) or repeating itself. With a UI (TUI, RPC): aborts and resumes with a "decide now" steer. Headless (`-p`): queues the steer mid-stream so the same run continues. Either way thinking drops one level for the rest of the request. A reply cut off at the output limit (its tool call arrives broken, typically a `write` without `path`) gets a note to write big files in pieces. | `message_update`, `context` |
| **agenda** | Goal = first request, verbatim; later messages are kept as instructions. The `agenda` tool keeps milestones → tasks with exactly one NOW item; `done` auto-advances. `/goal`, `/agenda` commands. Persisted in the session, restored on resume. | `lib/agenda.ts` |
| **aging** | Tool outputs older than the newest 4 are clipped in what the model sees. The boundary moves in steps of 4, so the prompt prefix (and the KV cache) changes once per 4 calls, not every call. | `lib/compact.ts` |
| **compact** | (1) *Virtual cut* mid-run: when a milestone closes and the prompt is ≥40% of its budget, or at ≥70%, older messages are replaced in the model's view by an agenda checkpoint. pi itself can only compact at the end of a run or by aborting it. (2) pi's normal compaction (threshold, overflow, `/compact`) writes the same checkpoint: goal and instructions verbatim, finished milestones collapsed to one line, active milestone expanded, failed approaches, files, optional model-written working notes. | `lib/compact.ts` |
| **gates** | Per-call safeguards: phase gates, an unseen edit gets the file's text back, a write that would delete most of a big file is stopped once, the 3rd identical call is blocked. | `lib/gates.ts` |

The prompt budget is the window minus the reply reserve (`maxTokens`), and fill is measured from the server's own
token counts (last reply's usage plus an estimate of what followed): chars/4 undercounts code, and an undercount is
how a long headless run overflows the window (pi itself only compacts at the end of a run or after an overflow).

All layers fail open. Switch any off for A/B runs: `PI_MICRO_OFF=anchor,gates`. Every harness action is logged
as JSONL to `logs/<session-id>.jsonl`.

## Engineering process (the harness drives it)

A small model given a list of rules follows some and forgets others, and every rule costs context. pi-micro asks it
to remember none: the harness knows which phase the work is in, shows the model only that phase's instruction and
tools, refuses what the phase does not allow, and moves to the next phase itself from facts it measures.

| Phase | When | The model sees | Refused |
|---|---|---|---|
| **UNDERSTAND** | a goal, no brief | read-only tools + `brief`. UI: ask at most 3 numbered questions (under 100 words) and stop, or call brief. Headless: call brief, open points as assumptions | any file change; more than 3 questions (UI) |
| **PLAN** | brief, no plan | read-only tools + `agenda`: 2-6 steps, step 1 the smallest version that runs end to end, easiest first | any file change; more than 6 steps |
| **TEST** | open step, no failing test | all tools: write a test that fails until this step works | changing a code file that is not a test; closing the step before a test changed |
| **BUILD** | open step, the check fails (and a test exists) | all tools: make the check pass with the least code, the check's last line in view | closing the step while the check fails |
| **REVIEW** | all steps closed | the goal verbatim and every criterion: one line each, where it is done and which test proves it | — |

- **The brief** (summary ≤100 words, 2-12 testable criteria, the check command, assumptions) is confirmed or
  corrected by the user in a dialog; a headless run records it. The harness runs the check right away, so a bug fix
  starts from its measured failure.
- **The check is run by the harness**, in the sandbox, after every change. Its result is appended to that change's
  tool result (`[pi-micro] CHECK FAILING (exit 1): <last 15 lines>`), so the model sees the effect of each edit at
  once. When the check turns green in BUILD, the harness closes the step and names the next one. Nothing is inferred
  from what the model says or which commands it runs.
- **Test before code**: "no failing test" means the check passes, or it fails while the project has no test file at
  all (a new project). A test file is one by convention (`tests/`, `test_*.py`, `*_test.go`, `*.test.ts`) or the file
  the brief's check names. After 3 refusals in one step a code change goes through (logged), so a weak tool-caller is
  never stuck.
- **Stuck in BUILD**: after 3 changes in a row that leave the check failing, the line adds: stop editing, read the
  failure, name its cause in one line, then change one thing. Exit code 126/127 (the check command itself is missing)
  says to fix the brief's check.
- **Stopping early**: a headless run that stops in PLAN, TEST or BUILD is sent back with its phase line (twice per
  request at most; a question gets "nobody can answer, decide"). With a UI, a stop with a question is legitimate; a
  status report without one is sent back once. A tool call written as text (`brief(summary=…)` in a code block, which
  never runs) is named and sent back. A request that never tried to change a file is a question: its answer stands.
- **Short replies**: prose is capped at 100 words (code blocks do not count). With a UI an over-long reply is stopped
  and must be said again in 100 words; headless runs log it.
- **Thinking cap**: local reasoning models get `thinking_budget_tokens: 4096` per request.

**Prompt size.** The first request of a build task, measured: injected messages 737 → 114 tokens, appended system
prompt 562 → 140 words, tool schemas 1,356 → 1,194 tokens (and in UNDERSTAND/PLAN the model is shown only the
read-only tools plus `brief` or `agenda`). The condensed Superpowers skills (writing-plans, TDD, systematic-debugging…)
and the stochastic goal-recall steers were removed: their text told the model what the phases now enforce, sometimes
in conflict with them (plan before edit vs brief before plan), and the recalls asked for extra `ON TRACK:` lines.

## Tuned for under 20B

Default model: **Gemma 4 26B-A4B** (mixture of experts, 4B active per token) on a local llama-server at `:8081`
with 256k context (one unified KV pool for its 2 slots). To fit a 16 GB GPU, `--fit` moved some weights to CPU:
decode ~82 tok/s instead of ~110. pi-micro allows replies of up to 16k tokens.
Also listed: `qwen2.5:7b` via ollama (`PI_MICRO_PROVIDER=ollama PI_MICRO_MODEL=qwen2.5:7b`, 16k window; it does not
fit in VRAM next to the Gemma server). Every threshold is a fraction of the window.
Compaction reserves 2k for the reply and keeps 5k of recent turns. Thinking budgets are short and few full tool
outputs are kept. pi accepts any model id, so the launcher warns when `PI_MICRO_MODEL` looks ≥20B
(for MoE names like `26b-a4b` it counts the active parameters).

## Settings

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

## Quality assessment (`eval/`)

Five projects graded by hidden tests, from a spec prompt and a seed folder:

| id | level | task | hidden tests |
|---|---|---|---|
| e1-wordfreq | easy | new CLI + function from a spec | 11 |
| e2-roman-fix | easy | fix a buggy module against failing tests, tests untouched | 35 |
| m1-todo-cli | medium | multi-command CLI, JSON persistence, exit codes | 14 |
| m2-shop-discounts | medium | extend an existing package (Decimal money rules) without breaking its tests | 19 |
| h1-calc | hard | expression-language interpreter: tokenizer, precedence, functions, recursion limit, CLI | 46 |

```bash
eval/run.py --self-check          # references score 100%, seeds score low (no model needed)
eval/run.py --notify              # live: micro vs plain, every project, sequential, summary POSTed to 127.0.0.1:8001/notify
eval/run.py --variants micro --projects e1-wordfreq,e2-roman-fix
eval/run.py --projects h1-calc --repeat 3   # scores vary run to run: compare means, not single runs
```

*micro* is the full pi-micro; *plain* is stock pi with the same model and the same safety extension but no phases,
gates or system prompt. The seed is committed to git first (the "user's existing work"). Grading copies the result
plus the hidden tests to a fresh folder and runs pytest **inside the sandbox**. The scorecard
(`eval/results/<stamp>/scorecard.md`) shows score, time, turns, tokens and every harness event per run, with a weighted
total (easy 1, medium 2, hard 3). Defaults: `--provider llama-gpu --model gemma-4-26b-a4b`; with `--provider ollama`
the runner unloads the model at the end (`ollama stop`), since ollama here keeps models loaded forever.

### Results so far (Gemma 4 26B-A4B on :8081, every build also hand-tested)

| run | context | e1 | e2 | m1 | m2 | h1 | weighted micro / plain |
|---|---|---|---|---|---|---|---|
| `full-20261202-1253` | 16k | 11/11 · 11/11 | 35/35 · 34/35 | 12/14 · 14/14 | 19/19 · 19/19 | 1/46 · 0/1 | 64% / 66% |
| `h1-256k-20261202-1350` | 256k | | | | | 27/46 · 43/46 | |
| `full3-20261202-1514` | 256k | 11/11 · 11/11 | 35/35 · 35/35 | 14/14 · 14/14 | 19/19 · 19/19 | 0/1 (timeout) · 31/46 | 67% / 89% |
| `phases-20261202-1718` (per-step phases, short prompt) | 256k | 11/11 · 11/11 | 34/35 · 35/35 | 14/14 · 6/14 | 19/19 · 19/19 | **44/46** · 38/46 | **98% / 82%** |

Cells are micro · plain. What the runs showed:
- Easy and medium: both variants pass every hidden test since the brief (m1's "ids are never reused" was missed in the
  first run and listed as a criterion in the second). pi-micro takes 2-4x the time and 3-10x the prompt tokens.
- Hard: one run per variant is not decisive (plain scored 43 then 31). pi-micro's losses were harness bugs, each
  fixed after the run that exposed it: test scripts not recognized as checks (gate churn); runaway thinking ending a
  headless run (now capped at the server); "nothing done since the last close" blocking work done in an earlier step;
  stale edits followed by whole-file rewrites; a partial write that deleted the model's own lexer and evaluator.
- `phases` is the first version that beats plain pi: the process is driven by the harness (one phase line per call,
  tools per phase, the check run by the harness), the prompt is a quarter of its old size, and the skills and recall
  steers are gone. It still uses 2-3x plain's turns. On h1 its interpreter handles `2 ** -1`, functions, scoping and the
  recursion limit (plain's rejects `2 ** -1`, chains comparisons and misreports syntax errors). Its CLI prints nothing
  for a missing file. Plain's 6/14 on m1 shows the run-to-run noise.
- Hand-testing finds what the hidden tests miss: both variants crash on a directory argument (e1), accept
  `to_roman(3.5)` (e2), accept empty task text (m1) and raise AttributeError for `apply_code(None)` (m2).

## Tests

```bash
npm test          # = scripts/test.sh; needs Node >= 22.18 (native TS), finds it under ~/.nvm
```

`tests/lib.test.ts` covers every pure module. `tests/harness.test.ts` runs real pi `AgentSession`s with pi's faux model
playing a small model and asserts on the exact context it receives. `tests/safety.test.ts` covers the classifier
(destructive vs everyday commands, dry runs that never re-execute model code), the workspace guard, the sandbox with
real containers (network, home, `/etc`, `/usr`, sudo, docker socket, groups, timeout kill, git hooks) and the approval
flow end to end (approve with the phrase and a snapshot, wrong phrase, ask-to-explain, headless deny, free zone).
Docker tests are skipped when Docker is absent.

## Known limits

- The destructive-command classifier is heuristic (a script file that deletes things, `sed -i` that drops lines).
  What it misses is still confined to the workspace and covered by the session-start snapshot.
- Code the model writes is untrusted when *you* run it outside the sandbox; use `pi-micro-sandbox`.
- Your own `!command` lines in the TUI run on the host, as in stock pi.
- pi does not await `turn_end`/`agent_end` handlers, so a follow-up queued there can miss a run that is already
  stopping. pi-micro covers this with the CHECK line in the pin (the harness reruns the check after every change) and, with a UI, a fresh turn at `agent_end`. In `-p` mode a
  missed gate is only logged (`gate_missed`).
- The anchor, gates and follow-ups act between LLM calls; the watchdog is the only layer that intervenes mid-reply.
- The check runs after every change, inside the 120 s sandbox limit: fine for small test suites, too slow for a
  suite that takes minutes (name a fast subset as the brief's check).
- Measured on one live model only (Gemma 4 26B-A4B, see the results under `eval/`).
