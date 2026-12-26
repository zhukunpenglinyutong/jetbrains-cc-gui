# PI steer feasibility research and assessment

Implementation update (2026-12-28, feature/v0.7.5)

- PI 1.x from 1.10.0 uses persistent RPC. Older and unrecognized versions
  use print mode with steering disabled. Modern retries end at `agent_settled`.
- A turn token scopes the capability probe, steer dispatch, stop and receipt.
  Stop and uncertain delivery retire the process. After normal steering the
  bridge verifies the native queue is empty before reusing the runtime.
- Only a unique queued match confirms delivery. Handled or ambiguous inputs
  stay unconfirmed. On reload, Pi history shows ordinary user messages.
  The live insertion badge depends on the current turn's receipt.
- The original PyCharm smoke used PI 1.10.0 before the port. The cancellation
  regression was checked against PI 1.10.0 and a local mock model.

The following sections preserve the original feasibility assessment.

## Question

How does the `pi` CLI implement mid-run steering, and what would it take for
CC GUI (ai-bridge + Java + webview) to support steer for the PI provider?

## Verdict

- PI 1.10.0 has native steering, but only in `--mode rpc` (a long-lived JSONL
  process). `--print --mode json` cannot steer: the process exits with the turn.
- CC GUI's PI integration is one-shot (`pi --print --mode json` per turn), so
  there is no live process to steer into today. Real steer requires moving the
  PI send path to a persistent RPC runtime.
- The existing Claude/Codex steer contract (daemon `*.steer` bypass + capability
  probe + `SessionSteerService` + webview queue/receipt state machine) is
  provider-agnostic and already lives on this branch. PI plugs into it with a
  new provider branch; the webview needs little or no change.
- Recommended approach: Option A below (daemon-owned persistent PI RPC runtime,
  daemon-first with the existing one-shot path as fallback), delivered in three
  phases (~3.5–5 focused days, ~15–25 files, ~1,000–1,500 production LOC).

## Verified protocol facts (pi 1.10.0)

### Identity

- `pi` 1.10.0 is `@earendil-works/pi-coding-agent` (config dir `.pi`). It is
  NOT `@oh-my-pi/pi-coding-agent` — that package is the separate `omp` provider.
- `pi --help` lists `--mode <text|json|rpc>`.
- The package ships the protocol docs: `docs/rpc.md`, `docs/rpc-commands.md`,
  `docs/json.md`, `docs/rpc-extension-ui.md`.

### RPC framing and lifecycle

- `pi --mode rpc` is long-lived: JSONL commands on stdin, JSONL responses and
  session events on stdout, diagnostics on stderr.
- There is no `ready` frame and no `session` header (unlike `--mode json`).
  Send `get_state` to learn `sessionId`, `sessionFile`, `isStreaming`,
  `steeringMode`, `messageCount`, `pendingMessageCount`.
- Commands accept an optional `id`; responses echo it. Session events generally
  have no id.
- Split records on `\n` only. Node `readline` also splits on U+2028/U+2029,
  which are legal inside JSON strings (the pi docs call this out explicitly).
- Installed extensions emit `extension_ui_request` records on stdout (observed
  `notify` and `setWidget`). The bridge must ignore UI-only ones and cancel
  interactive ones (`select`/`confirm`/`input`/`editor`) to avoid stalls.

### Live probe #1 — steer mid-tool (`scripts/pi-steer-probe.mjs`)

Prompt asked the agent to run `bash` `sleep 6`, then reply `DONE`. On
`tool_execution_start` the probe sent `{type:"steer", message:"..."}`.

Observed (ms from prompt):

- 2,931 `tool_execution_start` (bash `sleep 6`); steer sent immediately after
- 2,941 `queue_update {steering:["..."], followUp:[]}`
- 2,941 `response {command:"steer", success:true, data:{disposition:"queued"}}`
- 9,368 `tool_execution_end` (the running tool finished; steer did NOT kill it)
- 9,374 `queue_update {steering:[], followUp:[]}`
- 9,374 `message_start` + `message_end` `{role:"user", content:[{type:"text", text:"<steer text>"}]}`
- 9,374 new assistant turn; 11,572 `agent_settled`

Important consequences:

- A steer is delivered after the current assistant turn's tool-call batch
  finishes, before the next LLM call (matches the pi docs).
- The steer message on the wire is a plain `role:"user"` message: no `steering`
  flag, no id. `queue_update` carries text strings only (no ids). The session
  JSONL does not mark the row as a steer either.
- Therefore a `steerId` cannot be correlated by id; matching must be by exact
  text + FIFO order, and anything unmatched must stay "unconfirmed".

### Live probe #2 — resume and abort (`scripts/pi-rpc-resume-abort-probe.mjs`)

- Resume: spawn with `--session-dir <tmp> --session <id>` and call `get_state`
  → same `sessionId`, `messageCount=3` (history loaded). `--session <id>` works
  in RPC mode.
- Abort with a queued steer: after `steer` was queued, `abort` aborted the
  running bash tool (`toolResult: "Command aborted"`), then still drained the
  queued steer (user message + empty assistant message), then
  `agent_end` + `agent_settled {aborted:true}` and `response abort success`.
- So `abort` does NOT drop queued steers. For Esc-like "stop everything" the
  client must send `clear_queue` before `abort` (the pi docs recommend exactly
  this).

### What is already in CC GUI (v0.7.3)

- `ai-bridge/services/pi/message-service.js` spawns `pi --print --mode json`
  per turn via `runCliStreaming`; maps `message_update` (text/thinking delta),
  `tool_execution_start/end`, `message_end` usage and the `session` id.
- `ai-bridge/channels/pi-channel.js` only has `send`/`listModels`.
- Java `PiCliBridge extends MarkerCliBridge` (~1.5 KB) → `BaseSDKBridge`
  → `channel-manager.js pi send` as a direct child process; PI never uses the
  daemon today. `runtimeSessionEpoch` is not passed into the CLI bridge send.
- Existing steer infrastructure (provider-agnostic): daemon bypass methods
  (`claude.steer`/`codex.steer` + `*.getCapabilities`), `SessionSteerService`
  (allowlist claude/codex), `ClaudeSession.requestSteerCapabilities`
  (claude/codex only), `SteerReceiptMapper`, `steer_result` daemon-event
  routing, and the webview queue/receipt state machine
  (`steerCallbacks.ts`, `useMessageQueue`).
- `useProviderCapabilities.ts` is capability-driven (no provider list), so the
  webview steer UI lights up as soon as Java reports `steer:true`.

## How Claude/Codex steer are wired (contract to match)

- Daemon methods `claude.steer` / `codex.steer` take
  `{steerId, sessionId, text, attachments, ...}` and bypass the request queue;
  they answer one raw done line
  `{id, done:true, success, result:{accepted, steerId, reason?}}`.
- `*.getCapabilities` returns `{steer:boolean}` for the bound runtime; the
  webview gates the steer button on it and stamps the active turn identity.
- Java `SessionSteerService` serialises attempts per session, binds them to the
  runtime session epoch and settles receipts (`accepted` / `folded` /
  `undelivered` / `rejected`) against the native transcript.
- Webview keeps the queue row, binds the attempt to the visible row, and
  renders delivered/undelivered badges; TTL and turn-end are backstops that
  never auto-requeue.

## Architecture options

### Option A (recommended) — daemon-owned persistent PI RPC runtime

- The daemon keeps one `pi --mode rpc` process per `(channelId, sessionEpoch)`.
- `pi.send` routes to it; `pi.steer`, `pi.getCapabilities` and `pi.abortTurn`
  bypass the request queue and answer one raw done line (same contract as
  codex).
- Keep the current one-shot `--print --mode json` path as fallback when the
  daemon is unavailable.
- Pros: real steer; the same event shapes as today; no new transport; fits the
  existing daemon patterns; capability probe is `get_state.isStreaming`.
- Cons: changes the send path for all PI turns (lifecycle, idle reaper, crash
  handling, session resume).

### Option B — Java-owned persistent RPC process

- Java keeps a per-channel `pi --mode rpc` process (via a Node helper) and
  writes steer to its stdin.
- Cons: duplicates runtime ownership, no daemon event routing, abort/idle/
  cleanup logic moves into Java. Not recommended.

### Option C — degrade (no persistent process)

- "Steer" becomes a follow-up / next prompt, delivered after the turn.
- Not real steer; contradicts the UI meaning. Reject.

## Change scope (Option A)

| Layer | Files | Est. prod LOC | Est. test LOC | Difficulty |
| --- | --- | --- | --- | --- |
| Bridge service | new `ai-bridge/services/pi/persistent-pi-service.js` (maybe `pi-steer-ledger.js`) | 450–700 | 500–800 | Medium-High |
| Daemon | `ai-bridge/daemon.js` (`pi.send`/`pi.steer`/`pi.getCapabilities`/`pi.abortTurn`, shutdown hooks) | 100–150 | 150–250 | Medium |
| Java daemon wiring | `PiSDKBridge` + `PiDaemonCoordinator` + `PiDaemonRequestExecutor` (or extend `PiCliBridge`), `SessionSendService`, `SessionProviderRouter`, `ClaudeSession` | 350–550 | 300–500 | Medium |
| Java steer wiring | `SessionSteerService` allow `pi`; `ClaudeSession.requestSteerCapabilities` allow `pi` | 40–80 | 100–200 | Low |
| Webview | `steerCallbacks.ts` (`keepsSettledRow` for pi), i18n if needed | 5–30 | 50–100 | Low |
| Docs/CHANGELOG | — | ~30 | — | Low |
| **Total** | **~15–25 files** | **~1,000–1,500** | **~1,100–1,850** | — |

Calibration: the Codex steer branch (`feature/v0.7.2-steer-codex` vs
`v0.7.2`) is 65 files / 6,697 insertions because it built the whole steer UX.
That UX is already on this branch's base, so PI is a fraction of it.

## Key design decisions and details

1. **Runtime identity**: key by `channelId + sessionEpoch` (like codex).
   `pi.steer` / `pi.getCapabilities` take `{sessionId, channelId, sessionEpoch}`;
   reject on mismatch (`runtime_closed` / `no_active_turn` / `session_mismatch`).
2. **Capability probe**: `get_state.isStreaming` (optionally
   `pendingMessageCount`/`steeringMode`). No caching.
3. **Send**: send `prompt`, wait for `agent_settled`. Map events to the same
   marker protocol as today. Take `sessionId` from `get_state` (no `session`
   event in RPC mode). On spawn pass `--session <id>`, `--model`, `--thinking`,
   cwd.
4. **Steer receipt**:
   - accepted = `response success` + `disposition` `queued`/`handled`;
   - delivery = `queue_update` steering list shrinks and a `message_start`
     `role:"user"` with matching text appears (FIFO). Emit
     `steer_result {status:"folded"}`;
   - abort/unsettled → `undelivered` with a reason; never auto-requeue;
   - unmatched after TTL/turn end → the webview's existing "unconfirmed"
     backstop (no false claim of insertion).
5. **Abort**: send `clear_queue` then `abort` to match "stop everything"; wait
   for the response with a timeout; fall back to killing the one-shot process
   when no daemon runtime exists.
6. **Images**: keep the current materialised-path + prompt-hint approach (works
   unchanged over RPC); native base64 `images` is a later enhancement.
7. **History**: pi persists steered messages as ordinary user rows (no marker),
   so after reload they look like normal user messages. Acceptable; a badge
   would need a ledger/marker and is a follow-up.
8. **Webview `keepsSettledRow`**: pi has no transcript marker, so treat pi like
   codex (keep the row for unconfirmed outcomes) or like claude (drop); decide
   during implementation, default to keep.

## Risks (ranked)

| # | Risk | Impact | Likelihood | Mitigation |
| --- | --- | --- | --- | --- |
| 1 | Moving all PI sends to a persistent runtime changes streaming/termination/error semantics | High | Medium | daemon-first + fallback to the existing one-shot path; parity tests on event mapping; keep print path intact |
| 2 | Steer receipt matching is text-based (no ids) | Medium | Medium | FIFO + exact text; unmatched = unconfirmed; never auto-requeue; do not claim folded without evidence |
| 3 | `abort` drains queued steers (verified) | Medium | High | send `clear_queue` before `abort`; treat drained-after-abort as undelivered |
| 4 | Session resume / lifecycle (idle reaper, session switch, crash) | Medium | Medium | `--session` verified; key by channel+epoch; reuse daemon idle/shutdown; dispose on reset |
| 5 | Extension `extension_ui_request` noise / interactive stalls | Medium | Medium | ignore notify/setWidget; answer interactive methods with a cancelled `extension_ui_response`; add a timeout |
| 6 | Windows `.cmd` shim spawn | Medium | Low | resolve pi via the existing `resolvePiCliPath`/`resolveCliSpawn` and run node directly (as print mode does) |
| 7 | Version skew (older pi without `disposition`/`steer`/`queue_update`) | Low | Medium | probe capabilities; fall back to print mode; tolerate missing fields |
| 8 | Model/thinking change mid-session | Low | Low | respawn runtime on key change (same as codex) |
| 9 | Images over RPC | Low | Low | keep materialised-path approach |
| 10 | `--session-dir` / config dir mismatch (`~/.pi/agent`) | Low | Low | do not override; reuse the same env as print mode |

## Phased plan

1. Persistent PI RPC runtime + daemon `pi.send` (no steer) behind daemon-first +
   fallback; parity tests against the `--print` mapping. (~1.5–2 days)
2. `pi.steer` + `pi.getCapabilities` + Java/webview wiring + receipt matching;
   unit tests with a fake RPC peer. (~1.5–2 days)
3. `pi.abortTurn` (`clear_queue` + `abort`), idle reaper, session resume,
   real-CLI smoke + e2e. (~0.5–1 day)

Total: ~3.5–5 focused days.

## Verification commands

- `node --experimental-sqlite --test "ai-bridge/**/*.test.js" "ai-bridge/**/*.test.mjs"`
- `./gradlew test`
- `npm --prefix webview run prebuild && npm --prefix webview test`
- A fake RPC peer test (like `ai-bridge/services/codex/testing/codex-stdio-peer.js`)
- `node scripts/pi-steer-probe.mjs <model>` and
  `node scripts/pi-rpc-resume-abort-probe.mjs <model>` require a configured Pi.
  Add `--raw` to save the transcript in a new log file. Raw output can
  contain session details, model configuration and message content.

## Open questions

- Should `pi` keep a settled queue row on unconfirmed (codex-like) or drop
  (claude-like)?
- Should a steered row get a badge after reload? (needs a ledger or marker; pi
  has none today)
- Confirm daemon-first + fallback (recommended) versus daemon-only.
