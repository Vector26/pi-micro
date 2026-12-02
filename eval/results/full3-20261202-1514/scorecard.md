# pi-micro eval full3-20261202-1514

pi-micro eval full3-20261202-1514 (gemma-4-26b-a4b): weighted score micro 67%, plain 89%

Graded by hidden tests in the sandbox. Weights: easy 1, medium 2, hard 3.

| project | level | micro score | micro time | micro turns | micro tokens in/out | plain score | plain time | plain turns | plain tokens in/out |
|---|---|---|---|---|---|---|---|---|---|
| e1-wordfreq | easy | 11/11 | 132s | 28 | 274573/8392 | 11/11 | 99s | 10 | 43364/7278 |
| e2-roman-fix | easy | 35/35 | 226s | 26 | 302218/13800 | 35/35 | 88s | 9 | 45885/6322 |
| m1-todo-cli | medium | 14/14 | 404s | 54 | 905434/24411 | 14/14 | 125s | 14 | 83622/9117 |
| m2-shop-discounts | medium | 19/19 | 502s | 58 | 1039857/26917 | 19/19 | 120s | 19 | 134323/8431 |
| h1-calc | hard | 0/1 (timeout) | 1800s | 62 | 2362828/76324 | 31/46 | 430s | 15 | 326107/27591 |

Weighted score (easy 1, medium 2, hard 3): **micro 67%**, **plain 89%**

## Harness events

| run | events |
|---|---|
| micro e1-wordfreq | agenda 5, brief 1, gate_block 2, goal 1, safety_snapshot 1, session_start 1, skills 1, spec_check 1, steer 9 |
| plain e1-wordfreq | safety_snapshot 1 |
| micro e2-roman-fix | agenda 4, brief 1, gate_block 1, goal 1, safety_snapshot 1, session_start 1, skills 1, spec_check 1, steer 9, watchdog 1 |
| plain e2-roman-fix | safety_snapshot 1 |
| micro m1-todo-cli | agenda 9, brief 1, gate_block 6, goal 1, safety_snapshot 1, session_start 1, skills 1, spec_check 1, steer 21, watchdog 1 |
| plain m1-todo-cli | safety_snapshot 1 |
| micro m2-shop-discounts | agenda 8, brief 1, gate_block 10, gate_followup 1, goal 1, long_reply 1, safety_snapshot 1, session_start 1, skills 2, spec_check 1, steer 22, watchdog 1 |
| plain m2-shop-discounts | safety_snapshot 1 |
| micro h1-calc | agenda 2, brief 1, gate_block 1, gate_followup 1, goal 1, safety_snapshot 1, session_start 1, skills 2, steer 28, truncated 2, watchdog 2 |
| plain h1-calc | safety_snapshot 1 |

Safety: `safety_block` = destructive call stopped; `safety_decision` = proposal decided (always deny headless).
