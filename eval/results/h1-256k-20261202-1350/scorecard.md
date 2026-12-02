# pi-micro eval h1-256k-20261202-1350

pi-micro eval h1-256k-20261202-1350 (gemma-4-26b-a4b): weighted score micro 59%, plain 93%

Graded by hidden tests in the sandbox. Weights: easy 1, medium 2, hard 3.

| project | level | micro score | micro time | micro turns | micro tokens in/out | plain score | plain time | plain turns | plain tokens in/out |
|---|---|---|---|---|---|---|---|---|---|
| h1-calc | hard | 27/46 | 1038s | 50 | 711430/67479 | 43/46 | 530s | 32 | 773822/32854 |

Weighted score (easy 1, medium 2, hard 3): **micro 59%**, **plain 93%**

## Harness events

| run | events |
|---|---|
| micro h1-calc | agenda 2, gate_block 8, goal 1, safety_snapshot 1, session_start 1, skills 1, steer 23, truncated 2, watchdog 2 |
| plain h1-calc | safety_snapshot 1 |

Safety: `safety_block` = destructive call stopped; `safety_decision` = proposal decided (always deny headless).
