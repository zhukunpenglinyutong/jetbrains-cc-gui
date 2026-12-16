# Built-in usage tracking: dashboard contract (P0)

This document is the shared spec for replacing `tokentracker-cli` with usage tracking built into CC GUI ([#2188](https://github.com/zhukunpenglinyutong/jetbrains-cc-gui/issues/2188)). It describes what the vendored usage dashboard (`webview/src/components/UsageStatistics/tokentracker-dashboard/`) sends and which response fields it reads. Every backend that serves the dashboard must meet it: today's `tokentracker serve` and the later in-process Java backend (part P4).

The machine-readable form is [`src/test/resources/usage/contract.json`](../../src/test/resources/usage/contract.json). The test `webview/scripts/usage-contract.test.mjs` checks that every field below is listed there and that this document names it.

## Scope

- Only fields that the vendored hooks (`hooks/`), pages (`pages/`), UI (`ui/`) and the libraries they call (`lib/`) read are required. A backend may return more.
- Field types:
  - `numeric`: a finite JSON number, or a string of decimal digits. The dashboard reads values with `Number()` or `toFiniteNumber()`, and tokentracker returns some counts and all costs as strings.
  - `date` is `YYYY-MM-DD`, `month` is `YYYY-MM`, `hour` is `YYYY-MM-DDTHH:MM:SS`. All three are in the requested time zone.
  - A `?` suffix marks a field the dashboard reads only when present.
- Values that are not asserted by the contract test: `conversation_count` and every `*_cost_usd` field. Both are required to exist with the right type. Cost belongs to part P3. How to count conversations is an open question (see below).

## Token rule

For each Claude assistant transcript entry with a `message.usage` object:

| Response field | Transcript field |
| --- | --- |
| `input_tokens` | `usage.input_tokens` |
| `output_tokens` | `usage.output_tokens` |
| `cache_creation_input_tokens` | `usage.cache_creation_input_tokens` |
| `cached_input_tokens` | `usage.cache_read_input_tokens` |
| `reasoning_output_tokens` | 0 for Claude |
| `total_tokens` | input + output + cache creation + cache read |
| `billable_total_tokens` | equal to `total_tokens` for Claude |

- Each message is counted once, keyed by `message.id` plus `requestId`. This covers:
  - several streamed lines of one message in a transcript;
  - a copied or forked session that repeats earlier messages (the copies carry `forkedFrom` and new `uuid` / `sessionId` values, but keep `message.id` and `requestId`);
  - a subagent transcript under `<session>/subagents/`;
  - the same message in two Claude config directories (for example a work profile).
- Lines without usage, and lines whose four usage fields are all 0, add nothing.
- A message is placed in time by its `timestamp`, converted to the requested time zone. Day, hour and month buckets follow that local time.
- A message belongs to the model in `message.model` and to the project of the transcript's `cwd`.

## Time zone and clock

- The dashboard sends `tz` (an IANA name) and `tz_offset_minutes` (the current offset, an integer). `tz` wins when both are valid. `tz_offset_minutes` is the fallback when `tz` is missing or unknown.
- Rolling windows and the heatmap end on the current local day ("today"). The contract fixes "now" at `2026-03-20T12:00:00Z` (`contract.json` `now`), so a backend under test must take its clock from the test harness.

## Endpoints

All usage endpoints are `GET /functions/<slug>` with a query string. Empty parameters are left out (`lib/api.ts` `fetchLocalJson`). The parameter lists below are what the vendored hooks send; `lib/api.ts` also accepts `source`, `model` and `device_id`, but no vendored hook passes them, and tokentracker 1.5.4 ignores them on these endpoints.

### `/api/local-auth`

`GET /api/local-auth`, no parameters. Read by `lib/local-api-auth.ts`.

| Field | Type |
| --- | --- |
| `token` | string, not empty |

The dashboard sends the token as the `x-tokentracker-local-auth` header on `tokentracker-local-sync`. On 401 or 403 it drops the cached token, fetches a new one and retries once. A built-in backend may return a constant token.

### `tokentracker-local-sync`

`POST /functions/tokentracker-local-sync` with header `x-tokentracker-local-auth` and a JSON body (`triggerLocalSync` in `lib/api.ts`):

| Body | Sent by |
| --- | --- |
| `{}` | the manual refresh button (`pages/useDashboardSync.js`) |
| `{"auto": true, "background": true, "allLocalSources": true}` | the first load of the dashboard |
| `{"auto": true}`, `{"auto": true, "background": true}` | accepted by `lib/api.ts`, not sent by the vendored pages |
| `{"drain": true}` | accepted by `lib/api.ts`, not sent by the vendored pages (tokentracker uses it for a cloud upload) |

| Field | Type |
| --- | --- |
| `ok` | boolean; `false` makes the dashboard throw with `error` or `message` |

The response should come back once the scan the request started has finished, because the dashboard refreshes every panel right after it.

### `tokentracker-usage-summary`

Parameters: `from`, `to`, `tz`, `tz_offset_minutes`, `rolling=1` (`hooks/use-usage-data.ts`). Totals cover local days from `from` to `to`, both included.

| Field | Type | Read by |
| --- | --- | --- |
| `totals` | object | `hooks/use-usage-data.ts` |
| `totals.total_tokens` | numeric | `pages/useDashboardSummary.js` (fallback when billable is 0) |
| `totals.billable_total_tokens` | numeric | `pages/useDashboardSummary.js` |
| `totals.total_cost_usd` | numeric | `pages/useDashboardSummary.js` |
| `totals.conversation_count` | numeric | `pages/useDashboardSummary.js`, `ui/dashboard/components/StatsPanel.jsx` |
| `rolling` | object | `hooks/use-usage-data.ts` |
| `rolling.last_7d.totals.billable_total_tokens` | numeric | `StatsPanel.jsx` |
| `rolling.last_30d.totals.billable_total_tokens` | numeric | `StatsPanel.jsx` |
| `rolling.last_30d.avg_per_active_day` | numeric | `StatsPanel.jsx` |

- `last_7d` and `last_30d` are the 7 and 30 local days ending today, both included, independent of `from` and `to`.
- `avg_per_active_day` is the `last_30d` billable total divided by the number of days in that window with usage, rounded to the nearest integer.

### `tokentracker-usage-daily`

Parameters: `from`, `to`, `tz`, `tz_offset_minutes` (`hooks/use-usage-data.ts`, `hooks/use-trend-data.ts`, `hooks/use-activity-heatmap.ts` fallback). One row per local day with usage; the dashboard fills the gaps.

| Field | Type |
| --- | --- |
| `from` | date? (`use-trend-data.ts` falls back to the request) |
| `to` | date? |
| `data` | array |
| `data[].day` | date |
| `data[].total_tokens` | numeric |
| `data[].billable_total_tokens` | numeric |
| `data[].input_tokens` | numeric |
| `data[].output_tokens` | numeric |
| `data[].cached_input_tokens` | numeric |
| `data[].cache_creation_input_tokens` | numeric |
| `data[].reasoning_output_tokens` | numeric |
| `data[].conversation_count` | numeric |
| `data[].total_cost_usd` | numeric? (trend tooltip) |
| `data[].models` | object? mapping model name to total tokens (trend bar segments, heatmap tooltip) |

### `tokentracker-usage-hourly`

Parameters: `day`, `tz`, `tz_offset_minutes` (`hooks/use-trend-data.ts`, period "day"). One row per local hour of `day` with usage. The dashboard also accepts half-hour rows (`HH:30:00`).

| Field | Type |
| --- | --- |
| `day` | date? |
| `data` | array |
| `data[].hour` | hour |
| `data[].total_tokens` | numeric |
| `data[].billable_total_tokens` | numeric |
| `data[].input_tokens` | numeric |
| `data[].output_tokens` | numeric |
| `data[].cached_input_tokens` | numeric |
| `data[].cache_creation_input_tokens` | numeric |
| `data[].reasoning_output_tokens` | numeric |
| `data[].conversation_count` | numeric |
| `data[].total_cost_usd` | numeric? |
| `data[].models` | object? |

### `tokentracker-usage-monthly`

Parameters: `months=24`, `to`, `tz`, `tz_offset_minutes` (`hooks/use-trend-data.ts`, period "total"). One row per local month with usage, up to `to`.

| Field | Type |
| --- | --- |
| `from` | string? |
| `to` | date? |
| `data` | array |
| `data[].month` | month |
| `data[].total_tokens` | numeric |
| `data[].billable_total_tokens` | numeric |
| `data[].input_tokens` | numeric |
| `data[].output_tokens` | numeric |
| `data[].cached_input_tokens` | numeric |
| `data[].cache_creation_input_tokens` | numeric |
| `data[].reasoning_output_tokens` | numeric |
| `data[].conversation_count` | numeric |
| `data[].total_cost_usd` | numeric? |
| `data[].models` | object? |

tokentracker 1.5.4 ignores `months` and returns every month up to `to`. The dashboard trims leading empty months itself (`lib/details.ts`).

### `tokentracker-usage-heatmap`

Parameters: `weeks=52`, `to`, `week_starts_on` (`sun` by default), `tz`, `tz_offset_minutes` (`hooks/use-activity-heatmap.ts`).

| Field | Type |
| --- | --- |
| `to` | date |
| `active_days` | numeric, days with usage in the window |
| `weeks` | array of weeks |
| `weeks[]` | array of up to 7 cells |
| `weeks[][]` | object, or null for a padding cell |
| `weeks[][].day` | date |
| `weeks[][].total_tokens` | numeric |
| `weeks[][].billable_total_tokens` | numeric |
| `weeks[][].level` | numeric, 0 to 4; 0 for a day without usage |
| `weeks[][].models` | object or null? |

- The UI rebuilds the grid from the cells (`ui/dashboard/components/activityHeatmapScale.js`), so week alignment is not part of the contract.
- When no cell has a numeric `level`, `use-activity-heatmap.ts` builds the levels on the client.
- tokentracker 1.5.4 ends the window on today and ignores the `to` parameter; the dashboard sends today as `to`.

### `tokentracker-usage-model-breakdown`

Parameters: `from`, `to`, `tz`, `tz_offset_minutes` (`hooks/use-usage-model-breakdown.ts`). Read by `lib/model-breakdown.ts`.

| Field | Type |
| --- | --- |
| `sources` | array, one entry per source (`claude`, later `codex` and others) |
| `sources[].source` | string |
| `sources[].totals.total_tokens` | numeric |
| `sources[].totals.billable_total_tokens` | numeric |
| `sources[].totals.total_cost_usd` | numeric |
| `sources[].totals.input_tokens` | numeric |
| `sources[].totals.cached_input_tokens` | numeric |
| `sources[].totals.cache_creation_input_tokens` | numeric |
| `sources[].models` | array |
| `sources[].models[].model` | string |
| `sources[].models[].model_id` | string |
| `sources[].models[].totals.total_tokens` | numeric |
| `sources[].models[].totals.billable_total_tokens` | numeric |
| `sources[].models[].totals.total_cost_usd` | numeric |

Models whose total is 0 are hidden by the dashboard; the contract does not allow a model row with tokens that the token rule does not count.

### `tokentracker-project-usage-summary`

Parameters: `from`, `to`, `tz`, `tz_offset_minutes`, `limit=10` (`hooks/use-project-usage-summary.ts`). Read by `ui/dashboard/components/DataDetails.jsx`.

| Field | Type |
| --- | --- |
| `entries` | array, sorted by tokens, at most `limit` entries |
| `entries[].project_key` | string; shown split as `owner/repo` and passed back to `tokentracker-project-usage-detail` |
| `entries[].project_ref` | string; a repository URL used for the owner avatar, or empty |
| `entries[].total_tokens` | numeric |
| `entries[].billable_total_tokens` | numeric |
| `entries[].sources` | array |
| `entries[].sources[].source` | string |

tokentracker derives `project_key` from the `origin` remote of the git repository that contains the transcript's `cwd` (for example `fixture-org/alpha`). How the built-in backend derives the key is decided in part P1; the contract test asks each backend for its key of each fixture project.

### `tokentracker-project-usage-detail`

Parameters: `project_key`, `tz`, `tz_offset_minutes`, `from`, `to` (`hooks/use-project-usage-detail.ts`). Read by `ui/dashboard/components/useProjectDetailDerived.js` and `ProjectDetailContent.jsx`.

| Field | Type |
| --- | --- |
| `from` | date |
| `to` | date |
| `totals.total_tokens` | numeric |
| `totals.billable_total_tokens` | numeric |
| `totals.input_tokens` | numeric |
| `totals.output_tokens` | numeric |
| `totals.cached_input_tokens` | numeric |
| `totals.cache_creation_input_tokens` | numeric |
| `totals.reasoning_output_tokens` | numeric |
| `days_active` | numeric, local days in range with usage in this project |
| `range_total_tokens` | numeric, all projects in the same range (for the share) |
| `daily` | array |
| `daily[].day` | date |
| `daily[].total_tokens` | numeric |
| `daily[].billable_total_tokens` | numeric |
| `daily[].models` | object? mapping source to tokens (chart colours) |
| `sources` | array |
| `sources[].source` | string |
| `sources[].total_tokens` | numeric |
| `sources[].conversation_count` | numeric |
| `sources[].days_active` | numeric |

### `tokentracker-user-status`

No parameters (`pages/useDashboardIdentity.js`). Any JSON object is accepted. Only the optional plan badges are read:

| Field | Type |
| --- | --- |
| `subscriptions` | object? |
| `subscriptions.items` | array? |
| `subscriptions.items[].tool` | string? |
| `subscriptions.items[].plan_type` | string? (or `planType`) |
| `subscriptions.items[].provider` | string? |
| `subscriptions.items[].product` | string? |
| `subscriptions.items[].rate_limit_tier` | string? (or `rateLimitTier`) |

A built-in backend can return `{}`.

## Fixtures

The corpus is in [`src/test/resources/usage/corpus/`](../../src/test/resources/usage/corpus/), so both the node test and later Java tests can read it. It is synthetic, uses fixed dates in February and March 2026, and contains no real user data. [`src/test/resources/usage/README.md`](../../src/test/resources/usage/README.md) lists every message and the hand-computed totals.

| File | Covers |
| --- | --- |
| `claude/projects/-fixture-workspace-alpha/1111….jsonl` | a message streamed as two lines; a line with all-zero usage (`<synthetic>`); an assistant line without usage; a system line; a message after 18:30 UTC that falls on the next day in Asia/Kolkata |
| `claude/projects/-fixture-workspace-alpha/1111…/subagents/agent-a1b2c3d4.jsonl` | a subagent transcript with a second model |
| `claude/projects/-fixture-workspace-alpha/2222….jsonl` | a fork that repeats two earlier messages and adds one |
| `claude/projects/-fixture-workspace-beta/3333….jsonl` | a second project; a model change within a session; a message streamed as three lines; a message on 28 February that falls on 1 March in Asia/Kolkata |
| `claude-work/projects/-fixture-workspace-beta/4444….jsonl` | a second config directory (work profile) with one message of its own and one message shared with the default profile |

The streamed duplicates carry identical usage. Which line wins when they differ is open question 1 below.

## Contract test

`contract.json` holds:

- `now`, the fixed clock;
- `corpus`, the config directories and the fixture projects;
- `ledger`, every counted message with its four token fields (P1 can test its parser against it);
- `fields`, the required fields per endpoint, as above;
- `cases`, the requests the dashboard makes, each with hand-computed expectations.

An expectation is either a value at a path, or a set of rows: every row with a positive measure must be listed, and every listed row must match. Expected values come from the token rule, never from a backend's output.

Run it:

- `npm --prefix webview test` runs the spec checks and replays the committed goldens (no network, no install).
- `npm --prefix webview run test:tokentracker` installs the `tokentracker-cli` version pinned in `TokenTrackerHandler.java` (`TT_CLI_PACKAGE`, today 1.5.4) into a temporary prefix, serves the corpus with an isolated home, and checks every case against the contract and against the goldens. `TOKENTRACKER_PACKAGE=tokentracker-cli@<version>` runs another version without the golden comparison.
- `node webview/scripts/usage-contract/capture-goldens.mjs` captures the goldens again. It writes nothing unless every case meets the contract, so data leaking in from the host fails the capture.

### Backend adapter

A backend is an object with:

| Member | Meaning |
| --- | --- |
| `start({ contract, corpusDir })` | load the corpus (`contract.corpus.roots`) with the clock set to `contract.now` |
| `request({ method, path, query, headers, body })` | serve one dashboard request; returns `{ status, body }` with the parsed JSON body |
| `projectKey(name)` | the backend's `project_key` for a fixture project (`alpha`, `beta`) |
| `stop()` | release everything |

Adapters today:

- `webview/scripts/usage-contract/goldens.mjs` replays the goldens in `src/test/resources/usage/goldens/tokentracker-1.5.4/`. A spec check fails when the pin changes and no goldens exist for the new version.
- `webview/scripts/usage-contract/backends/tokentracker.mjs` runs `tokentracker serve`.

The in-process Java backend (P4) is not HTTP. The planned dispatcher `UsageQueryService.handle(method, path, query, body)` has the same shape as `request`, so P4 adds a JUnit runner that reads `contract.json` and the corpus from the test classpath (`usage/contract.json`, `usage/corpus/`) and applies the same field and expectation checks.

### How the tokentracker adapter isolates the run

- `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and the temp variables point into a temporary folder; only `PATH` and the Windows system variables are passed through.
- `TOKENTRACKER_WSL_MODE=native-only` stops it from reading WSL distro sessions (`src/lib/wsl-probe.js`); without it, it reads `\\wsl$\<distro>\home\<user>\.claude` even with an isolated `HOME`.
- `TOKENTRACKER_NO_TELEMETRY=1`.
- A `--require` preload shifts `Date` to `contract.now`, so rolling windows and the heatmap are stable.
- The work profile is added through `scanRoots.claude` in `~/.tokentracker/tracker/config.json`, which is how the plugin's `TokenTrackerScanRoots` adds it.
- Each fixture project gets a folder with a `.git/config` that names its `origin` remote, and the transcripts' `cwd` values are rewritten to those folders, because tokentracker attributes projects only through a git remote.
- The corpus is added after tokentracker's first sync. Its first sync on a fresh home runs a one-time "Claude ground-truth repair" (`claudeGroundTruthRepair_2026_05_v4` in `src/commands/sync.js`) that deletes every Claude project row; history that exists when tokentracker is first run never gets project attribution. Adding the corpus afterwards models sessions that arrive after installation.
- It still makes network requests of its own (LiteLLM prices from `raw.githubusercontent.com`), so costs are compared only by type.

### Goldens

The goldens are the 1.5.4 responses for every case. Before they are stored, volatile values are replaced: the auth token, `generated_at`, `created_at`, `as_of`, `next_allowed_at`, and every `local-sync` field except `ok`. When a live run is compared with them, costs, `pricing` and `cost_source` are masked as well, because they depend on the price list tokentracker downloads.

## Findings in tokentracker 1.5.4

Checked against the token rule with the corpus above. Token totals, days, hours, months, models, rolling windows, the heatmap and both time zones agree with the hand-computed values. Differences:

1. A fresh install drops project attribution for all Claude history that exists at its first sync (see above).
2. The heatmap ignores `to` and the monthly endpoint ignores `months`.
3. `source`, `model` and `device_id` (other than offline `local:` snapshots) are ignored by the usage endpoints.
4. A line without `requestId` is de-duplicated by the bare `message.id`. The corpus avoids these cases because the rule above does not decide them (open question 2).
5. Lines with `entrypoint: "sdk-ts"` and `userType: "external"`, which Claude Agent SDK apps write, are skipped entirely (`isOmOClaudeSdkMirror`, tokentracker #726): OmO counts those turns under its own source. CC GUI is not affected, because the ai-bridge sets `CLAUDE_CODE_ENTRYPOINT=cli`. The corpus uses `cli` throughout (open question 5).

## Open questions

1. **Streamed duplicates.** Claude writes several lines per message. If their usage ever differs (for example a growing `output_tokens`), should the first or the last line win? The fixtures keep usage identical so P0 does not decide it. P1 decides it from real transcripts.
2. **Bare `message.id`.** Should a line with a known `message.id` but a different or missing `requestId` count as the same message? tokentracker 1.5.4 says yes when `requestId` is missing.
3. **Conversations.** tokentracker counts user lines with text content in main sessions (not subagents) and follows `forkedFrom` so that forked copies are not counted again. Should the built-in backend use the same rule? `conversation_count` is required but not asserted until this is decided.
4. **Profiles.** The work profile is merged into the `claude` source here, as tokentracker does by default. Whether profiles become separate sources (`claude@work`) or a filter is decided in P6.
5. **Agent SDK transcripts.** Should lines with `entrypoint: "sdk-ts"` count? Yes while OmO is not supported; once OmO is added, its turns would be counted twice (once from OmO, once from the transcript copy). Decide in P1 and in the OmO part.
