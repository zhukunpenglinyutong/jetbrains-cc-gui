# Local usage statistics

Opening Settings → Usage mounts the lazy Webview module. It starts a report worker and sends `usage_sync` with a fresh request ID. Only the settings handler can create this job. Closing the page, hiding the document or pausing sends `usage_stop`. A disposed window rejects updates. The next request resumes at a committed boundary. The worker computes date and source filters without rereading logs.

## Local inputs

| Source | Files | Accounting |
| --- | --- | --- |
| Codex | `CODEX_HOME/{sessions,archived_sessions}/rollout-*.jsonl`, including year/month/day folders | Turn model, token_count snapshots, last usage or cumulative delta, up to 32 stream heads |
| Claude Code | Active Claude profile under `projects`, including subagents | Assistant message IDs, separate cache creation and reads, user text turns excluding tool results and subagents |
| Antigravity | `.gemini/antigravity{,-cli,-ide,-insiders,-acp}/conversations/*.db` or brain transcripts | Reads `gen_metadata` in 1 MiB windows, skipping chat content. Uses step metadata when the generation table is absent and explicit usage on planner responses in transcripts |
| DSH | `DSH_HOME/sessions/<project>/<session>/session[.vN].jsonl[.zstd]` | Newest artifact per session, assistant message IDs, seed boundaries, disjoint counts. Compressed files require a native Node executable with built-in Zstd. Only these files start a temporary decoder |
| Gemini CLI | `.gemini/tmp/<project>/chats/session-*.json[l]` | Cumulative counters and resets |
| OpenCode | `XDG_DATA_HOME/opencode/opencode.db` or legacy `storage/message/*/msg_*.json` | Reads message snapshots and cache counters from `session_message` when present, otherwise from `message`. Uses `session_v2.directory` for project labels when available |

The default homes are the same local CLI homes used by CC GUI. No CLI installation, config changes, hooks, ports or network requests are needed. Source databases are opened read-only. Changing a database or a compressed or structured JSON file causes that file to be read again. JSONL append checks use file identity, size, modification time and samples at both ends of the prior prefix. An in-place edit preserving the metadata or both samples during growth may escape detection. Malformed lines and records without a valid timestamp are skipped. An unreadable directory leaves the other logs readable and marks the source as partly read.

The cache lives under the IDE system directory in `ccgui-usage/<profile hash>`. File paths, session IDs and message identities are hashed. The database holds parser cursors, per-identity token subtotals for deduplication and replacement, and hourly report batches. Rows of a deleted log stay, so history survives Claude Code's transcript cleanup. A newer artifact of the same session replaces the rows of one that still exists. Project labels use the last directory component, so equal labels can merge. CSV includes only daily numeric summaries and a fixed source label. No message content goes to the worker, cache or export.

The Claude and Codex reply footers and Usage share the offline catalog in `src/main/resources/usage/prices.json`. It combines TokenTracker's curated unit prices, selected LiteLLM seed prices and updates from [OpenAI](https://developers.openai.com/api/docs/pricing) and [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing). Units are USD per million uncached input, output, cache read and cache write tokens, respectively. Model names drop Bedrock and Vertex wrappers, context tags such as `[1m]` and effort suffixes before lookup. A total that includes unpriced tokens shows its priced part as a lower bound (≥). Rates do not model every service tier, subscription, negotiated discount or cache lifetime. The [TokenTracker MIT notice](../../src/main/resources/usage/TokenTracker-LICENSE.txt) ships inside the plugin.

The footer honors custom prices. Statistics estimates list prices from local logs. Request-level usage determines long-context rates and carries Fast mode and cache duration when available. If only a combined total is available and different request splits would change the cost, the footer can show tokens without a dollar amount. When changing built-in pricing, bump `UsageCache.PRICING_VERSION` to reprocess available logs once. Deleted logs keep their cached history.

## Sharing usage

The share dialog keeps the selected source and a snapshot of the usage data. Day, Week, Month and Total update the preview, copied summary and CSV without changing the dashboard filter or the selected color scheme. Opening from a custom range also lets you return to those dates in the dialog.

All three color schemes include estimated cost, source distribution, the CC GUI logo and a static QR code for [JetBrains Marketplace](https://plugins.jetbrains.com/plugin/29342-cc-gui-claude-or-codex-). The preview uses the same 3× PNG sent to the IDE. No upload is involved.

`usage_export` accepts the existing `{id, csv}` request or `{id, action, png}` with action `copy` or `save` and base64 PNG bytes. The IDE decodes the bounded image before passing it to the clipboard or writing it through the save dialog. The callback `onUsageExport(id, success)` receives `null` for a cancelled save.

For a manual IDE check, use a 320 px panel, select a source and open Share image. Swipe between colors, zoom and pan, then copy into an image editor. Save the PNG, compare it with the pasted image and scan the code. Cancel a second save and verify the actions become available again. The overflow menu retains Copy summary and Export CSV.

## Repeatable checks

- Run `USAGE_TEST_NODE="$(command -v node)" ./gradlew test --tests '*UsageScanTest'` with Node supporting Zstd to include the compressed fixture.
- Run `npm --prefix webview test` and `npm --prefix webview run test:e2e -- packaged-webview --project chromium-desktop`. The packaged test supplies synthetic bridge responses. It checks module loading, chat input, navigation, filters, progress, export shape and viewport screenshots.
- Run the test class `com.github.claudecodegui.usage.UsageBenchmark` as a standalone Java main with a 64 MiB heap and the plugin test classpath. It generates and removes its own temporary files. The byte counter measures parsed JSONL bytes, excluding filesystem metadata and signature samples. Process RSS includes the JVM and native SQLite.
