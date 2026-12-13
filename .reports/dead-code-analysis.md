# Chat cleanup review

Compared with `98ca9a36c`, the first pass removed 451 net production lines
(357 WebView and 94 Java). Tests and this report are excluded from that count.

## Removed or consolidated

| Area | Evidence and behavior preserved |
| --- | --- |
| Streaming callbacks | The only production writes to `useBackendStreamingRenderRef` set it to false. Six timer cases used the dormant branch because their assistant lookup always returned -1. They now use the index recorded on stream start. Native Codex snapshots still take their own route. |
| Streaming blocks | Text and thinking now share one prefix check. Only text can resume after a trailing tool. Thinking retains the legacy text fallback. Live updates and finalization use the same nested-first block lookup in `messageSync.ts`. |
| Codex history | The hidden-name set was empty and two private history filters had no callers. Tool calls and results share message construction while preserving roles, IDs, missing input, error flags and timestamps. |
| WebView imports | Six re-export files had no consumers outside the group. The only internal edge was from `mcp/index.ts` to `mcp/hooks/index.ts`. Direct imports of the underlying modules are unchanged. |

The removed re-export files were `index.ts` under `webview/src/{constants,hooks/windowCallbacks,components/ChatInputBox/utils,components/mcp,components/mcp/hooks,components/skills}`.
The removed Java method `CodexMessageConverter.isHiddenHistoryToolName` was
public. No plugin extension or other repository caller relies on it. An external
binary calling this implementation method directly would need an update.

## Findings retained

- **Entry points.** Knip 6.45.1 reported nine candidate files before cleanup
  and three afterward. `tt-preview.html` loads `src/tt-preview.tsx` explicitly.
  The other two are the vendored TokenTracker toast component and its manager.
  Keep these with the dashboard until reviewing the upstream bundle.
- **Exports.** The initial Knip scan flagged 1,135 value exports, including
  874 icon exports. TypeScript import resolution, repository search and
  ts-prune 0.10.3 were used to inspect candidates. Exports used through
  re-exports, generated registries or tests need individual review.
- **Dependencies.** Depcheck 1.4.7 reported no unused runtime packages.
  The dashboard stylesheet imports Tailwind directly. The possible redundant
  DOMPurify type dependency was left for a separate dependency review.

## Verification

A local differential check compared the old and new streaming hook with
67,224 synthetic inputs. It enumerated sequences of zero through four blocks
from seven text, thinking and tool variants, six pairs of delta buffers, flat
and nested payloads, with and without a block reset. Output and retained block
and array identities matched. The permanent regression tests cover divergent
suffixes, legacy thinking fields, nested payloads and tool boundaries.

| Check | Result |
| --- | --- |
| WebView unit tests and packaging script tests | 3,946 Vitest and 3 Node tests passed |
| TypeScript and Vite | Application and test type checks passed. Production build succeeded with chunk size warnings. |
| Coverage | 88.97% line coverage across eight edited WebView modules. All 59 added executable lines in those modules ran. |
| Gradle tests and Checkstyle | 3,474 passed and 35 skipped. Main Checkstyle passed. |
| Chat and queue browser checks | 140 passed across four viewports. Eight cases needed local private fixtures and were skipped. |
| [Production chat benchmark](../docs/testing/chat-performance.md) | One smoke run preserved all 24 ordered parts for Claude and Codex at both history sizes. A single run cannot establish a performance change. |

## Second pass — rendering and history restoration

Compared with `929c96c08`, the second pass removed 864 net production lines
(472 WebView and 392 Java). The count includes the new shared Java builder
and excludes tests and this report.

| Area | Change and checks |
| --- | --- |
| History readers | Gemini, Kimi, MiniMax, OMP, OpenCode and Pi share the single-block constructors in `HistoryMessages`. Provider-specific parsing, Gemini multi-block messages, missing UUIDs and error flags retain their previous behavior. The serialized results matched for 200 old and new input pairs. |
| Tool rendering | Adjacent tool runs share grouping and rendering logic. A single search now looks up its result once. A differential check of 66,430 sequences of up to five blocks across nine variants preserved groups, offsets and block identities. |
| Compact messages | Four exported helpers had only test callers. Removed `isCompactStdoutMessage`, `isCompactRelatedMessage`, `buildCompactNotification` and `extractCompactItems` along with their 15 direct tests. New tests exercise the live command, visibility and rendering paths, including saved notifications and the fallback for malformed summary text. The old and new implementations agreed on 29,580 synthetic cases covering five message helpers. |
| History pagination | A shared session ID let events from another provider reset the loader or replace the transcript. Three list tests and four bridge tests reproduced the problem before the fix. The list now listens to the active provider. Completion, timeout and error handling check ownership. A matching, accepted transition token still allows an IDE-initiated Codex restore before provider state arrives. |

Knip found the same three retained files described above and no unresolved
imports before or after this pass. No dependencies changed.

### Second pass verification

| Check | Result |
| --- | --- |
| WebView unit tests and packaging script tests | 3,951 Vitest and 3 Node tests passed. Tests include switching providers between a prepend and its scheduled scroll adjustment. |
| TypeScript and Vite | Both type checks and the production build passed. Vite still reports large chunks. |
| Coverage | The five edited WebView runtime modules reached 87.79% line coverage. All 160 added executable lines ran. |
| Gradle tests and Checkstyle | 3,476 passed and 35 skipped. Main Checkstyle passed. |
| Chat and queue browser checks | 140 passed. Two private history fixtures were unavailable, leaving eight cases skipped across four viewports. |
| [Production chat benchmark](../docs/testing/chat-performance.md) | Five rounds per provider and history size preserved all 24 ordered updates for Claude and Codex at 100 and 1,000 turns. This check validates output integrity only. |
