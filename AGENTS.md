# CC GUI

CC GUI is a JetBrains IDE plugin for working with AI coding CLIs.

## Where to make changes

- `src/main/java/com/github/claudecodegui/` handles IDE integration, sessions, permissions and communication with the webview and Node.js bridge.
- `ai-bridge/services/` contains provider adapters. Keep provider-specific event handling in the corresponding adapter.
- `webview/src/` contains the React and TypeScript UI. Add user-facing text to the locale files in `webview/src/i18n/locales/`.

## Working agreements

- Check `git status` before editing. Keep changes focused and preserve unrelated staged and unstaged work.
- Use English for new code comments, commits and PRs. Target the active `feature/vX.Y.Z` branch for community PRs.
- When changing a message format, check both the sender and receiver. For chat changes, preserve [message ordering and identity](docs/testing/chat-message-invariants.md) and [session isolation](docs/testing/session-isolation.md).
- Edit webview sources directly. The build generates `webview/src/version/version.ts` and copies bundled assets into `src/main/resources/`.
- Follow [CONTRIBUTING.md](CONTRIBUTING.md). PRs that add or replace third-party endpoints or provider presets require documented, explicit maintainer approval in advance.

## Verification

Run commands from the repository root. [CI](.github/workflows/tests.yml) uses Node.js 22 and JDK 21. Gradle targets Java 17.
On a fresh checkout, run `npm --prefix webview ci` and `npm --prefix ai-bridge ci`.

| Area | Command |
| --- | --- |
| IDE plugin | `./gradlew test` |
| Node.js bridge | `node --experimental-sqlite --test "ai-bridge/**/*.test.js" "ai-bridge/**/*.test.mjs"` |
| Webview | `npm --prefix webview run prebuild && npm --prefix webview test` |
| Browser interactions | `npm --prefix webview run test:e2e` |

Run the checks relevant to the change. Add a regression test for bug fixes and report what you verified and any checks you could not run.
