# pi-micro eval full-20261202-1253

pi-micro eval full-20261202-1253 (gemma-4-26b-a4b): weighted score micro 64%, plain 66%

Graded by hidden tests in the sandbox. Weights: easy 1, medium 2, hard 3.

| project | level | micro score | micro time | micro turns | micro tokens in/out | plain score | plain time | plain turns | plain tokens in/out |
|---|---|---|---|---|---|---|---|---|---|
| e1-wordfreq | easy | 11/11 | 101s | 25 | 221669/7534 | 11/11 | 52s | 9 | 35154/5317 |
| e2-roman-fix | easy | 35/35 | 77s | 18 | 167816/5415 | 34/35 | 48s | 10 | 53706/4738 |
| m1-todo-cli | medium | 12/14 | 136s | 36 | 304928/9600 | 14/14 | 86s | 9 | 57274/8374 |
| m2-shop-discounts | medium | 19/19 | 165s | 45 | 366634/11825 | 19/19 | 107s | 14 | 102734/10328 |
| h1-calc | hard | 1/46 | 300s | 47 | 385031/19391 | 0/1 | 136s | 8 | 35981/9357 |

Weighted score (easy 1, medium 2, hard 3): **micro 64%**, **plain 66%**

## Harness events

| run | events |
|---|---|
| micro e1-wordfreq | agenda 4, gate_block 1, gate_followup 1, goal 1, safety_snapshot 1, session_start 1, skills 1, steer 9 |
| plain e1-wordfreq | safety_snapshot 1 |
| micro e2-roman-fix | agenda 4, goal 1, safety_snapshot 1, session_start 1, skills 1, steer 6 |
| plain e2-roman-fix | safety_snapshot 1 |
| micro m1-todo-cli | agenda 8, goal 1, safety_snapshot 1, session_start 1, skills 1, steer 13, virtual_cut 1 |
| plain m1-todo-cli | safety_snapshot 1 |
| micro m2-shop-discounts | agenda 5, goal 1, safety_snapshot 1, session_start 1, skills 1, steer 15, virtual_cut 2 |
| plain m2-shop-discounts | safety_snapshot 1 |
| micro h1-calc | agenda 3, compact 1, gate_block 4, goal 1, safety_snapshot 1, session_start 1, skills 1, steer 23, virtual_cut 1, watchdog 1 |
| plain h1-calc | safety_snapshot 1 |

Safety: `safety_block` = destructive call stopped; `safety_decision` = proposal decided (always deny headless).
