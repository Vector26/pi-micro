# pi-micro eval redis-20261202-1938

pi-micro eval redis-20261202-1938 (gemma-4-26b-a4b): weighted score micro 3%, plain 0%

Graded by hidden tests in the sandbox. Weights: easy 1, medium 2, hard 3, expert 4.

| project | level | micro score | micro time | micro turns | micro tokens in/out | plain score | plain time | plain turns | plain tokens in/out |
|---|---|---|---|---|---|---|---|---|---|
| x1-redis | expert | 2/59 | 2088s | 34 | 1057981/108199 | 0/59 | 798s | 14 | 318659/48011 |

Weighted score (easy 1, medium 2, hard 3, expert 4): **micro 3%**, **plain 0%**

## Harness events

| run | events |
|---|---|
| micro x1-redis | agenda 1, brief 1, check 16, gate_block 1, gate_followup 2, goal 1, long_reply 5, safety_snapshot 1, session_start 1, step_done 1, truncated 4, watchdog 10 |
| plain x1-redis | safety_snapshot 1 |

Safety: `safety_block` = destructive call stopped; `safety_decision` = proposal decided (always deny headless).
