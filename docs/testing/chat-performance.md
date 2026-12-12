# Chat history and streaming performance

## Run the benchmark

From a checkout with the WebView dependencies and Playwright Chromium installed,
run the following commands. The script builds the main WebView in `webview/dist`
and skips packaging the IDE resources.

```sh
cd webview
npm run bench:chat
```

To compare two production builds of the same app version, use the same script
for both directories. It prints a browser and workload header followed by one
JSON line per case. Close other heavy workloads before comparing timings.

```sh
node scripts/benchmark-chat.mjs /path/to/before/dist
node scripts/benchmark-chat.mjs /path/to/after/dist
```

Each case opens a fresh 500 × 850 Chromium page with a simulated Java bridge.
It loads 100 or 1,000 synthetic question/answer pairs plus a pending question,
then sends 24 sequential updates. Claude receives text deltas. Codex receives a
growing native item through `updateMessageTail`. Each update waits for its text
in the DOM. After the stream closes, the script checks all 24 parts in order.

The script discards one warm-up round and reports five measured rounds in milliseconds.

| Field | What it measures |
| --- | --- |
| `restoreMedianMs` | Median time from dispatching the serialized history to finding the pending question in the DOM. Includes parsing and excludes fixture creation. |
| `taskMsPerUpdate` | Median across rounds of Chromium's renderer task time divided by 24. Counts payload construction, observer callbacks and work through the last two animation frames. Idle waits are excluded. |
| `updateMedianMs`, `updateP95Ms` | Median and 95th percentile of 120 callback-to-DOM samples. These include scheduling delays such as Claude's 33 ms throttle. |

## Repeated work covered by tests

These counts compare the same inputs before and after the changes. The tests
check the amount of work independently of machine speed.

| Workload | Before | After |
| --- | ---: | ---: |
| [Unchanged historical replies recreated](../../webview/src/hooks/windowCallbacks/registerCallbacks/codexSnapshots.test.ts) over 30 Codex revisions with 1,000 earlier turns | 30,000 | 0 |
| [Unchanged key records recreated](../../webview/src/utils/messageUtils.test.ts) over 30 tail edits with 2,000 earlier rows | 60,000 | 0 |
| [Source row reads during Java enqueue](../../src/test/java/com/github/claudecodegui/session/StreamMessageCoalescerStreamEndHookTest.java) for 1,000 rows, initial capture plus 30 changes, per scenario (idle Claude or streaming Codex) | 93,000 | 31,000 |

The fast path depends on immutable WebView rows. It checks the prefix by
reference and still walks the list. A prepend, reorder, session change or
unmatched tail falls back to full key reconciliation. Tests also cover
[compact metadata and locale changes](../../webview/src/hooks/useMessageProcessing.test.ts)
and [background agents](../../webview/src/hooks/useChatComputations.test.ts).

The [stream scheduler tests](../../webview/src/hooks/windowCallbacks/registerCallbacks/streamingCallbacks.test.ts)
use a simulated clock for text and thinking deltas. The first delta still waits
16 ms for batching. A burst arriving just after that render schedules the next
update at 33 ms instead of polling at 16, 32 and 48 ms. A busy browser can
deliver timers later.

## Local production build comparison

Baseline `4a5611ba6`, macOS arm64, Node 24.22.0, headless Chromium 148.0.7778.96.
Each cell shows the median of three runs per build, in milliseconds, before → after.
The run order was A B B A A B, with A as the baseline.

| Provider | Turns | History to DOM | Renderer tasks per update | Update to DOM | Update to DOM p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Claude | 100 | 6.8 → 6.5 | 3.55 → 5.68 | 35.2 → 33.7 | 35.9 → 35.2 |
| Claude | 1,000 | 20.3 → 14.2 | 5.92 → 5 | 36.9 → 33.6 | 41.3 → 34.8 |
| Codex | 100 | 7 → 6.5 | 1.82 → 1.48 | 1.8 → 1.3 | 2.5 → 2.2 |
| Codex | 1,000 | 19.8 → 14.1 | 5.08 → 2.42 | 4.7 → 2.2 | 6.3 → 3.1 |

At 1,000 turns, median restore time fell about 30% for both providers. Codex
update latency fell 53% and Claude update latency fell 9%. In the 100-turn
Claude case, renderer task time **increased** by 2.13 ms per update even as
text reached the DOM sooner. Individual runs varied from 3.50 to 5.90 ms
before and 3.72 to 5.80 ms after. Recheck short sessions in JCEF before
drawing conclusions about CPU use.

The fixtures contain short text. Disk reads, IDE serialization, JCEF transport,
provider latency and actual screen paint are outside the measurements. Tool-heavy
histories and rapid bursts can behave differently. Use these measurements as a
local comparison and keep timing thresholds out of CI.
