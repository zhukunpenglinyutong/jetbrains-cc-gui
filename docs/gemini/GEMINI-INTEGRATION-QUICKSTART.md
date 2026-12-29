# Gemini Integration Quickstart

> Provider-integration guide for the Gemini CLI (`agy`). This document records the
> integration shape and the on-disk storage contract the history reader depends on.
> Structure follows [the OpenCode quickstart](../opencode/OPENCODE-INTEGRATION-QUICKSTART.md).

## What This Adds

The Gemini CLI becomes a headless CLI provider beside Claude, Codex, Grok, and the
other disk-reader providers. Chat turns already flow through the shared marker
protocol; Story 1.7 closes the history round-trip: listing, content load, export,
and delete through the same shared history UI every other provider uses.

## Architecture Highlights

```text
Gemini: Java -> GeminiCliBridge -> dedicated daemon -> persistent-agy-service -> agy acp
Fallback: daemon or gemini-channel -> message-service -> agy print
```

Key boundaries:

- Java provider bridge: `provider/gemini/GeminiCliBridge` (provider id `gemini`,
  stdin env key `GEMINI_USE_STDIN`)
- Java history reader: `provider/gemini/GeminiHistoryReader`
- Node channel: `ai-bridge/channels/gemini-channel.js`
- Node services: `ai-bridge/services/gemini/`
- Shared router: `SessionProviderRouter` (Java) and `ai-bridge/channel-manager.js`

## Tool Surface

agy's tool calls retain their native argument names. ACP reads `args` and
`rawInput` from tool notifications. The print bridge merges
`step_update.tool_info.parameters` with complete stored call arguments, and the
history reader parses stored call arguments as-is. Later sparse events retain
previously received fields. Database writes can lag behind a tool's DONE event,
so parameter reconciliation continues through the final result without replaying
tool results. Both paths keep agy's Go-style **PascalCase** keys
(`Path`, `Content`, `Target`, `CommandLine`, …) and lowercase tool names
(`write_file`, `edit_file`, `update_steps`), so the mapping lives in one place —
the webview normalization layer (`utils/toolConstants.ts`,
`utils/toolInputNormalization.ts`, `utils/todoToolNormalization.ts`). Live and
restored sessions use the same mappings.

Edit previews and the file ledger wait for both sides of a replacement edit.
An absent replacement is an incomplete input; an explicit empty replacement
records a deletion.

When a tool row and its agent row both record the same native call ID, the
tool row owns that call. Matching another same-file call from agent records
must exclude it so parallel edits cannot inherit each other's arguments.
Agent-row arguments are used only when a unique call from the preceding model
step matches the available stdout arguments. Ambiguous same-file calls wait
for their own tool rows. A later stdout model step can invalidate borrowed
arguments even when the database has not changed. An exact tool row can also
supply a missing tool name. On resume, the user step must confirm the new
turn before arguments can be borrowed from a preceding model row.
Later terminal updates can fill missing arguments after the first result
without creating a second result.

Per-step usage is emitted during the turn and reconciled at its result. Live
and final reads use the latest boundary known from the pre-send database,
the stream's user step, and the committed user step. The final reply suffix
and stored thinking also use this boundary. After resuming, stored thinking
waits for the new user step in stdout or SQLite. Stored reply and usage rows
need a new boundary or a matching agent step from stdout. Replayed stdout
steps at or before the known boundary cannot add text, tools, or counters,
including when the event itself triggers the read that finds the new user step.
On a resumed conversation,
missing step-level usage stays unavailable because the result total covers
prior turns as well.
Final reconciliation combines database and stream steps by index instead of
discarding one source when the other is incomplete. When both sources describe
the same unsettled step, SQLite supplies overlapping fields, including explicit
zeros, and stdout fills missing counters. An all-zero merged step emits no
usage marker. A terminal update retains counters
already reported while its step was active, including unindexed steps. A later
step does not settle partial counters while an earlier model step can still
report its terminal usage. If the CLI rotates the
conversation, recycled indices identify new steps and late events from the old
conversation are ignored. The bridge announces the new session ID even when it
first appears in the result.
A delayed earlier step uses
`contextSnapshot: false` on its `[USAGE]` marker: Java still adds it to the turn
total, but keeps the newer context snapshot. This transport flag is removed
before storing usage on messages.

| agy tool | Arguments | Plugin surface |
| --- | --- | --- |
| `update_steps` | `{steps:[{title,status}]}` | Replaces the **Tasks** list with up to 12 steps |
| `write_file` | `{Path, Content, Overwrite, Append}` | Edit card + **Edits/files** tab (diff, undo) |
| `write_to_file` | `{TargetFile, CodeContent, Overwrite, Append}` | same |
| `edit_file` | `{Path, Target, Replacement, AllowMultiple}` or `{Path, Edits:[{Target, Replacement, AllowMultiple}]}` | same, with all recorded chunks in the expanded preview |
| `replace_file_content`, `multi_replace_file_content` | `{TargetFile, TargetContent, ReplacementContent, AllowMultiple}` or `{TargetFile, ReplacementChunks:[{TargetContent, ReplacementContent, AllowMultiple}]}` | same, one operation per chunk |
| `read_file` | `{Path}` (+ `StartLine`/`EndLine`) | read card whose path opens in the IDE |
| `view_file` | `{AbsolutePath, StartLine, EndLine}` | same |
| `list_dir` | `{DirectoryPath}` | list card |
| `grep_search` | `{Query, SearchDirectory}` | search card (pattern as the summary) |
| `find_by_name` | `{Pattern, SearchPath}` | find card |
| `run_command` | `{CommandLine, Cwd, WaitMsBeforeAsync, toolSummary, NotificationTimeoutSeconds}` | command card (command + summary) |
| `search_web` | `{Query}` | web-search card |
| `read_url_content` | `{Url}` | web-fetch card (URL as the summary) |
| `manage_task` | `{Action: list\|kill\|status\|send_input, TaskId, Input}` | The panel shows live jobs. Chat keeps failures, actions and query receipts when no list is available. |
| `invoke_subagent`, `manage_subagents` | `{Subagents:[{TypeName, Role, Prompt}]}`, conversation ids | subagent rows |

A plain create is recorded as an addition, including when the file is empty.
Undo and diff review validate the current file against the recorded creation
before offering to delete it. `Overwrite` and `Append` leave the previous
content unknown, so the plugin shows the recorded text and refuses Undo.
For `AllowMultiple` edits, the transcript records the replacement but omits
the match locations. Undo refuses those edits because identical replacement
text may already have been present elsewhere in the file.

The plugin remembers which edit operations were reviewed. Later edits to the
same file stay visible, including after reopening the session.
An explicit empty list of reviewed operation keys acknowledges no edits.
Tagged receipts require the session, provider, and reviewed operation keys.
Legacy receipts without origin metadata fall back to the current file's
operations. Applying an unchanged diff records the review without rewriting
the file. An edited proposal can be written only while the reviewed file
still matches the reviewed editor buffer and the disk has not diverged from that
reviewed version.
Discard All captures the listed operations when confirmation opens. New edits
to a listed file require a fresh confirmation, and edits to other files remain
available for review. Single and batch undo replies
echo their request IDs and can settle while settings is open. Partial batch
success only acknowledges operations in the files actually restored. A batch
in a previous chat only blocks actions on files it is still restoring. Receipts
submitted before the session ID arrives can follow that transcript to its
assigned ID. Accepted reviews are persisted at ID assignment even if the chat
clears in the same UI update. Clearing the transcript invalidates anonymous
receipts still in flight. Undo and edited diff proposals require the editor and
disk to agree on the source text before writing. Undo checks its snapshots again
and leaves recreated files intact. A Diff rejection checks the file version
shown when the Diff opened. If the edit records change while an undo
confirmation is open, the user is prompted to review them again. Text reviews
require a complete, unambiguous undo baseline before offering a writable diff.
When multiple locations match a replacement, undo needs a patch that identifies
which locations changed.

A successful `update_steps` call replaces the session checklist. An empty list
clears it, and pending or failed calls leave the previous list in place. The
panel maps `done` to completed and preserves `pending`, `in_progress`,
`skipped`, and `failed` even after the turn settles.

### Background tasks

The [CLI task manager](https://antigravity.google/docs/cli/reference/) tracks
background work such as long commands, timers and recurring jobs.
`manage_task` operates on these jobs. Keep native calls and results paired in
the transcript data. Hide pending checks and successful `list` and `status`
receipts that only repeat the same task IDs and states shown in the live list.
Keep exit codes, extra output and unmatched receipts available in chat. Always
show failed calls, `kill` and `send_input` with action labels. Subagent history
pairs calls with results in the child's own transcript. Leave other providers
and MCP tools with the same names alone.

When ACP reports a terminal `manage_task` without output, check SQLite again
after a short delay and at turn end. Keep the call ID and failure flag so a
delayed explanation appears once under the right action.

The Gemini daemon builds the live list from the conversation database. In agy
1.6.1, a tool step (132) keeps its `task_details` after completion. Include only
running (2) and waiting (9) steps. A waiting schedule is not an error in
history. The panel counts only running jobs as running and shows elapsed time
since the job moved to the background.
TaskDetails fields 1, 4, 7 and 8 supply the ID, description, title and time
moved to the background. Do not forward the log tail or infer execution from
`WaitMsBeforeAsync`. ACP accepts only calls observed by the owning process,
even when the initial database read fails. The daemon combines ACP and print
jobs across working directories for the same session and runtime epoch before
publishing. Reconnects use both identifiers to restore the list.

ACP checks the database and WAL signature while relevant tools or jobs are
active, including between prompts. New commands never postpone a scheduled
check. For late writes after a command or schedule,
it retries empty or failed reads at intervals of 1, 2, 4 and 8 seconds. It
rechecks before the five-minute idle cleanup. A running or waiting job keeps
its ACP process alive. Daemon print mode watches for jobs after a command
finishes even with thinking disabled. On resume it uses the latest user step
and the pre-send snapshot to exclude older work. Until it can identify the
turn boundary it accepts only tool steps observed on the stream. Stream end
removes only that print turn's jobs.

Each changed list travels as a `task_event` with subtype
`gemini_background_tasks_changed`. The window checks the provider, session ID
and runtime epoch. The daemon bridge replays active tasks when the page
reconnects, including an empty list after idle shutdown. The shared panel is read-only
for agy because ACP prompt cancellation targets the foreground request.
A completed job disappears from the panel. The original command stays visible.
History and standalone print without the daemon do not create a live list.

## Runtime Ownership

The plugin does not install or configure the Gemini CLI.

- The user installs the `agy` CLI and authenticates through it.
- The plugin resolves the installed CLI and never writes CLI-owned configuration.
- Conversation storage under the CLI home is CLI-owned: the plugin reads it and
  deletes only whole conversation databases on explicit user request.

## Subscription Quota

Open the chat toolbar’s provider menu and hover over **Antigravity CLI** to
see the remaining quota and local reset times for Gemini, Gemini Argon, and
shared Claude/GPT windows. Moving past the row quickly cancels the request.
Keyboard focus opens the panel immediately. Press Right Arrow to enter the
panel and Left Arrow to return to the provider row. The selected model does
not filter this account-wide view. Missing windows and out-of-range fractions
are omitted. The panel distinguishes an empty window from a nonzero balance
below 1% and hides invalid or past reset times.

The context bar shows the selected model’s billing family and prefers the
five-hour window. It requests a reading when you enter an Antigravity chat and
when a turn finishes. Hidden chats defer their reads. Neither the bar nor the
menu polls on a timer. At a window’s reset time, the webview removes the
expired reading locally without running the CLI.

Quota queries require a stable Antigravity CLI version of **1.5.22 or later**.
This requirement applies only to quota. The bridge checks the launcher version
and runs [`agy usage --json`](https://antigravity.google/docs/cli/commands/usage/)
in the same native or WSL runtime as chat. Both commands use the same executable
and environment, including the usual `GEMINI_BIN`, `GEMINI_PATH` and
`GEMINI_CLI_PATH` overrides. Native Windows discovery also searches
`%LOCALAPPDATA%\agy\bin`. The probe removes `GEMINI_API_KEY` and
`GOOGLE_GEMINI_BASE_URL` from the child environment to query the CLI login.
The plugin never falls back to `--print /usage`, which can start browser
sign-in when silent authentication fails. It does not read Google tokens,
contact quota endpoints directly, or delete the CLI’s logs.

Within one IDE process, requests using the same Node runtime share an
in-flight probe. Successful results retain their original timestamp for up to
two minutes or until the first reset. On failure the bar stops showing the
previous balance.

- If authentication is required, automatic checks pause. Sign in to agy in a
  terminal, then select **Retry** in the quota panel. Opening the panel alone
  cannot clear this pause.
- After a timeout or query failure, the next automatic check must wait 5, 15,
  30, then at most 60 minutes. A successful query clears the delay. Expiration
  alone never starts a process.
- Missing or unsupported launchers and empty results are cached for ten
  minutes. **Retry** bypasses a failure delay unless a launcher mistakenly
  executed a model turn. In that case the ten-minute pause also applies to
  manual retries.

## Compaction

`/compact` needs **no dedicated bridge command** — unlike Codex, whose app-server
takes prompts and therefore needs a separate native compaction RPC. Print mode
expands a leading slash command itself, so the plugin sends the user's text as it
would any other turn. Verified on agy 1.5.21 with the plugin's own argv
(`--input-format stream-json --output-format stream-json`): the CLI logs
`Print mode: expanded slash command "compact" (system)` and runs the compaction as
a real turn. What print mode *refuses* is the interactive-only set (`/clear`,
`/resume`, `/rewind`, the plugin manager) and what it *answers without a turn* is
the read-only report set — `agy -p "/help"` prints exactly `/agents /changelog
/config /credits /effort /help /hooks /model /permissions /plugin /skills /usage`.
`/compact` is in neither list. The feature flag `enable-compact-slash-command`
(default on) gates it in the CLI; the plugin never writes CLI configuration, so a
user who disabled it gets the CLI's own behaviour.

Because a compaction turn ends `SUCCESS` with **no answer text** — the CLI rewrote
the trajectory instead of replying — the bridge must not render it as an empty
reply. Both ends therefore report the CLI's own checkpoint (storage `step_type`
23), never a synthesized summary:

- **Live:** at result time with no text emitted, the bridge reads the newest
  checkpoint written after this turn's user step and emits it as a `[MESSAGE]`
  user-shaped envelope with `isCompactSummary`. The turn then closes normally
  instead of waiting on an empty answer.
- **History:** `GeminiHistoryReader` decodes the same step into the same envelope,
  in step order.
- **Webview:** any message whose `raw.isCompactSummary` is true renders as the
  collapsible compact-summary card (`CompactSummaryBlock`) that Claude and Codex
  already use; the metadata marks it `native` because the CLI wrote it.

Gemini's live marker messages pass through `CodexMessageHandler`. It preserves
checkpoint text verbatim, including quoted command tags, without treating the
summary as a new user instruction or replacing a pending user message.

System notices (`step_type: "system_message"`) are a known member of the print-mode
step vocabulary but have no captured body field yet, so the bridge logs them
instead of rendering text from a guessed key — the compaction card does not depend
on that path.

## CLI Storage Contract

Everything below was pinned against live storage (agy 1.1.22, macOS, verified
2026-09-04). The CLI's internal schema is **not** a stable public contract — treat
this as a snapshot, keep readers defensive, and re-verify after CLI upgrades.

### Directory layout

`~/.gemini/antigravity-cli/`

| Path | Purpose |
| --- | --- |
| `conversations/<uuid>.db` | One SQLite database per conversation, plus `-shm`/`-wal` sidecars while live. |
| `conversation_summaries.db` | Fallback titles (`conversation_id, title, preview`). WAL-state can defeat `mode=ro`; best-effort only. |
| `cache/conversation_metadata.json` | Legacy listing cache. **Not maintained by the current CLI** (stale on real installs — see the staleness note below): entries are trusted only when `conversations/<id>.db` still exists; when nothing survives the filter, listing falls back to scanning the databases. |
| `cache/last_conversations.json` | cwd → latest conversation id; used as a project-scoping fallback. |

### Conversation database schema

Tables include `trajectory_meta`, `steps`, `gen_metadata`, `executor_metadata`,
`parent_references`, `trajectory_metadata_blob`. Only `steps` is read:

```sql
steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER,
      step_payload BLOB, error_details BLOB, ...)
```

`idx` orders the conversation. `step_type` is an **integer enum** (verified across
18 sampled live databases — histogram {14: 21, 15: 167, 132: 140, 101: 18}; the
full live corpus adds types **17/23/90/98 — 331 steps**, of which 23 is the
compaction checkpoint and 17 a retried API failure, both decoded/skipped
deliberately below, and the rest CLI bookkeeping):

| Value | Meaning | Reader behavior |
| --- | --- | --- |
| 14 | user turn | decode user text |
| 15 | agent turn | decode agent text + tool calls |
| 132 | executed tool call | decode call + result |
| 23 | compaction checkpoint | decode `30.5` into the compact-summary card |
| 17 | retried API failure (`error_message`) | skipped on purpose — the live stream does not render it either |
| 101, 90, 98 (and others) | CLI bookkeeping / notices | skipped, one summary log line per load |

`status` is an integer (3 = completed on live data).

### step_payload wire map (live shape)

`step_payload` is a protobuf message. The minimal, live-verified field map:

- **User (14):** top-level field 19 repeated; the content envelope carries the
  prompt text at `19.2`. The first repeated `19` blob is not always the text one —
  the reader iterates and takes the first blob with a non-blank `2`.
- **Agent (15):** top-level field 20 repeated. The live corpus shows exactly ONE
  `20` blob per agent step (22382/22382) — there is no "first blob is a trajectory
  reference" rule (an earlier sample-based reading of this was wrong). The reader
  iterates every repeated `20` and collects text and tool calls across all blobs,
  so a multi-blob payload loses nothing. Each blob carries:
  - `20.3` — agent response text
  - `20.7` — repeated tool-call messages `{1: call id, 2: tool name, 3: args JSON}`
- **Tool (132):**
  - `5.4` — the executed call `{1: id, 2: name, 3: args JSON}` (same id as the
    agent step's `20.7` entry → the reader deduplicates tool_use envelopes by id)
  - `140` — render/result: `140.1` is a repeated key/value list (key `toolSummary`
    at `{1,2}`), `140.2` is the result text (preferred content)
- **Checkpoint (23):** top-level field `30` is the checkpoint record —
  `30.5` is the summary text, wrapped in a `<summary>` element the terminal renders
  as a card (stripped before it reaches the webview, which renders the body as
  Markdown); `30.12` is the step index the checkpoint was taken at and `30.11` the
  previous checkpoint's index (chained compactions). Neither index is surfaced: the
  card's count label counts messages, so reporting step indices there would be a
  different unit wearing the wrong name.
- Top-level field 1 is a varint echo of `step_type` — never a string.

The reader also honours a **flat fixture shape** (fields 1–4 as strings: user
input, agent response, tool name, tool summary; `step_type` as text
`user`/`agent`/`tool`). The fixture shape is the decode-pipeline contract used by
the test suite; the live shape is pinned by
`GeminiHistoryReaderTest#liveIntegerStepTypesAndNestedEnvelopesDecode` so CLI-side
drift fails a test instead of silently emptying real history.

Undecodable payloads and unknown `step_type` values are skipped — with a summary
log line per load. Content is never fabricated.

### Listing cache shape

`cache/conversation_metadata.json`:

```json
{"conversations":{"<uuid>":{
  "summary":{"ID":"<uuid>","Title":"","Preview":"...","NumSteps":345,
             "UpdatedAt":"2026-04-16T10:14:21.956393Z",
             "WorkspaceURIs":["file:///Volumes/dx/dev/blink"],
             "AppDataDir":"antigravity","ProjectID":"<uuid>","AgentName":""},
  "is_internal":false,
  "last_modified_time":"2026-05-20T04:31:59.990808083-04:00"}}}
```

Observed rules (2026-09-04, 84 entries): `AppDataDir` varies (`antigravity`,
`antigravity-cli`) — **never filter on it**; `is_internal` is false on every
observed entry — skipped defensively when true; exactly one entry lacked
`WorkspaceURIs` (handled: project-scoped listing skips it, unless
`last_conversations.json` claims it for the current cwd).

**Staleness (2026-09-04 live check):** the cache is **not maintained by the
current CLI**. On a real install (agy 1.1.22) all 84 cache entries were ~3.5
months stale — 0 had a backing `conversations/<id>.db` — while 500 real
conversations existed only on disk and were absent from the cache. The reader
therefore lists cache entries only when their database still exists (whitelist-
checked id first) and falls back to the database scan when nothing survives.
`conversation_summaries.db` is equally stale and stays best-effort: a title
source only, never a listing source.

`cache/last_conversations.json`: `{ "<abs cwd>": "<latest conversation uuid>" }`.

## History Round-Trip Mapping

| Operation | Mechanism |
| --- | --- |
| List | Cache first, filtered to entries whose `conversations/<id>.db` still exists (skip `is_internal`, non-object summaries, blank or whitelist-violating ids — the whitelist runs before any path is built); when no entry survives, scan `conversations/*.db` mtimes with titles from `conversation_summaries.db` (best-effort). Shared `{success, sessions[], sessionCount, total}` envelope. |
| Project scope | `WorkspaceURIs` matched via `HistoryPathMatcher` (exact, `/tmp`↔`/private/tmp`, parent/child); `last_conversations.json` ids count as matches. |
| Load | Whitelist `^[A-Za-z0-9._-]+$` → open the db read-only (`?mode=ro` + `PRAGMA query_only`; temp copy of db+sidecars when a live WAL defeats ro) → decode steps in `idx` order → Claude-compatible envelopes (`user`/`assistant` with `text`/`tool_use`/`tool_result` blocks, plus a `user` envelope carrying `isCompactSummary` for each compaction checkpoint). |
| Export | Same envelope list through the shared `HistoryExportService` → `{sessionId, title, provider, messages}` download. |
| Delete | Whitelist + bounds check → remove `<id>.db` **and** its `-shm`/`-wal` sidecars; nothing else is pruned (CLI-owned caches stay untouched). |

## Manual Smoke Test

1. Run two real agy turns from a project directory.
2. Open history with provider `gemini` — both sessions listed, project-scoped.
3. Load each — content restored intact into the chat view.
4. Export — the downloaded JSON opens and carries the messages.
5. Delete — entry gone from the UI and `<uuid>.db` (+ sidecars) gone from
   `conversations/`; sibling conversations untouched.

## Stability Caveats

- The protobuf field map is reverse-engineered from live payloads; an agy upgrade
  can shift field numbers. The reader fails toward empty lists and log lines, and
  the live-shape test is the drift alarm.
- The metadata cache is a legacy artifact the current CLI does not refresh — expect
  it to go stale; the db-existence filter plus the scan fallback are what keeps the
  listing honest.
- `conversation_summaries.db` may be unreadable while the CLI holds it open; the
  reader treats it as best-effort and falls back to id-as-title.
- Reads never block the CLI: read-only URLs, temp-copy fallback (its temp directory
  is removed on success and on failure alike), deletes limited to whole conversation
  files.

## Related Docs

- [OpenCode Integration Quickstart (template)](../opencode/OPENCODE-INTEGRATION-QUICKSTART.md)
- [Streaming Event Logs](../opencode/STREAMING-EVENT-LOGS.md) — gemini's live-CLI
  NDJSON fixtures live in `ai-bridge/services/gemini/fixtures/` (see its
  Gemini-Specific Notes for the replay convention)
- `src/main/java/com/github/claudecodegui/provider/gemini/GeminiHistoryReader.java`
- `src/test/java/com/github/claudecodegui/provider/gemini/GeminiHistoryReaderTest.java`
