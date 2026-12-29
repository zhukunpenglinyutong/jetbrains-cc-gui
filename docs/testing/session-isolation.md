# Session isolation

These checks complement the [chat message invariants](chat-message-invariants.md).
They inject delayed callbacks at specific points in a read or render. No provider
account is required.

## What must survive

| Scenario | Expected outcome | Regression tests |
| --- | --- | --- |
| Claude completion titles | The WebView sends the resolved header title through `sync_completion_title` for the active session. An explicit blank title selects the current turn's prompt. A stale page or malformed event cannot replace a valid title. | [Controller](../../webview/src/useAppChatController.test.tsx), [IDE](../../src/test/java/com/github/claudecodegui/session/PendingSendTest.java) |
| Opening another conversation | Clear and completion can arrive in either order. The newest numbered history wins across all 120 permutations of those callbacks, an outgoing snapshot, a preview and the final snapshot. | [Controller](../../webview/src/useAppChatController.test.tsx) |
| Retrying a slow switch | If the new request succeeds, only entries queued for its token survive the clear. The regression uses identical prompts with distinct attachments and delivers the earlier request's callbacks late. | [Controller](../../webview/src/useAppChatController.test.tsx) |
| Switching before a stream starts | An accepted clear cancels the pending send identifier and its loading resync timer. A refused switch leaves both with the original thread. | [Controller](../../webview/src/useAppChatController.test.tsx), [reset](../../webview/src/hooks/windowCallbacks/sessionTransition.ts) |
| Clearing a misaligned transcript | A queued replay request retires with its transcript. A later transcript can request its own replay without waiting for the old response. | [Dispatch](../../webview/src/hooks/windowCallbacks/registerCallbacks/messageCallbacks.dispatch.test.ts) |
| A history read returns late | Returning to the same ID after a provider or runtime change cannot revive an old read. A missing file cannot erase a new prompt, streamed text, thinking or a newly identified tool call. | [History reads](../../src/test/java/com/github/claudecodegui/session/SessionMessageOrchestratorTest.java) |
| Loading older Codex turns | A prepend can coexist with a new turn. A cursor reset requires the same idle turn. An incomplete transfer leaves the visible transcript and cursor available for retry. | [IDE](../../src/test/java/com/github/claudecodegui/handler/history/HistoryMessageInjectorTest.java), [WebView](../../webview/src/hooks/useWindowCallbacks.test.ts) |
| Stopping and sending again | A previous turn's numbered end, final snapshot, tail or queued render cannot finish or overwrite the new turn. Same-sequence corrections are valid within a turn. | [Streaming](../../webview/src/hooks/windowCallbacks/registerCallbacks/streamingCallbacks.test.ts), [Codex](../../webview/src/hooks/windowCallbacks/registerCallbacks/codexSnapshots.test.ts) |
| Opening another window | Projects reopened at the same path have distinct window registries. Queued activity and failure indicators belong to the session that queued them. Claude background callbacks cannot follow a switch to Codex. | [Projects](../../src/test/java/com/github/claudecodegui/ui/detached/DetachedWindowManagerTest.java), [tabs](../../src/test/java/com/github/claudecodegui/ui/ChatWindowDelegateUnreadTest.java), [tasks](../../src/test/java/com/github/claudecodegui/ui/toolwindow/ClaudeTaskEventTest.java), [follow-ups](../../webview/src/hooks/windowCallbacks/registerCallbacks/messageCallbacks.test.ts) |

## Reproduce locally

Run the JVM checks from the repository root. The browser checks use the WebView
development server, Playwright Chromium and a simulated IDE bridge.

```sh
./gradlew -PskipWebview=true test \
  --tests '*SessionMessageOrchestratorTest' --tests '*HistoryMessageInjectorTest' \
  --tests '*ChatWindowDelegateUnreadTest' --tests '*DetachedWindowManagerTest' --tests '*ClaudeTaskEventTest'

cd webview
npm run prebuild
./node_modules/.bin/vitest run src/useAppChatController.test.tsx src/hooks/useWindowCallbacks.test.ts src/hooks/windowCallbacks/
./node_modules/.bin/playwright test e2e/chat-input.spec.ts -g 'keeps reordered history|Codex retries an incomplete history page'
```

## Windows tab switching and draft recovery

Use a local Windows IDE with windowed JCEF. The browser tests cannot observe
whether Windows actually shows the native child after a tab switch.

1. Leave distinct unsent text in two tabs. Keep one tab in the background for
   several minutes while another chat streams. Switch back, then switch rapidly
   between tabs. Each tab should show its own input and transcript without a
   reload, focus change to a background tab or duplicate send.
2. Keep the tabs open and restart the IDE. Open a different project first,
   then the original project. Verify that each draft returns to its original
   tab, including a tab with no messages. Repeat with a detached chat.
3. Clear one draft and explicitly close another tab. Restart again. Neither
   draft should appear in a new tab or in a tab showing the same history.
4. If the view remains blank, record the switch time and correlate
   `WebviewSurface` and `WebviewWatchdog` entries by `windowId` in `idea.log`.
   Omit prompt contents when sharing diagnostics.

Text stays in the client cache for up to seven days, subject to the 32-entry
limit. Project tab state stores the draft identifier. This check covers text
only. Image handoff during a page recovery has its own short-lived ticket.

## Limits of the checks

- A legacy event without a sequence or runtime identifier can be indistinguishable
  from a current event. Unnumbered stops and watchdog cleanup remain supported.
- A missing-file check compares row identity, text, thinking and structural IDs.
  Changing only the arguments of an existing tool call can leave all four unchanged.
- Codex prepares batches before checking whether the same idle turn still owns a
  cursor reset. The WebView also compares the update sequence at the original
  pagination request with the latest snapshot before accepting the replacement.
  A prepend can still merge with a new turn.
- Numbered Codex pages require contiguous batch and fragment indices. Identical
  retries count once. The WebView checks the declared UTF-16 length before commit.
  Older senders bound each call but do not declare a page size or indices. Only
  those unnumbered pages can mistake a duplicate for a missing batch of equal size.
  If the IDE already committed a replacement and its transfer fails, retry the page
  to bring the displayed transcript back in sync. For native pagination the IDE
  keeps the last page for that window so a retry can resend it once more without
  reading or merging it again. A new page or a retired cursor replaces this cache.
- The browser tests exercise two pages in one context. JVM tests cover project and
  tab ownership without opening a native IDE frame.
