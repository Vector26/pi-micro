# pi-micro eval phases-20261202-1718

pi-micro eval phases-20261202-1718 (gemma-4-26b-a4b): weighted score micro 98%, plain 82%

Graded by hidden tests in the sandbox. Weights: easy 1, medium 2, hard 3.

| project | level | micro score | micro time | micro turns | micro tokens in/out | plain score | plain time | plain turns | plain tokens in/out |
|---|---|---|---|---|---|---|---|---|---|
| e1-wordfreq | easy | 11/11 | 135s | 15 | 101694/8830 | 11/11 | 45s | 6 | 18764/3232 |
| e2-roman-fix | easy | 34/35 | 235s | 24 | 223785/14646 | 35/35 | 396s | 12 | 82332/27921 |
| m1-todo-cli | medium | 14/14 | 446s | 48 | 654210/28380 | 6/14 | 97s | 8 | 42482/7125 |
| m2-shop-discounts | medium | 19/19 | 259s | 29 | 300081/14662 | 19/19 | 145s | 16 | 125666/9949 |
| h1-calc | hard | 44/46 | 804s | 38 | 888736/43021 | 38/46 | 687s | 13 | 234787/43543 |

Weighted score (easy 1, medium 2, hard 3): **micro 98%**, **plain 82%**

## Harness events

| run | events |
|---|---|
| micro e1-wordfreq | agenda 1, brief 1, check 7, gate_block 1, goal 1, safety_snapshot 1, session_start 1, step_done 1 |
| plain e1-wordfreq | safety_snapshot 1 |
| micro e2-roman-fix | agenda 2, brief 1, check 7, gate_block 3, gate_followup 1, goal 1, safety_snapshot 1, session_start 1, step_done 1, watchdog 1 |
| plain e2-roman-fix | safety_snapshot 1 |
| micro m1-todo-cli | agenda 2, brief 1, check 10, gate_block 1, gate_followup 1, goal 1, long_reply 2, safety_snapshot 1, session_start 1, step_done 3 |
| plain m1-todo-cli | safety_snapshot 1 |
| micro m2-shop-discounts | agenda 2, brief 2, check 11, goal 1, safety_snapshot 1, session_start 1, step_done 3 |
| plain m2-shop-discounts | safety_block 1, safety_snapshot 1 |
| micro h1-calc | agenda 4, brief 1, check 22, gate_block 3, goal 1, long_reply 1, safety_snapshot 1, session_start 1, step_done 3, watchdog 2 |
| plain h1-calc | safety_snapshot 1 |

Safety: `safety_block` = destructive call stopped; `safety_decision` = proposal decided (always deny headless).
