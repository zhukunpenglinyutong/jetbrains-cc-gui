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

## Long history under continuous updates

Run the longer workloads separately from builds, profilers and other browser
tests. The commands below use the production WebView and the same simulated
bridge as the sequential benchmark.

```sh
cd webview
npm run bench:chat -- --stress
node scripts/benchmark-chat.mjs dist --soak
```

The [stress runner](../../webview/scripts/chat-stress.mjs) uses 1,000 and
10,000 complete question/answer pairs plus a pending question. It checks the
accepted row count (2,001 or 20,001). It then clicks the real history reveal
button four times to expand the initial five visible turns to 25. The history
size changes while the rendered window stays the same size.

- `--stress` warms up once and measures three cycles per provider and size.
  Each cycle schedules 240 parts at 20 ms intervals. The last part is due
  4,780 ms after the first. Every cycle ends with a session clear.
- `--soak` uses a 240-part warm-up followed by a single 1,500-part reply
  for each provider at 10,000 turns. The last part is due at 29,980 ms.
- Both modes check every observed prefix for missing, duplicated or reordered
  markers, check the final answer after stream end and verify the view returns
  to the bottom. After the final send, the runner checks for missing parts
  with a ten-second timeout.

| Output | Interpretation |
| --- | --- |
| `restoreMedianMs` | Same history dispatch to DOM measurement as the sequential workload, before revealing more turns. |
| `updateP95Ms`, `scheduledP95Ms` | Part to DOM latency measured from actual callback time and intended dispatch time, respectively. The latter includes stalls that prevent a timer from firing on time. Several parts can reach the DOM in one render. |
| `sendDurationMedianMs`, `catchUpMedianMs` | Time to dispatch the last part, then time until that part appears in the DOM. The timer and renderer share a main thread. |
| `taskMsPerUpdate` | Renderer task time per part during the combined stream and scroll workload. It includes the benchmark's observer and scrolling work. |
| `idleScroll`, `liveScroll` | Intervals between animation callbacks during 90 scroll steps up and down, first idle and then at the start of the stream. Each sample covers one interval. These measure main-thread responsiveness. Display refresh rate affects the results. |
| `heapMiB` | JavaScript heap in MiB after forced collection before loading, after restore, after stream end and after clearing. The script waits for two separate clears so React can release the previous render. These are retained heap samples. Peak allocations, the browser process and the IDE heap are outside their scope. |

The fixture is generated locally for each restore and goes out of scope
before sampling the loaded heap. Garbage collection runs outside timing
windows. The [delivery tests](../../webview/scripts/chat-stress.test.mjs)
cover batched updates, invalid timing samples and malformed output.

### Long-history measurements

Local production builds of 0.6.9, macOS arm64, Node 24.22.0, headless
Chromium 148.0.7778.96. Both builds included the preceding queue and history
changes. The only application change between these builds was the session
callback fix below. Each cell lists three successive post-clear heap samples
in MiB, after one warm-up on the same page.

| Provider | Turns | Before | After |
| --- | ---: | --- | --- |
| Claude | 1,000 | 16.37, 17.02, 19.26 | 14.49, 14.76, 16.45 |
| Claude | 10,000 | 30.94, 36.68, 43.58 | 14.99, 15.00, 16.70 |
| Codex | 1,000 | 17.59, 18.58, 19.24 | 15.89, 16.42, 16.50 |
| Codex | 10,000 | 32.89, 39.43, 45.21 | 16.11, 16.63, 16.80 |

In a separate Claude control, loading and clearing 10,000 turns four times
left 14.19 MiB after a short idle period. Adding just 30 streaming updates
per cycle left 41.52 MiB. A heap snapshot showed old message arrays reachable
through shared closure contexts of session and message command callbacks.
The new-session confirmation only needs to know whether there are any rows.
It now captures that boolean. Five actions that never read the loading flag
also keep their identity when it changes. With these changes the 30-update
control ended at 14.67 MiB and the sampled old prompt was absent from the
heap snapshot. The equivalent Codex control went from 43.16 to 14.75 MiB,
also with no remaining copy of the sampled prompt.
The [session tests](../../webview/src/hooks/useSessionManagement.test.ts)
check both callback stability and the interrupt confirmation during loading.

The following timings are from the fixed build in milliseconds. Medians
cover three measured cycles. Update p95 pools 720 parts and scroll p95
pools 270 intervals per condition. No sampled scroll interval exceeded 50 ms.

| Provider | Turns | Restore | Task time per part | Callback to DOM p95 | Scheduled to DOM p95 | Idle scroll p95 | Live scroll p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude | 1,000 | 16.4 | 4.23 | 41.5 | 42.7 | 7.6 | 8.3 |
| Claude | 10,000 | 97.2 | 6.85 | 35.0 | 43.6 | 7.7 | 12.2 |
| Codex | 1,000 | 15.9 | 4.45 | 4.3 | 5.7 | 7.8 | 8.8 |
| Codex | 10,000 | 96.7 | 11.25 | 13.0 | 14.4 | 7.7 | 14.9 |

At 10,000 turns, median heap usage with the history loaded was 28.90 MiB
for Claude and 30.68 MiB for Codex. Clearing still leaves some variation
between cycles. The smaller Claude case had a higher callback-to-DOM p95
after the change (34.6 to 41.5 ms). These single local comparisons support
the retention finding and do not establish a general speedup.

### Thirty-second reply

The fixed build preserved all 1,500 parts in order for both providers with
10,000 turns loaded. Both views followed the reply after scrolling back to
the bottom. These are individual runs. The planned last dispatch was 29,980 ms.

| Provider | Actual last dispatch (ms) | Last dispatch to DOM (ms) | Scheduled to DOM p95 (ms) | Heap at end (MiB) | Heap after clearing (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Claude | 29,980.6 | 30.5 | 46.4 | 31.81 | 16.72 |
| Codex | 29,981.5 | 10.5 | 16.5 | 32.41 | 16.62 |

The fixtures use short text turns. Repeat with representative tool output
and attachments before estimating memory requirements for real IDE sessions.

### Incremental updates to the last reply

With 10,000 turns loaded, CPU samples during a growing text reply showed
repeated message projection, tool lookups, file edit tracking and subagent
extraction. The WebView now checks that the list has the same length and
that every earlier row is the same immutable object.

- The [transcript](../../webview/src/hooks/useMessageProcessing.ts) can
  replace, hide or reveal an independent last assistant row. A possible
  merge with an earlier assistant, a changed stream-end marker, a new
  session or locale, or a structural edit triggers a full projection.
- [Tool computations](../../webview/src/hooks/useChatComputations.ts) reuse
  the last committed tool input during text-only streaming. Both raw content
  fields and the normalized blocks must be free of tools. Rewind positions
  use visible rows. File management and the session title still receive
  current messages. Background agent completions can refresh independently.

The prefix check and visible array copy still scale with history length.
In the [30-update test](../../webview/src/hooks/useChatComputations.test.ts),
the tool and rewind calculations read blocks from the three earlier rows
180 times for Claude and 150 times for Codex before this change. Both
counts fell to zero.

The table compares production builds of `3d96369e9` and this change in that
order, using `--stress` on the same machine and Chromium version as above.
Each cell shows before → after in milliseconds across three measured cycles.

| Provider | Turns | Restore median | Task time per part | Callback to DOM p95 | Scheduled to DOM p95 | Live scroll p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude | 1,000 | 15.9 → 16.0 | 3.98 → 3.78 | 34.8 → 35.4 | 39.3 → 38.1 | 8.2 → 9.3 |
| Claude | 10,000 | 97.0 → 99.1 | 6.30 → 3.10 | 34.8 → 34.5 | 43.4 → 37.0 | 12.5 → 8.1 |
| Codex | 1,000 | 15.5 → 15.2 | 4.61 → 4.44 | 4.5 → 3.6 | 6.1 → 5.4 | 8.4 → 8.2 |
| Codex | 10,000 | 98.5 → 96.4 | 11.57 → 5.40 | 11.5 → 4.9 | 12.7 → 6.4 | 14.8 → 9.1 |

At 10,000 turns, renderer task time per part fell 51% for Claude and 53%
for Codex. Claude still batches text at roughly 33 ms. Its callback-to-DOM
p95 barely changed, and the median wait for the last part rose from 21.8
to 34.1 ms. At 1,000 turns its live scroll p95 increased by 1.1 ms.
After the third clear at 10,000 turns, the retained heap was 16.70 MiB
for Claude in both builds and 16.80 → 16.79 MiB for Codex. The measurements
cover synthetic text and a simulated bridge in headless Chromium.

In a separate `--soak` check, both providers preserved all 1,500 parts in
order and returned to the bottom of the 10,000-turn conversation. After
clearing, Claude retained 16.69 MiB and Codex retained 16.58 MiB. These
are single runs with forced garbage collection.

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
