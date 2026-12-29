# Chat message invariants

These tests exercise the WebView with synthetic messages and a simulated IDE bridge.
They require no provider credentials. The Vitest suites run in the existing WebView
CI job. Playwright exercises the input and rendered transcript separately.
See [session isolation](session-isolation.md) for switching conversations, stopping
streams, reloading history and handling callbacks across windows.
See [chat performance](chat-performance.md) for the long-history benchmark and
regression checks on work repeated during streaming.

## What the tests protect

| Boundary | Expected behavior | Regression tests |
| --- | --- | --- |
| Shorter history snapshot | Replaying a delayed prefix preserves the identity, order and number of later sends. Coalesced assistant fragments appear once. | [Generated conversations](../../webview/src/hooks/windowCallbacks/__tests__/messageSync.properties.test.ts), [window callbacks](../../webview/src/hooks/useWindowCallbacks.test.ts) |
| Confirmation | A file stays with its own send, including when two prompts have identical text. Replaying a confirmation does not duplicate the file. | [Message synchronization](../../webview/src/hooks/windowCallbacks/__tests__/messageSync.properties.test.ts) |
| User UUID patches | SDK echoes and post-send history reads can patch only the current prompt. Once it has a UUID, earlier unresolved sends cannot trigger another lookup. Each UUID belongs to one submission. For identical unconfirmed sends, reject an unidentified row that demonstrably predates the latest send. A delayed patch carries its client message ID so repeated text and expanded references resolve to the correct send. | [SDK echoes](../../src/test/java/com/github/claudecodegui/session/ClaudeMessageHandlerDedupTest.java), [history reconciliation](../../src/test/java/com/github/claudecodegui/session/SessionMessageOrchestratorTest.java), [dispatch](../../webview/src/hooks/windowCallbacks/registerCallbacks/messageCallbacks.dispatch.test.ts) |
| Incremental alignment | A missing prefix or an overlapping prompt identity triggers one full replay. Preserve the visible rows and ignore dependent tails until the full snapshot arrives. Apply identity corrections even when streaming blocks are unchanged. A newer full snapshot cancels the older tail's replay request even when React defers its updater. | [Dispatch](../../webview/src/hooks/windowCallbacks/registerCallbacks/messageCallbacks.dispatch.test.ts), [stream end in the same React batch](../../webview/src/hooks/useWindowCallbacks.test.ts), [window event](../../src/test/java/com/github/claudecodegui/handler/WindowEventHandlerTest.java) |
| Claude sends | The first snapshot echoes the client message ID even when reference expansion changes the prompt. Assigning the first session ID preserves the existing message anchor. A startup error carries the same ID so an error-only tail retires the matching wait. A shared timestamp or client ID must not transfer an anchor or attachment between conflicting UUIDs, including after a UUID-only or client-only replay. A full identity match takes priority over a partial match. | [Send](../../src/test/java/com/github/claudecodegui/session/PendingSendTest.java), [error identity](../../src/test/java/com/github/claudecodegui/session/ClaudeIncrementalMaterializationTest.java), [lifecycle](../../webview/src/hooks/windowCallbacks/registerCallbacks/messageErrorLifecycle.test.ts), [message keys](../../webview/src/utils/messageUtils.test.ts), [browser](../../webview/e2e/chat-input.spec.ts) |
| Codex history | Prepending a page preserves both a failed prompt and its error. Only user rows use the client message ID for deduplication. | [History merge](../../webview/src/hooks/codexHistoryMerge.test.ts) |
| Claude questions | Show each answer once beside its call, even when a later turn reuses the call ID. A restored dialog can mount with a multi-turn snapshot or receive it before, during or after submission. A partial restore can deliver the matching turn later. An attachment alone starts a turn. The first session ID preserves expanded answers, and visiting Settings preserves decisions in the same chat. A clear or session switch retires them, even if the next snapshot reuses the same session ID. The SDK call ID locates the block within the turn while the IPC request ID and dialog token still route the answer. | [IPC](../../ai-bridge/utils/execution-scope.test.js), [journal](../../webview/src/components/RequestJournal.test.tsx), [browser](../../webview/e2e/chat-input.spec.ts) |
| Claude approvals | Show each pending permission or plan request and its decision once beside the tool or its visible group, including groups spanning assistant rows. Identify grouped commands by position without copying their arguments. Match calls by turn, tool name and call ID. For repeated IDs on the same tool, consume calls in display order. Until the matching call appears, keep the request on its original row or on the same turn’s prompt if that row disappears. | [IPC](../../ai-bridge/utils/execution-scope.test.js), [journal](../../webview/src/components/RequestJournal.test.tsx), [groups](../../webview/src/components/MessageItem/inlineActivity.test.tsx), [service](../../src/test/java/com/github/claudecodegui/permission/PermissionServiceRefactorTest.java), [browser](../../webview/e2e/chat-input.spec.ts) |
| Claude dialog cancellation | After SDK cancellation, a late permission, plan or question reply cannot authorize a call, grant future access or change the permission mode. Java waits for Node to consume an approval before remembering it. | [File exchange](../../ai-bridge/utils/execution-scope.test.js), [service](../../src/test/java/com/github/claudecodegui/permission/PermissionServiceRefactorTest.java), [browser](../../webview/e2e/chat-input.spec.ts) |
| Tool events | Calls and results with different IDs survive repeated labels. Finalization preserves the order of known structural blocks and applies updated payloads. | [Tool and block cases](../../webview/src/hooks/windowCallbacks/__tests__/messageSync.properties.test.ts) |
| Streaming | Ordered batches of the same deltas produce the same text and thinking blocks. Revising an earlier block preserves the active suffix and the order of tools. | [Streaming hook](../../webview/src/hooks/useStreamingMessages.test.ts) |
| Claude compaction | A boundary or standalone summary (including `messagesSummarized`) closes one assistant segment. Only the last assistant fragment closes the segment. Replaying an older marker and reply must leave the latest snapshot cursor intact in both send paths. Buffered deltas stay in their segment across React batches, multiple cuts before marker delivery, and replay snapshots arriving on either side of a cut. A late snapshot ending between paired markers preserves the summary and later segments. Stopping before replay keeps the baseline separate from the continuation, even for an empty baseline. A tail that flushes a pending snapshot resumes deferred rendering. | [Bridge](../../ai-bridge/services/claude/stream-event-processor.test.js), [handler](../../src/test/java/com/github/claudecodegui/session/ClaudeMessageHandlerDedupTest.java), [Webview](../../webview/src/hooks/useWindowCallbacks.test.ts) |
| Compaction stop and replay | Discard empty placeholders, retain tools and final text regardless of timer order, and keep duration and usage on the last reply of the original turn. Regrouping earlier fragments preserves the final record and later prompts even if the prefix now has more rows or ends at a matching tool result. A marker first received after stop must preserve the continuation in both full and tail updates. Restore missing continuations before deriving the sole footer, including when there is no summary or live turn ID. Match interrupted tools across all segments of the current prompt by call ID. A persisted steer counts only text in its own segment. | [Replay](../../src/test/java/com/github/claudecodegui/util/MessageJsonConverterTest.java), [synchronization](../../webview/src/hooks/windowCallbacks/__tests__/messageSync.test.ts), [browser](../../webview/e2e/chat-input.spec.ts) |
| Gemini block order | Thinking from a step precedes its answer or tool call. SQLite and stdout share progress for the same agent step. A shorter stdout snapshot cannot rewind the next delta. Unindexed agent steps can repeat the same thought after completion or error. Interleaved unindexed tools track separate prefixes by paired call ID. A stale tool update cannot add thinking after completion. Late agent completions and tool results, including terminal-only unindexed tools, preserve the streamed answer prefix. A snapshot can move text across a tool even when block counts match. | [Bridge](../../ai-bridge/services/gemini/message-service.test.js), [block order](../../webview/src/hooks/useWindowCallbacks.test.ts) |
| Claude steer receipts | The reader settles each command UUID in CLI order. A later cancellation cannot undo a start or a foreground reply, stream event or result listing the command in `user_message_uuids`. Early receipts wait for the session ID, including when only the result supplies it. | [Bridge reader](../../ai-bridge/services/claude/perpetual-reader-integration.test.js), [settlement](../../ai-bridge/services/claude/steer-service.test.js) |
| Claude steer display | A prompt sits after the assistant blocks the CLI had when it folded the message: a live attachment fold re-anchors to the tool result that carried it, while a result-only fold keeps the text visible at dispatch. Closing the segment preserves a confirmed steer before its answer. A steer sent after closure belongs to the next segment. A later prompt with identical text stays separate, even before the first delta. A persisted row replaces its local bubble by attempt ID in full and incremental updates. | [Message synchronization](../../webview/src/hooks/windowCallbacks/__tests__/messageSync.test.ts), [controller](../../webview/src/useAppChatController.test.tsx), [browser](../../webview/e2e/message-queue-edit.spec.ts) |
| Claude steer history | A saved steer can split one live reply into two rows. Replaying a prefix preserves the continuation and later turns, even when the replies repeat or share a turn id. Unpersisted cuts retain their position around persisted rows across repeated partial snapshots, including snapshots with a merged continuation. Unchanged text must still accept corrected raw metadata; identical snapshots reuse the existing row. The original prompt owns the duration and usage of both segments. | [Controller](../../webview/src/useAppChatController.test.tsx), [callbacks](../../webview/src/hooks/windowCallbacks/registerCallbacks/messageCallbacks.test.ts), [replay](../../webview/src/hooks/windowCallbacks/__tests__/messageSync.properties.test.ts), [turn metadata](../../webview/src/utils/turnMetadataReconstruction.test.ts) |
| Dispatch refusal | A refused direct send remains editable. Rendering or completing another turn cannot resubmit it. A readiness change allows a retry, and later eligible work can proceed. | [Controller](../../webview/src/useAppChatController.test.tsx), [queue](../../webview/src/hooks/useMessageQueue.test.ts), [browser](../../webview/e2e/chat-input.spec.ts) |
| Deferred input | Text and attachments stay with the transcript that accepted the keypress. A turn starting during the handoff holds the draft until the turn ends. | [Controller](../../webview/src/useAppChatController.test.tsx), [browser](../../webview/e2e/message-queue-edit.spec.ts) |

## Bounded checks and counterexamples

The following tests enumerate small, repeatable cases. Each check has a
specific input domain. Passing it establishes the behavior for those cases.

- **Queue order.** The [queue tests](../../webview/src/hooks/useMessageQueue.test.ts)
  cover all six orders of a refused direct send, a local command and a model
  turn. They vary which entry is taken for editing (including none) and
  whether readiness changes, giving 48 combinations. If a direct retry fails
  again, the next eligible entry must still run. A refused ordinary queue
  head holds its place. Dragging another item ahead and back must not retry
  that head within the same idle period.
- **Stopping a replay.** The [stream callback tests](../../webview/src/hooks/windowCallbacks/registerCallbacks/streamingCallbacks.test.ts)
  compare three copies of one answer at different prefix lengths. For example,
  the visible text can be `答🧩` while the pending snapshot contains only `答`
  and no replay deltas have arrived. Stopping twice and flushing timers must
  preserve `答🧩` in both the message and its rendered text block. The 96 cases
  cover two message shapes, three visible lengths and four lengths each for
  the delta buffer and pending snapshot. Divergent answers and native Codex
  corrections have separate rules.
- **Changing conversations.** The [controller tests](../../webview/src/useAppChatController.test.tsx)
  exercise all six orders of deferred handoff, accepted clear and history
  completion after a session switch begins. The old draft leaves with the old
  queue on acceptance. If the switch fails before or after handoff, the
  original conversation gets one send with its attachment. The browser tests
  start the IDE action in the same task as the send shortcut so they do not
  depend on guessing the timer delay.

## Reproduce

Run from `webview/` with the project dependencies and Playwright Chromium installed.
Generate the version file on a fresh checkout.

```sh
npm run prebuild
./node_modules/.bin/vitest run src/hooks/windowCallbacks/ src/hooks/useWindowCallbacks.test.ts \
  src/hooks/useStreamingMessages.test.ts src/hooks/useMessageQueue.test.ts \
  src/hooks/useMessageSender.context.test.ts src/useAppChatController.test.tsx src/utils/messageUtils.test.ts \
  src/components/RequestJournal.test.tsx src/components/MessageItem/inlineActivity.test.tsx src/hooks/codexHistoryMerge.test.ts
./node_modules/.bin/playwright test e2e/chat-input.spec.ts e2e/message-queue-edit.spec.ts \
  -g 'shorter Claude snapshot|Claude compaction|Codex message dispatch failure|during deferred submit|mid-turn steer'
./node_modules/.bin/playwright test e2e/chat-input.spec.ts \
  -g 'Claude replaces the optimistic|AskUserQuestion answer|Claude keeps an approval|bottom requests share|Claude associates|Claude distinguishes|Claude plan approval|keys typed for'
```

## Extending a regression

For the repeated-send regression in `553b72cd3`, take a local conversation with
two separate “继续” sends. Merge the first assistant reply into one row and stop
the snapshot at the first “继续”. A text count can still pass if the first send
is copied twice. Check the actual send identities and the reply between them,
then replay the same snapshot and check again.

The tests enumerate bounded combinations deterministically. Each failure reports
its input parameters. Add a small failing example first, then vary the relevant
dimension such as the cut point, reply segmentation or delivery batch size.
Use the original conversation as the expected result independently of the merge code.

The prefix tests assume the same session and ordered sends. When neither side
provides a comparable ID, matching uses the occurrence of the prompt text.
Conflicting client message IDs or UUIDs keep sends separate even when reference
expansion makes an earlier prompt's text equal to a later prompt. Once the last
snapshot prompt matches a local send, preserve subsequent sends in order.
For attachment-only prompts without IDs, match by occurrence in that order.
Arbitrary history rewrites can be ambiguous. Native Codex item corrections have
their own [snapshot tests](../../webview/src/hooks/windowCallbacks/registerCallbacks/codexSnapshots.test.ts).
