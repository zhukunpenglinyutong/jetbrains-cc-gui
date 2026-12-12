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
| Tool events | Calls and results with different IDs survive repeated labels. Finalization preserves the order of known structural blocks and applies updated payloads. | [Tool and block cases](../../webview/src/hooks/windowCallbacks/__tests__/messageSync.properties.test.ts) |
| Streaming | Ordered batches of the same deltas produce the same text and thinking blocks. Revising an earlier block preserves the active suffix and the order of tools. | [Streaming hook](../../webview/src/hooks/useStreamingMessages.test.ts) |
| Dispatch refusal | A refused direct send remains editable. Rendering or completing another turn cannot resubmit it. A readiness change allows a retry, and later eligible work can proceed. | [Controller](../../webview/src/useAppChatController.test.tsx), [queue](../../webview/src/hooks/useMessageQueue.test.ts), [browser](../../webview/e2e/chat-input.spec.ts) |

## Reproduce

Run from `webview/` with the project dependencies and Playwright Chromium installed.
Generate the version file on a fresh checkout.

```sh
npm run prebuild
./node_modules/.bin/vitest run src/hooks/windowCallbacks/ src/hooks/useWindowCallbacks.test.ts \
  src/hooks/useStreamingMessages.test.ts src/hooks/useMessageQueue.test.ts \
  src/hooks/useMessageSender.context.test.ts src/useAppChatController.test.tsx
./node_modules/.bin/playwright test e2e/chat-input.spec.ts \
  -g 'shorter Claude snapshot|Codex message dispatch failure'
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
Arbitrary history rewrites can be ambiguous. Native Codex item corrections have
their own [snapshot tests](../../webview/src/hooks/windowCallbacks/registerCallbacks/codexSnapshots.test.ts).
