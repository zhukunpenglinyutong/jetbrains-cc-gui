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

The default homes are the same local CLI homes used by CC GUI. No CLI installation, config changes, hooks, ports or network requests are needed. Source databases are opened read-only. Changing a database or a compressed or structured JSON file causes that file to be read again. JSONL append checks use file identity, size, modification time and samples at both ends of the prior prefix. An in-place edit preserving the metadata or both samples during growth may escape detection.

The cache lives under the IDE system directory in `ccgui-usage/<profile hash>`. File paths, session IDs and message identities are hashed. The database holds parser cursors, per-identity token subtotals for deduplication and removal, and hourly report batches. Project labels use the last directory component, so equal labels can merge. CSV includes only daily numeric summaries and a fixed source label. No message content goes to the worker, cache or export.

The model prices in `src/main/resources/usage/prices.json` are an offline subset of TokenTracker's curated unit prices plus selected unit prices from its LiteLLM seed snapshot. Units are USD per million uncached input, output, cache read and cache write tokens, respectively. Missing rates propagate as unavailable. Rates do not model every service tier, subscription, negotiated discount or cache lifetime. The [TokenTracker MIT notice](../../src/main/resources/usage/TokenTracker-LICENSE.txt) ships inside the plugin.

## Repeatable checks

- Run `USAGE_TEST_NODE="$(command -v node)" ./gradlew test --tests '*UsageScanTest'` with Node supporting Zstd to include the compressed fixture.
- Run `npm --prefix webview test` and `npm --prefix webview run test:e2e -- packaged-webview --project chromium-desktop`. The packaged test supplies synthetic bridge responses. It checks module loading, chat input, navigation, filters, progress, export shape and viewport screenshots.
- Run the test class `com.github.claudecodegui.usage.UsageBenchmark` as a standalone Java main with a 64 MiB heap and the plugin test classpath. It generates and removes its own temporary files. The byte counter measures parsed JSONL bytes, excluding filesystem metadata and signature samples. Process RSS includes the JVM and native SQLite.
