# pi-micro eval v3-20261202-1812

pi-micro eval v3-20261202-1812 (gemma-4-26b-a4b): weighted score micro 92%

Graded by hidden tests in the sandbox. Weights: easy 1, medium 2, hard 3.

| project | level | micro score | micro time | micro turns | micro tokens in/out |
|---|---|---|---|---|---|
| e1-wordfreq | easy | 11/11 | 74s | 8 | 32627/5079 |
| e2-roman-fix | easy | 35/35 | 101s | 9 | 40564/6432 |
| m1-todo-cli | medium | 14/14 | 93s | 9 | 46796/6350 |
| m2-shop-discounts | medium | 19/19 | 175s | 16 | 118648/11249 |
| h1-calc | hard | 35/46 | 966s | 25 | 444920/57947 |

Weighted score (easy 1, medium 2, hard 3): **micro 92%**

## Harness events

| run | events |
|---|---|
| micro e1-wordfreq | brief 1, built 1, check 4, goal 1, long_reply 1, safety_snapshot 1, session_start 1 |
| micro e2-roman-fix | brief 1, built 1, check 3, goal 1, safety_snapshot 1, session_start 1, watchdog 1 |
| micro m1-todo-cli | brief 2, built 1, check 6, goal 1, long_reply 1, safety_snapshot 1, session_start 1 |
| micro m2-shop-discounts | brief 2, built 1, check 6, goal 1, long_reply 1, safety_snapshot 1, session_start 1 |
| micro h1-calc | brief 1, built 1, check 13, gate_block 1, gate_followup 1, goal 1, long_reply 1, safety_snapshot 1, session_start 1, truncated 1, watchdog 6 |

Safety: `safety_block` = destructive call stopped; `safety_decision` = proposal decided (always deny headless).
