# feat(codex): steer a queued message into a running Codex turn

A message queued while a Codex turn is running can now be injected into that
turn instead of waiting for it to finish. This extends the existing Claude
steer support to the Codex provider.

The steer action, its capability gate and its receipt handling are shared with
Claude, so a queued row behaves the same way for both providers.

## Layers

- **webview** — the steer action and the capability gate now cover the Codex
  provider, and a steer receipt settles the queued row exactly like it does for
  Claude (folded, rejected or undelivered).
- **java host** — `SessionSteerService` dispatches to the Codex bridge, and
  `CodexSDKBridge` sends `codex.steer` on the daemon and normalizes the
  terminal steer receipt for its listeners.
- **ai-bridge daemon** — `codex.steer` and `codex.getCapabilities` are routed
  to the Codex session service. The service injects the message with
  `turn/steer` against the running native turn and reports the turn outcome as
  a folded or undelivered receipt.
- **codex service** — a steer aimed at a stale turn is refused, so a late click
  cannot rewrite a later turn.

## Testing

- **Unit** — Java 88 tests across the 9 steer test classes, webview 310 tests
  plus a clean type check, and ai-bridge 216 tests (215 passed, 1 skipped: a
  macOS-only Homebrew upgrade case that is skipped on Windows) across the Codex
  app-server service and the persistent Codex service.
- **End to end** — 3 tests drive a real `daemon.js` process through
  `codex.steer` → `turn/steer` → terminal receipt, with the native side
  replaced by the repository's stdio test peer. These run as part of the Java
  suite (`CodexSteerTransportIntegrationTest`).
- **Browser automation** — 6 Playwright tests drive the built webview in
  Chromium and cover a folded steer, a rejected steer, a failed or cancelled
  turn returning the row to a resendable state, several queued messages settling
  independently, and the steer action staying hidden when the runtime cannot
  accept a steer.
- **IntelliJ IDEA** — verified against the real Codex app-server: a steer was
  accepted and adopted (the runtime answered the steered instruction), a
  cancelled turn left the queued row resendable, and the steered message was
  persisted in the native session history.

## Known limitations

- An image attachment is delivered to Codex as a native `localImage` input, but
  reading it depends on the selected model supporting images. Some gateways
  reject image uploads, so the steer itself works while the model rejects the
  picture.
- A turn that fails for a reason other than an explicit cancel was not exercised
  against a real Codex runtime; that path is covered by the unit and browser
  tests only.

## Related

This follows #2155, which added the same capability for Claude and is
already merged. It is a separate pull request because it touches the Codex
provider and the Codex service rather than the Claude ones.
