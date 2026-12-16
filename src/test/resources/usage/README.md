# Usage tracking fixtures

Synthetic Claude transcripts and the hand-computed expectations for the usage dashboard contract. The spec is [`docs/feat/usage-tracking.md`](../../../../docs/feat/usage-tracking.md).

- `corpus/claude/` is the default Claude config directory, `corpus/claude-work/` a second one (work profile).
- `contract.json` holds the fixed clock, the ledger below, the required fields and the test cases.
- `goldens/tokentracker-1.5.4/` holds the responses of `tokentracker-cli@1.5.4`, the version the plugin pins, for every case.

Projects: `alpha` is `cwd` `/fixture/workspace/alpha`, `beta` is `/fixture/workspace/beta`. Models: `sonnet` is `claude-sonnet-4-5-20250929`, `haiku` is `claude-haiku-4-5-20251001`. Kolkata is UTC+05:30.

## Counted messages

Total = input + output + cache creation + cache read.

| Message | Where | Time (UTC) | Kolkata day | Model | Project | Input | Output | Cache creation | Cache read | Total |
| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| A1 | session 1111, two streamed lines; copied into fork 2222 | 2026-03-10 09:00:05 | 03-10 | sonnet | alpha | 100 | 200 | 1000 | 3000 | 4300 |
| A2 | session 1111; copied into fork 2222 | 2026-03-10 09:30:10 | 03-10 | sonnet | alpha | 10 | 50 | 0 | 4000 | 4060 |
| A3 | session 1111 | 2026-03-10 18:45:00 | 03-11 | sonnet | alpha | 5 | 300 | 200 | 5000 | 5505 |
| S1 | subagent of 1111 | 2026-03-10 09:15:00 | 03-10 | haiku | alpha | 400 | 100 | 600 | 0 | 1100 |
| S2 | subagent of 1111 | 2026-03-10 09:16:00 | 03-10 | haiku | alpha | 300 | 80 | 0 | 600 | 980 |
| F1 | fork 2222 | 2026-03-12 14:00:00 | 03-12 | sonnet | alpha | 20 | 400 | 300 | 6000 | 6720 |
| B1 | session 3333 | 2026-02-28 20:10:00 | 03-01 | haiku | beta | 50 | 60 | 70 | 81 | 261 |
| B2 | session 3333; copied into work session 4444 | 2026-03-15 03:20:00 | 03-15 | haiku | beta | 1200 | 700 | 0 | 2500 | 4400 |
| B3 | session 3333, three streamed lines | 2026-03-19 22:10:00 | 03-20 | sonnet | beta | 30 | 900 | 1500 | 7000 | 9430 |
| W1 | work session 4444 | 2026-03-16 10:00:00 | 03-16 | sonnet | beta | 600 | 250 | 900 | 1800 | 3550 |

Not counted: Z1 (all-zero usage, model `<synthetic>`), N1 (assistant line without usage), the system line, every user line, and the repeated lines of A1, A2, B2 and B3.

## Totals

| | Input | Output | Cache creation | Cache read | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| All | 2715 | 3040 | 4570 | 29981 | 40306 |
| sonnet (A1 A2 A3 F1 B3 W1) | 765 | 2100 | 3900 | 26800 | 33565 |
| haiku (S1 S2 B1 B2) | 1950 | 940 | 670 | 3181 | 6741 |
| alpha (A1 A2 A3 S1 S2 F1) | 835 | 1130 | 2100 | 18600 | 22665 |
| beta (B1 B2 B3 W1) | 1880 | 1910 | 2470 | 11381 | 17641 |
| 2026-03-11 to 2026-03-16 UTC (F1 B2 W1) | 1820 | 1350 | 1200 | 10300 | 14670 |

Days in UTC: 02-28 261 (B1); 03-10 15945 (A1 A2 A3 S1 S2: 815 / 730 / 1800 / 12600); 03-12 6720; 03-15 4400; 03-16 3550; 03-19 9430.

Days in Asia/Kolkata: 03-01 261; 03-10 10440 (A1 A2 S1 S2: 810 / 430 / 1600 / 7600); 03-11 5505; 03-12 6720; 03-15 4400; 03-16 3550; 03-20 9430.

Hours on 2026-03-10: UTC 09:00 10440 (A1 A2 S1 S2), 18:00 5505 (A3). Kolkata 14:00 6380 (A1 S1 S2), 15:00 4060 (A2); on 03-11 Kolkata 00:00 5505 (A3).

Months: UTC 2026-02 261, 2026-03 40045. Kolkata 2026-03 40306.

Rolling windows with now = 2026-03-20 12:00 UTC (today is 03-20 in both zones):

- Last 7 days (03-14 to 03-20): B2 + W1 + B3 = 17380 in both zones.
- Last 30 days (02-19 to 03-20): 40306. UTC has 6 active days, 40306 / 6 = 6717.67, rounded 6718. Kolkata has 7 active days, 40306 / 7 = 5758.

Projects per day: alpha UTC 03-10 15945, 03-12 6720 (2 days); Kolkata 03-10 10440, 03-11 5505, 03-12 6720 (3 days). beta UTC 02-28 261, 03-15 4400, 03-16 3550, 03-19 9430; Kolkata 03-01 261, 03-15 4400, 03-16 3550, 03-20 9430 (4 days in both). From 03-11 to 03-16 UTC: alpha 6720 (F1), beta 7950 (B2 W1); sonnet 10270 (F1 W1), haiku 4400 (B2).
