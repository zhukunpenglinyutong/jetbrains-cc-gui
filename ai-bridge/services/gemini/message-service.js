/**
 * Gemini CLI message service.
 *
 * Spawns local `agy` headless print mode with stream-json event output and maps
 * the NDJSON event stream onto the shared bridge marker protocol (same markers
 * as Grok/Kimi/OpenCode/PI/OMP).
 *
 * CLI:
 *   agy --input-format stream-json --output-format stream-json
 *       --print-timeout 8760h [--conversation <id>] [--model <slug>]
 *       [<posture flags>]
 *   stdin: one NDJSON user message line carrying the prompt
 *   (buildGeminiStdinPayload). The prompt NEVER rides argv — a multi-line
 *   argument value cannot survive the cmd.exe wrapper resolveCliSpawn uses
 *   for `.cmd` shims on Windows (cmd terminates the command at the first
 *   line feed). Requires agy >= 1.1.15 (`--input-format`); the output event
 *   protocol is identical to the `-p` print mode.
 *
 * `--print-timeout` bounds the TOTAL wait for the print-mode response (live
 * probe: `--print-timeout 1s` aborts a turn that would have finished in ~6s
 * with `result.status:"ERROR"`, `error:"timeout waiting for response"`).
 * The CLI default (5m0s) would kill long build turns mid-flight, so we pass
 * an effectively unbounded 8760h and rely on the plugin's own watchdogs.
 *
 * Stream events (NDJSON, live-verified agy 1.1.24 — see fixtures/*.jsonl):
 *   { "event":"init", "conversation_id":"...", "init":{ "cwd", "tools":[], "permission_mode" } }
 *   { "event":"step_update", "step_update":{ "step_type":"user_input"|"agent_response"|"tool"|"error_message"|"system_message", "state":"DONE"|"ACTIVE"|"ERROR", ... } }
 *   { "event":"step_update", "step_update":{ "step_type":"agent_response", "text_delta":"..." } }
 *   { "event":"step_update", "step_update":{ "step_type":"tool", "state":"ACTIVE", "tool_name":"...", "tool_info":{ "name", "parameters":{} } } }
 *   { "event":"step_update", "step_update":{ "step_type":"tool", "state":"DONE", "tool_name":"...", "tool_info":{ "name", "parameters":{}, "output":"..." } } }
 *   { "event":"step_update", "step_update":{ "step_type":"tool", "state":"ERROR", "tool_name":"...", "tool_info":{ "name", "parameters":{}, "error":{ "type":"TOOL_ERROR", "message":"..." } } } }
 *   { "event":"result", "result":{ "status":"SUCCESS"|"ERROR", "conversation_id", "response", "error", "duration_seconds", "num_turns", "usage":{} } }
 *
 * Exit code is NOT authoritative: live captures produced 0 (success), 1
 * (timeout / quota ERROR) and 2 (print-mode slash command). The `result`
 * payload status is the source of truth.
 *
 * Thinking summaries are not on the print stream (agy 1.4): `thinking_tokens`
 * is only a count, and a step_update arrives after the narration is already
 * finished. The plugin Thinking flag arrives as stdin `thinking` (missing or
 * null means on, the same default as MarkerCliBridge). When it is on, the
 * conversation DB is polled on a short interval for the whole turn, and again
 * as agent/tool/error steps update, so field 20.3 can reach the Thinking
 * window while the model is still writing it. A summary that grows in place
 * emits only the new suffix. A stream `thinking_delta` is an incremental
 * piece; a stream `thinking` string is a snapshot and only its new suffix is
 * emitted. Field 20.3 is never answer text. agy has no `--thinking` flag, so
 * none is added to argv.
 *
 * Workspace: `cwd` is the workspace the turn runs in — already clamped
 * to the project base by Java's `guardWorkingDirectory`. `requestedCwd` (a
 * sendMessage option, forwarded by MarkerCliBridge in the stdin JSON) is what
 * the user asked for BEFORE that clamp. When the two differ, a visible notice
 * is emitted as the leading content delta — substitution must never be silent.
 * Callers that don't pass `requestedCwd` compare `cwd` directly.
 *
 * Attachments: images are materialized to temp files and referenced as
 * `[Image #N: path]`. Every rejected attachment (explicit non-image, over the
 * shared 2 MB per-image cap, missing/undecodable data) produces a visible
 * `[Notice] Attachment not delivered: "<name>" (<reason>).` leading content
 * delta — one per rejection, never a silent drop. The English reason set is
 * closed and matched verbatim by the webview for localization.
 */

import { execFileSync } from 'node:child_process';
import fs from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { resolveGeminiCliPath, enrichPathWithBinDirs, commonCliBinDirs } from '../../utils/cli-path.js';
import { killChildTree, runCliStreaming } from '../../utils/cli-spawn.js';
import { GeminiPermissionMapper } from './permission-mapper.js';
import { verifyAgyBinary } from './agy-binary-verifier.js';
import { applyAgyNoAutoUpdate } from './agy-env.js';
import {
  beginStream,
  emitJsonStringMarker,
  emitMessageMarker,
  emitSendError,
  emitSessionId,
  emitToolResultMessage,
  emitToolUseMessage,
  emitUsage,
  endStream,
  normalizeSessionId,
  rejectInvalidResume,
} from '../../utils/marker-protocol.js';
import {
  getRealHomeDir,
  isBridgeDirectory,
  isTempDirectory,
  normalizePathForComparison,
  selectWorkingDirectory,
} from '../../utils/path-utils.js';
import {
  GROK_MAX_IMAGE_BYTES,
  buildReadPathPromptWithImages,
  cleanupMaterializedImagePaths,
  estimateBase64DecodedBytes,
  materializeImageAttachments,
  parseAttachmentData,
  resolveImageMimeType,
} from '../../utils/cli-image-input.js';
import { reformatFileLineReferences } from '../../utils/file-line-references.js';
import { createStepUsageTracker } from './step-usage.js';
import {
  agentDisplayText,
  agentThinkingSummaries,
  checkpointSummaryText,
  checkpointTimestampMs,
  decodeBackgroundTask,
  extractStepToolCalls,
  extractStepToolResultText,
  readStoredAgentUsageFields,
} from './stored-step-decoder.js';
import { withConversationSnapshot } from './conversation-snapshot.js';

export {
  agentDisplayText,
  agentStepUsage,
  agentThinkingSummaries,
  checkpointSummaryText,
  extractStepToolCalls,
  extractStepToolResultText,
  extractToolCallFromBlob,
} from './stored-step-decoder.js';
export { hasDisplayableGeminiUsage, mapGeminiUsageToCanonical } from './step-usage.js';
export { _resetSqliteCache, resetSqliteCache, copyBoundedFileSync } from './conversation-snapshot.js';

function logDebug(...args) {
  console.error('[DEBUG][Gemini]', ...args);
}

// step_update.step_type vocabulary recorded from the live CLI (agy 1.1.24,
// see fixtures/*.jsonl; `system_message` added from the print-mode step-type
// map in the 1.5.x binary, where it sits beside `agent_response`). Unknown
// values are logged and skipped.
const KNOWN_STEP_TYPES = new Set([
  'user_input',
  'agent_response',
  'tool',
  'error_message',
  'system_message',
]);

// steps.step_type 23 is the CHECKPOINT the CLI writes when it compacts the
// conversation; the summary rides on payload field 30.5.
const CHECKPOINT_STEP_TYPE = 23;

/**
 * Conversation id usable for `--conversation`: non-empty, not one of the
 * "undefined"/"null" string sentinels the UI may pass for "no session", and
 * not dash-led (a dash-led token would parse as a CLI flag).
 * @param {unknown} value
 * @returns {string} trimmed id or ''
 */
export function normalizeConversationId(value) {
  const trimmed = normalizeSessionId(value);
  if (!trimmed || trimmed === 'undefined' || trimmed === 'null') return '';
  if (trimmed.startsWith('-')) return '';
  return trimmed;
}

/** Keep the Gemini failure footer alongside the marker stream in both transports. */
export function rejectInvalidGeminiResume(sessionId) {
  const rejection = rejectInvalidResume(sessionId);
  if (rejection) {
    console.log(JSON.stringify({ success: false, error: rejection.error, details: { status: 'INVALID_SESSION_ID' } }));
  }
  return rejection;
}

/**
 * User-facing working directory with sentinel/blank/non-string values
 * collapsed to '' ("nothing usable requested"). Mirrors the sentinels the
 * webview/Java sides use for "no cwd".
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSentinelPath(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'undefined' || trimmed === 'null') return '';
  return trimmed;
}

/**
 * Why a requested workspace was rejected — a closed set whose English strings
 * are matched verbatim by the webview (createLocalizeMessage anchors its regex
 * reason group on exactly these literals) and localized in all 10 locales
 * (no raw English reason interpolated into localized templates). Do not
 * reword or add strings without updating that regex and every locale.
 *
 * The bridge-directory check comes first: an existing-but-forbidden directory
 * is a policy rejection, not a filesystem problem. statSync failures other
 * than ENOENT (EACCES/EPERM/ELOOP) mean the path exists but cannot be
 * inspected — that is "unsafe", not "missing". An existing directory that is
 * an OS temp dir is rejected on its own terms: the agent must never run there.
 * @param {string} requested
 * @returns {string}
 */
export function classifyWorkspaceSubstitutionReason(requested) {
  if (isBridgeDirectory(requested)) return 'plugin-internal directory';
  let stats;
  try {
    stats = fs.statSync(requested);
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'directory does not exist';
    return 'unsafe working directory';
  }
  if (!stats.isDirectory()) return 'not a directory';
  if (isTempDirectory(requested)) return 'temporary directory';
  return 'unsafe working directory';
}

// The shared per-image cap (2 MiB across all providers) announced in
// megabytes — derived from the constant, never a hand-typed figure.
const SIZE_LIMIT_MB = GROK_MAX_IMAGE_BYTES / (1024 * 1024);

/**
 * Closed set of English attachment-rejection reasons, in the exact wording
 * the webview localizes: createLocalizeMessage anchors its regex reason group
 * on exactly these literals, and localizationUtils.test.ts scans this file
 * verbatim for each one. Do not reword or add without updating that regex and
 * all 10 locales.
 *
 * The over-cap reason keeps the canonical "2 MB" spelling as the lockstep
 * anchor for the current GROK_MAX_IMAGE_BYTES; the announced figure itself is
 * derived from the constant at runtime, so the notice always states the
 * active cap.
 */
const ATTACHMENT_NON_IMAGE_REASON = 'only image attachments are supported';
const ATTACHMENT_TOO_LARGE_REASON = 'image exceeds the 2 MB per-image limit'
  .replace('2', String(SIZE_LIMIT_MB));
const ATTACHMENT_INVALID_REASON = 'image data is missing or unreadable';

/**
 * One rejection entry per attachment the shared materializer will skip,
 * classified with the SAME rules and the SAME shared classifiers
 * (resolveImageMimeType / parseAttachmentData / estimateBase64DecodedBytes)
 * the materializer applies — the visible notice layer and the drop layer can
 * never disagree. A path-only attachment (att.path) is delivered as-is by the
 * materializer and is never rejected here. An EMPTY mediaType hint is
 * "assume image" and must never surface as non-image; only an EXPLICIT
 * non-image hint does.
 *
 * "Invalid data" means an unparsable payload or a zero-length decode —
 * Buffer.from(base64, 'base64') never throws, it silently ignores invalid
 * characters, so there is no exception path to report.
 * @param {unknown} attachments
 * @returns {Array<{ name: string, reason: string }>}
 */
export function collectAttachmentRejections(attachments) {
  if (!Array.isArray(attachments)) return [];
  const rejections = [];
  for (const att of attachments) {
    if (!att || typeof att !== 'object') {
      rejections.push({ name: 'unnamed', reason: ATTACHMENT_INVALID_REASON });
      continue;
    }
    // Mirror the materializer's path-passthrough BEFORE any data check: a
    // path-bearing attachment is delivered as-is (cli-image-input.js pushes
    // att.path.trim()) and is never rejected here.
    if (typeof att.path === 'string' && att.path.trim()) continue;

    const name = typeof att.fileName === 'string' && att.fileName
      ? att.fileName
      : (typeof att.name === 'string' && att.name ? att.name : 'unnamed');

    // Mirror the materializer's hint resolution EXACTLY: any string mediaType
    // is authoritative — an EMPTY-STRING mediaType means assume-image (through
    // resolveImageMimeType / the parsed data-URL mime) and must not fall
    // through to an explicit mimeType. Only an ABSENT mediaType falls back.
    const hint = typeof att.mediaType === 'string'
      ? att.mediaType
      : (typeof att.mimeType === 'string' ? att.mimeType : '');
    const parsed = parseAttachmentData(att.data);
    const mimeType = resolveImageMimeType(hint, parsed?.mimeType);
    if (!mimeType) {
      rejections.push({ name, reason: ATTACHMENT_NON_IMAGE_REASON });
      continue;
    }
    if (!parsed) {
      rejections.push({ name, reason: ATTACHMENT_INVALID_REASON });
      continue;
    }
    // The helper checks estimated base64 size AND decoded bytes; mirror both
    // checks in the same order.
    if (estimateBase64DecodedBytes(parsed.base64) > GROK_MAX_IMAGE_BYTES) {
      rejections.push({ name, reason: ATTACHMENT_TOO_LARGE_REASON });
      continue;
    }
    const decoded = Buffer.from(parsed.base64, 'base64');
    if (!decoded.length) {
      rejections.push({ name, reason: ATTACHMENT_INVALID_REASON });
      continue;
    }
    if (decoded.length > GROK_MAX_IMAGE_BYTES) {
      rejections.push({ name, reason: ATTACHMENT_TOO_LARGE_REASON });
      continue;
    }
  }
  return rejections;
}

export function isGeminiAuthError(text) {
  if (!text) return false;
  const str = String(text);
  // Phrase-level signals only: bare "401"/"unauthorized"/"sign in" also occur
  // in ordinary tool output (git push, HTTP APIs) and must not flip a build
  // failure into a credential-remedy message.
  return /not logged in|not authenticated|unauthenticated|authentication (?:failed|required)|login required|credentials (?:not found|expired|invalid)|no active credentials|please sign in/i.test(str);
}

export function formatGeminiError(errorText) {
  if (!errorText) return 'Unknown Gemini error';
  const text = String(errorText).trim();
  if (isGeminiAuthError(text)) {
    return [
      'Gemini CLI authentication required:',
      '- Cause: The Gemini CLI (agy) is not logged in or credentials have expired.',
      "- Resolution: Run 'agy' in an external terminal and complete the interactive Google Sign-In flow.",
      '- Note: This plugin does not manage Google credentials or perform Google login in-plugin.',
      '',
      `- Error details: ${text}`,
    ].join('\n');
  }
  return text;
}

/** Result error agy stamps when print mode stops the conversation stream. */
export const GEMINI_PRINT_MODE_CLOSE_ERROR =
  'The stream was interrupted. Please continue the task you were working on.';

/**
 * Print mode stops the conversation stream after one turn and labels that
 * close with {@link GEMINI_PRINT_MODE_CLOSE_ERROR} even when result.response
 * already holds the answer. The same sentence with an empty response is a
 * real interrupt and must still fail the turn. Divergent streamed text and
 * response text stay a failure too: the close did not confirm the answer.
 * @param {unknown} status Result status string from the CLI.
 * @param {unknown} errorText Result error message from the CLI.
 * @param {unknown} responseText Result response text from the CLI.
 * @param {unknown} streamedText Total agent text streamed across the turn.
 * @param {unknown} [lastStepStreamedText] Agent text streamed in the final step.
 * @returns {boolean} true if the turn delivered a valid response despite the print-mode close error
 */
export function isDeliveredPrintModeClose(status, errorText, responseText, streamedText, lastStepStreamedText) {
  if (status === 'SUCCESS') return false;
  if (String(errorText || '').trim() !== GEMINI_PRINT_MODE_CLOSE_ERROR) return false;
  const response = responseText == null ? '' : String(responseText);
  const streamed = streamedText == null ? '' : String(streamedText);
  if (!response.trim()) return false;
  if (!streamed) return true;
  if (response.startsWith(streamed) || streamed.startsWith(response)) return true;
  if (lastStepStreamedText !== undefined && lastStepStreamedText !== null) {
    const lastStep = String(lastStepStreamedText);
    if (!lastStep) return true;
    return response.startsWith(lastStep) || lastStep.startsWith(response);
  }
  return false;
}

/**
 * Reconciles the final `result.response` text against the text already streamed
 * across the turn and in the final agent step.
 * @param {unknown} responseText Final response text reported in the result event.
 * @param {unknown} totalStreamedText Total agent text streamed across the turn.
 * @param {unknown} [lastStepStreamedText] Agent text streamed in the final (post-tool) step.
 * @returns {{ textToEmit: string, isSuffix: boolean }} reconciliation delta to emit and whether it is a missing suffix
 */
export function reconcileFinalResponseText(responseText, totalStreamedText, lastStepStreamedText) {
  const response = responseText == null ? '' : String(responseText);
  if (!response.trim()) {
    return { textToEmit: '', isSuffix: false };
  }
  const total = totalStreamedText == null ? '' : String(totalStreamedText);
  const hasLastStep = lastStepStreamedText !== undefined && lastStepStreamedText !== null;
  const lastStep = hasLastStep ? String(lastStepStreamedText) : total;

  if (!total) {
    return { textToEmit: response, isSuffix: false };
  }
  if (response.length > total.length && response.startsWith(total)) {
    return { textToEmit: response.slice(total.length), isSuffix: true };
  }
  if (hasLastStep && lastStep && response.length > lastStep.length && response.startsWith(lastStep)) {
    return { textToEmit: response.slice(lastStep.length), isSuffix: true };
  }
  if (hasLastStep && !lastStep && response !== total && !total.endsWith(response)) {
    return { textToEmit: response, isSuffix: false };
  }
  return { textToEmit: '', isSuffix: false };
}

/**
 * agy 1.3.5 print mode soft-denies a tool it cannot prompt for, prints the
 * reason on stderr, and still exits with result.status SUCCESS and an empty
 * response. The notice is one line (optionally prefixed `jetski:`). Unrelated
 * stderr (auth noise, argv echoes) must not become chat text.
 * @param {string} stderrText
 * @returns {string}
 */
export function extractHeadlessDenyNotice(stderrText) {
  const text = String(stderrText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const kept = lines.filter((line) => (
    /headless mode cannot prompt|auto-denied|user denied permission|no output produced/i.test(line)
  ));
  if (!kept.length) return '';
  const notice = kept.join('\n').replace(/^jetski:\s*/i, '').trim();
  return notice.length > 1500 ? notice.slice(0, 1500) : notice;
}

export function extractToolResultText(result) {
  if (result == null) return '';
  if (typeof result === 'string') return result;
  const content = result.content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
    if (text) return text;
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function resolveTerminalToolResult(state, info, takeNotice) {
  const error = info?.error;
  const content = error?.message
    ? `${error.type || 'TOOL_ERROR'}: ${error.message}`
    : extractToolResultText(info?.output);
  // Reading stderr consumes the notice. Only a blank result can claim it.
  if (!String(content || '').trim()) {
    const notice = takeNotice();
    if (notice) return { content: notice, isError: true };
  }
  return { content, isError: state === 'ERROR' || Boolean(info?.isError || error) };
}

/**
 * Model ids that mean "no explicit model": the UI sentinel `auto` (omit
 * `--model`, let the CLI pick its own default), the generic sentinels Java's
 * normalizeCliModelForProvider also collapses, and dash-led tokens (they
 * would parse as CLI flags). Real slugs — including the agy catalog's
 * cross-vendor `claude-*` / `gpt-*` entries — pass through untouched.
 * @param {unknown} value
 * @returns {string} the slug to send, or '' for "no --model flag"
 */
export function normalizeGeminiModelId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-')) return '';
  const sentinel = new Set(['auto', 'default', '__config_default__', '(default)', 'undefined', 'null']);
  if (sentinel.has(trimmed.toLowerCase())) return '';
  return trimmed;
}

// Silence-window reap (turn resilience): the ONLY time-based termination in
// the gemini path. It measures stdout SILENCE — every parsed stream line
// resets it — never total elapsed time, so a turn that keeps producing
// output survives indefinitely. The window travels from the Java settings
// via GEMINI_IDLE_REAP_MINUTES on every send; 0 (and, fail-safe, any
// unparseable value) disables the automatic kill entirely.
const DEFAULT_IDLE_REAP_MINUTES = 30;
export const MAX_IDLE_REAP_MINUTES = 1440;

/**
 * Resolves and clamps the idle reap silence window into `[0, 1440]` minutes,
 * rounding positive fractional values in `(0, 1)` up to `1` unless sub-minute
 * test fractions are explicitly allowed.
 *
 * @param {unknown} raw Raw idle reap window configuration value.
 * @param {{ allowSubMinuteFractions?: boolean }} [options] Optional parsing behavior flags.
 * @returns {number} resolved idle reap window in minutes (0 = disabled)
 */
export function resolveIdleReapMinutes(raw, { allowSubMinuteFractions = false } = {}) {
  if (raw === undefined || raw === null) return DEFAULT_IDLE_REAP_MINUTES;
  const text = String(raw).trim();
  if (!text) return DEFAULT_IDLE_REAP_MINUTES;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value < 1 && !allowSubMinuteFractions) return 1;
  return Math.min(MAX_IDLE_REAP_MINUTES, value);
}

/**
 * Window in minutes; fractions allowed so the real spawn→timer→tree-kill
 * path can be exercised in seconds (the settings UI only sends integers).
 * Absent/blank → the documented default (30, above the known-legitimate
 * 20-minute silent build tail). `0` → disabled. Unparseable/negative →
 * disabled: an unknown value must never turn into a surprise kill.
 * @param {unknown} raw
 * @returns {number} minutes (0 = disabled)
 */
function parseIdleReapMinutes(raw) {
  return resolveIdleReapMinutes(raw, { allowSubMinuteFractions: true });
}

/**
 * Human window for the reap message. Exact 1 renders singular ("1 minute" /
 * "1 second"); everything else uses the plural.
 */
function formatIdleWindow(minutes) {
  if (minutes >= 1) {
    const count = Math.round(minutes * 10) / 10;
    return `${count} ${count === 1 ? 'minute' : 'minutes'}`;
  }
  const seconds = Math.max(1, Math.round(minutes * 60));
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

/**
 * Actionable reap message: what happened (silence + the bound), the liveness
 * observation (supporting evidence only — never a second kill signal), the
 * likely causes in observed order (stuck interactive prompt — most commonly
 * authentication; backend/network stall) and concrete remedies. Must stay
 * clear of formatGeminiError's auth-classifier phrases (the text is already
 * the final user-facing cause+remedy set) and of the close handler's
 * "ended without a result payload" wording.
 * @param {number} minutes silence window
 * @param {boolean} processAlive
 * @returns {string}
 */
export function buildIdleReapMessage(minutes, processAlive) {
  const observation = processAlive
    ? 'the CLI process was alive but silent — it is likely stuck at an interactive prompt (most commonly authentication) or stalled on the backend/network'
    : 'the CLI process had already exited without delivering a result';
  return [
    `Gemini turn stopped automatically: no output from the Gemini CLI (agy) for ${formatIdleWindow(minutes)}.`,
    `- Likely cause: ${observation}.`,
    "- What to do: run 'agy' in an external terminal to check your login, then cancel and retry; if the turn was legitimately silent (e.g. a long build), raise the window.",
    '- This limit is configurable: set gemini.idleReapMinutes in the Gemini plugin settings (0 disables automatic stopping).',
  ].join('\n');
}

/**
 * manage_subagents reports each child as conversationId plus state.
 * idle means that child has finished and must not keep the parent turn alive.
 * @param {Set<string>} trackedIds
 * @param {string} outputText
 */
export function applyManageSubagentLiveness(trackedIds, outputText) {
  if (!trackedIds || typeof outputText !== 'string' || !outputText) return;
  const objectPattern = /\{[^{}]*"conversationId"\s*:\s*"([0-9a-fA-F-]{36})"[^{}]*\}/g;
  for (const match of outputText.matchAll(objectPattern)) {
    const state = match[0].match(/"state"\s*:\s*"([^"]+)"/);
    if (!state) continue;
    const id = match[1].toLowerCase();
    if (state[1] === 'idle') {
      trackedIds.delete(id);
    } else if (state[1] === 'running') {
      trackedIds.add(id);
    }
  }
}

/**
 * Extracts conversation UUIDs from an invoke_subagent tool result text.
 * Matches conversationId / conversation_id keys only.
 * @param {string} text
 * @returns {string[]} array of lowercase UUID strings
 */
export function extractSubagentConversationIds(text) {
  if (!text || typeof text !== 'string') return [];
  const ids = [];
  const keyRegex = /(?:conversationId|conversation_id)["']?\s*[:=]\s*["']?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/gi;
  for (const m of text.matchAll(keyRegex)) {
    ids.push(m[1].toLowerCase());
  }
  return ids;
}

/**
 * Checks whether a subagent child conversation's database or WAL sidecar was
 * modified within the idle reap window (mtime >= now - idleReapMinutes).
 * @param {string} id Child conversation UUID.
 * @param {string} cliHome Optional home directory override.
 * @param {number} idleReapMinutes Window in minutes.
 * @param {number} [now] Current timestamp in ms (defaults to Date.now()).
 * @returns {boolean} true if the child conversation database or WAL was modified within the window
 */
export function isSubagentChildLive(id, cliHome, idleReapMinutes, now = Date.now()) {
  if (!id || typeof id !== 'string') return false;
  if (!idleReapMinutes || idleReapMinutes <= 0) return false;
  const cutoff = now - idleReapMinutes * 60 * 1000;
  const baseHome = cliHome || homedir();
  const candidateDirs = [
    join(baseHome, '.gemini', 'antigravity-cli', 'conversations'),
  ];
  for (const dir of candidateDirs) {
    const dbPath = join(dir, `${id}.db`);
    const walPath = join(dir, `${id}.db-wal`);
    try {
      if (fs.existsSync(dbPath)) {
        const stat = fs.statSync(dbPath);
        if (stat.mtimeMs >= cutoff) {
          return true;
        }
      }
    } catch {
      // ignore stat errors
    }
    try {
      if (fs.existsSync(walPath)) {
        const stat = fs.statSync(walPath);
        // An empty -wal is what a read-only open leaves behind, not a write.
        if (stat.size > 0 && stat.mtimeMs >= cutoff) {
          return true;
        }
      }
    } catch {
      // ignore stat errors
    }
  }
  return false;
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;
const IGNORED_WORK_CWD_DIRS = new Set([
  '.git',
  '.gemini',
  '.claude',
  '.gradle',
  '.idea',
  '.vscode',
  '.sparc',
  '.swarm',
  'node_modules',
  'build',
  'target',
  'dist',
  'out',
]);
const MAX_WORK_CWD_SCAN_DEPTH = 2;
// Total CLI silence, in idle windows, after which project file changes stop deferring the reap.
const WORK_CWD_MAX_SILENCE_WINDOWS = 2;
const MAX_WORK_CWD_SCAN_ENTRIES = 500;
const GIT_STATUS_TIMEOUT_MS = 1500;
const MAX_GIT_STATUS_PATHS = 500;

function gitCommandEnv() {
  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  delete gitEnv.GIT_DIR;
  delete gitEnv.GIT_WORK_TREE;
  delete gitEnv.GIT_INDEX_FILE;
  return gitEnv;
}

function runGitInWorkCwd(workCwd, args) {
  return execFileSync('git', ['-C', workCwd, ...args], {
    timeout: GIT_STATUS_TIMEOUT_MS,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env: gitCommandEnv(),
  });
}

function parseGitStatusPaths(porcelain) {
  const records = String(porcelain || '').split('\0');
  const paths = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record || record.length < 4) continue;
    const status = record.slice(0, 2);
    const path = record.slice(3);
    if (path && path !== '.git' && !path.startsWith('.git/')) {
      paths.push(path);
    }
    if (status.includes('R') || status.includes('C')) {
      index += 1;
      const renamedTo = records[index];
      if (renamedTo && renamedTo !== '.git' && !renamedTo.startsWith('.git/')) {
        paths.push(renamedTo);
      }
    }
  }
  paths.sort();
  if (paths.length > MAX_GIT_STATUS_PATHS) {
    return paths.slice(0, MAX_GIT_STATUS_PATHS);
  }
  return paths;
}

function turnMtimeFloor(state) {
  return state && typeof state.turnStartedAt === 'number' ? state.turnStartedAt : 0;
}

function consumeWorkCwdSignature(state, newSig, checkActivity) {
  if (!state || typeof state !== 'object') return false;
  const previous = state.lastWorkCwdSig;
  const changed = checkActivity
    && state.initialized === true
    && previous !== null
    && previous !== undefined
    && previous !== newSig;
  state.lastWorkCwdSig = newSig;
  return changed;
}

function consumeConversationDbSignature(state, normalizedId, baseHome, checkActivity) {
  if (!state || typeof state !== 'object') return false;
  const nextSig = getConversationDbSignature(normalizedId, baseHome);
  const previous = state.lastDbSig;
  state.lastDbSig = nextSig;
  if (!checkActivity || state.initialized !== true) return false;
  return nextSig !== previous;
}

/**
 * Git work-tree snapshot of dirty and untracked files.
 * @returns {boolean|null} null when workCwd is not a git work tree or git could not be queried
 */
function gitWorkCwdActivity(workCwd, cutoff, state, checkActivity) {
  let inside = '';
  try {
    inside = runGitInWorkCwd(workCwd, ['rev-parse', '--is-inside-work-tree']).trim();
  } catch {
    return null;
  }
  if (inside !== 'true') return null;
  let porcelain = '';
  try {
    porcelain = runGitInWorkCwd(workCwd, [
      '--no-optional-locks',
      'status',
      '--porcelain',
      '-z',
      '--untracked-files=normal',
      '--',
      '.',
    ]);
  } catch {
    return null;
  }
  const minTurnMtime = turnMtimeFloor(state);
  const sigParts = [];
  let recentModified = false;
  for (const relPath of parseGitStatusPaths(porcelain)) {
    let stat;
    try {
      stat = fs.statSync(join(workCwd, relPath));
    } catch {
      sigParts.push(`${relPath}:missing`);
      continue;
    }
    if (checkActivity && stat.mtimeMs >= cutoff && stat.mtimeMs > minTurnMtime) {
      recentModified = true;
    }
    sigParts.push(`${relPath}:${Math.trunc(stat.mtimeMs)}:${stat.size}`);
  }
  const sigChanged = consumeWorkCwdSignature(state, sigParts.join('|'), checkActivity);
  return checkActivity && (recentModified || sigChanged);
}

function computeWorkCwdActivity(workCwd, cutoff, state, checkActivity) {
  if (!workCwd || typeof workCwd !== 'string' || !workCwd.trim()) return false;
  try {
    const rootStat = fs.statSync(workCwd);
    if (!rootStat.isDirectory()) return false;
  } catch {
    return false;
  }

  const gitActivity = gitWorkCwdActivity(workCwd, cutoff, state, checkActivity);
  if (gitActivity !== null) return gitActivity;

  const minTurnMtime = turnMtimeFloor(state);
  let scanned = 0;
  let recentModified = false;
  const sigParts = [];

  const walk = (dirPath, relPrefix, depth) => {
    if (scanned >= MAX_WORK_CWD_SCAN_ENTRIES) return;
    let names;
    try {
      names = fs.readdirSync(dirPath);
    } catch {
      return;
    }
    names.sort();
    for (const name of names) {
      if (scanned >= MAX_WORK_CWD_SCAN_ENTRIES) break;
      if (!name || name.startsWith('.') || IGNORED_WORK_CWD_DIRS.has(name)) continue;
      scanned += 1;
      const fullPath = join(dirPath, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (checkActivity && stat.mtimeMs >= cutoff && stat.mtimeMs > minTurnMtime) {
        recentModified = true;
      }
      sigParts.push(`${relPath}:${Math.trunc(stat.mtimeMs)}:${stat.size}`);
      if (stat.isDirectory() && depth < MAX_WORK_CWD_SCAN_DEPTH) {
        walk(fullPath, relPath, depth + 1);
      }
    }
  };

  walk(workCwd, '', 1);
  const sigChanged = consumeWorkCwdSignature(state, sigParts.join('|'), checkActivity);
  return checkActivity && (recentModified || sigChanged);
}

/**
 * Checks whether the current Gemini turn shows recent file activity in the conversation database, brain logs/tasks, or working directory within the silence window.
 * @param {object} [options] Activity check parameters.
 * @param {string} [options.sessionId] Active conversation UUID.
 * @param {string} [options.cliHome] Optional home directory override.
 * @param {string} [options.workCwd] Active workspace directory path.
 * @param {number} [options.silenceMs] Silence window duration in milliseconds.
 * @param {number} [options.now] Current timestamp in milliseconds.
 * @param {{ turnStartedAt?: number, lastDbSig?: string|null, lastWorkCwdSig?: string|null, initialized?: boolean }|null} [options.state] Mutable per-turn activity snapshot state.
 * @returns {boolean} true if recent turn activity was detected within the silence window
 */
export function isTurnActivityLive({
  sessionId = '',
  cliHome = getRealHomeDir(),
  workCwd = '',
  silenceMs = DEFAULT_IDLE_REAP_MINUTES * 60_000,
  now = Date.now(),
  state = null,
} = {}) {
  const hasRawSession = sessionId !== undefined && sessionId !== null && String(sessionId).trim() !== '';
  let normalizedId = '';
  if (hasRawSession) {
    const candidate = normalizeConversationId(sessionId);
    if (!candidate || !SAFE_SESSION_ID_RE.test(candidate)) {
      return false;
    }
    normalizedId = candidate;
  }

  const checkActivity = typeof silenceMs === 'number' && Number.isFinite(silenceMs) && silenceMs > 0;
  const cutoff = checkActivity ? now - silenceMs : now;
  const minTurnMtime = turnMtimeFloor(state);
  const baseHome = cliHome || getRealHomeDir();

  if (normalizedId) {
    const convDir = join(baseHome, '.gemini', 'antigravity-cli', 'conversations');
    const dbPath = join(convDir, `${normalizedId}.db`);
    const walPath = join(convDir, `${normalizedId}.db-wal`);
    let dbActive = false;
    for (const candidatePath of [dbPath, walPath]) {
      try {
        const stat = fs.statSync(candidatePath);
        if (candidatePath === walPath && stat.size === 0) continue;
        if (checkActivity && stat.mtimeMs >= cutoff && stat.mtimeMs > minTurnMtime) {
          dbActive = true;
        }
      } catch {
        // ignore missing or inaccessible file
      }
    }
    const dbSignatureChanged = consumeConversationDbSignature(state, normalizedId, baseHome, checkActivity);
    if (dbActive || dbSignatureChanged) {
      return true;
    }

    if (checkActivity) {
      const brainBase = join(baseHome, '.gemini', 'antigravity-cli', 'brain', normalizedId, '.system_generated');
      for (const sub of ['logs', 'tasks']) {
        const dirPath = join(brainBase, sub);
        let names;
        try {
          names = fs.readdirSync(dirPath);
        } catch {
          continue;
        }
        for (const name of names) {
          if (!name || name.startsWith('.')) continue;
          try {
            const stat = fs.statSync(join(dirPath, name));
            if (stat.mtimeMs >= cutoff && stat.mtimeMs > minTurnMtime) {
              return true;
            }
          } catch {
            // ignore stat error
          }
        }
      }
    }
  }

  if (computeWorkCwdActivity(workCwd, cutoff, state, checkActivity)) {
    return true;
  }

  return false;
}

/**
 * Builds the CLI argument list for a headless Antigravity print-mode turn.
 *
 * @param {{ sessionId?: string, model?: string, permissionMode?: string, sandbox?: boolean }} options Turn spawn options.
 * @returns {string[]} cli argument vector for spawning agy
 */
export function buildGeminiArgs({ sessionId, model, permissionMode = '', sandbox = false }) {
  // NO prompt token ever rides argv: the CLI reads the turn's prompt from
  // stdin as one NDJSON user message (buildGeminiStdinPayload). An argv
  // `-p <prompt>` value cannot carry newlines through the cmd.exe wrapper
  // resolveCliSpawn uses for `.cmd` shims on Windows — cmd terminates the
  // command at the first line feed, truncating every multi-line prompt
  // (pasted code, and every image attachment via the `[Image #N]`
  // injection) to its first line. The JSON-encoded stdin line is
  // newline-safe by construction and drops the argv length cap with it.
  // Requires the `--input-format stream-json` print mode (agy >= 1.1.15,
  // AGY_MIN_VERSION; the output event protocol is unchanged).
  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--print-timeout',
    '8760h',
  ];
  const conversationId = normalizeConversationId(sessionId);
  if (conversationId) {
    args.push('--conversation', conversationId);
  }
  const modelId = normalizeGeminiModelId(model);
  if (modelId) {
    args.push('--model', modelId);
  }
  // The unified permission mode becomes the CLI posture flags (--mode plan,
  // --dangerously-skip-permissions, ...). Unknown/blank modes map to no flags
  // — deny-by-default is what the CLI does outside a posture anyway.
  args.push(...GeminiPermissionMapper.toProvider(permissionMode, { sandbox: Boolean(sandbox) }).args);
  return args;
}

/**
 * Encode the turn's prompt as the single stream-json user message the CLI
 * reads from stdin (shape probe-verified against agy 1.1.26:
 * `{"event":"user","message":{"content":[{"type":"text","text":...}]}}`).
 * JSON escaping keeps every newline INSIDE the string literal, so the
 * physical line sent is always single-line — safe through every shell
 * wrapper, including cmd.exe on Windows. The trailing newline closes the
 * message; the CLI runs one turn per line and we send exactly one.
 * @param {string} prompt
 * @returns {string}
 */
export function buildGeminiStdinPayload(prompt) {
  return `${JSON.stringify({
    event: 'user',
    message: { content: [{ type: 'text', text: String(prompt ?? '') }] },
  })}\n`;
}

/**
 * Returns the missing suffix if stored text extends shown text and starts with it.
 * Otherwise returns ''.
 * @param {unknown} shown
 * @param {unknown} stored
 * @returns {string}
 */
export function missingStoredSuffix(shown, stored) {
  if (typeof shown !== 'string' || !shown) return '';
  if (typeof stored !== 'string') return '';
  if (!stored.startsWith(shown)) return '';
  if (stored.length <= shown.length) return '';
  return stored.slice(shown.length);
}

/**
 * Computes a change-detection signature from the `(mtimeMs, size)` of `<convId>.db` and `<convId>.db-wal`.
 *
 * @param {string} convId Conversation UUID.
 * @param {string} [cliHome] Optional home directory override.
 * @returns {string|null} signature string when the database exists, or null when missing
 */
export function getConversationDbSignature(convId, cliHome) {
  const normalizedId = normalizeConversationId(convId);
  if (!normalizedId) return null;
  const baseHome = cliHome || homedir();
  const dbPath = join(baseHome, '.gemini', 'antigravity-cli', 'conversations', `${normalizedId}.db`);
  let dbStat;
  try {
    dbStat = fs.statSync(dbPath);
  } catch {
    return null;
  }
  let walPart = '-';
  try {
    const walStat = fs.statSync(`${dbPath}-wal`);
    if (walStat.size > 0) walPart = `${walStat.mtimeMs}:${walStat.size}`;
  } catch {
    // -wal sidecar is optional
  }
  return `${dbStat.mtimeMs}:${dbStat.size}|${walPart}`;
}

/**
 * The compaction checkpoint this turn produced, if any.
 *
 * A `/compact` turn — and an automatic compaction — ends SUCCESS with no answer
 * text: the CLI rewrites the trajectory instead of replying. The CHECKPOINT step
 * it writes for that rewrite is the only record of what happened, so the turn
 * reads it back rather than closing as an empty answer.
 *
 * @param {string} convId Conversation UUID.
 * @param {string} [cliHome] Optional home directory override.
 * @param {number} [afterIdx] Step index this turn is known to start after. The
 *   database can lag behind stdout, so its newest user row alone may still be the
 *   previous turn's.
 * @returns {{ idx: number, summary: string, timestampMs: number|null }|null} newest
 *   checkpoint written after this turn's user step, or null when there is none
 */
export function readTurnCompactionCheckpoint(convId, cliHome, afterIdx = -1) {
  const normalizedId = normalizeConversationId(convId);
  if (!normalizedId) return null;
  const row = withConversationSnapshot(normalizedId, cliHome, 'compaction checkpoint unavailable', (db) => {
    const userBoundary = db.prepare(
      'SELECT MAX(idx) AS maxUserIdx FROM steps WHERE step_type = 14'
    ).get();
    const minIdx = Math.max(afterIdx, userBoundary && typeof userBoundary.maxUserIdx === 'number'
      ? userBoundary.maxUserIdx
      : -1);
    const stmt = db.prepare(
      'SELECT idx, step_payload FROM steps WHERE step_type = ? AND idx > ? ORDER BY idx DESC LIMIT 1'
    );
    return stmt.get(CHECKPOINT_STEP_TYPE, minIdx) || null;
  });
  if (!row || !row.step_payload) return null;
  const summary = checkpointSummaryText(row.step_payload);
  if (!summary) return null;
  return { idx: row.idx, summary, timestampMs: checkpointTimestampMs(row.step_payload) };
}

/**
 * A compaction checkpoint as the shared compact-summary envelope.
 *
 * The webview renders any message whose raw carries `isCompactSummary` as the
 * collapsible card Claude and Codex already use, so the shape stays
 * Claude-compatible on purpose: the summary sits where a user turn would, and the
 * metadata reports the compaction as native — the CLI wrote it, the bridge only
 * decoded it. No summarized count is reported: the payload exposes step indices
 * and the card's label counts messages, so a number here would be a different unit
 * wearing the wrong name.
 * @param {{ summary?: string, timestampMs?: number|null }} [checkpoint]
 * @returns {Record<string, unknown>} message object for the `[MESSAGE]` marker
 */
export function createCompactionMessage(checkpoint) {
  const summary = checkpoint && typeof checkpoint.summary === 'string' ? checkpoint.summary : '';
  const metadata = { native: true, status: 'completed' };
  if (checkpoint && typeof checkpoint.timestampMs === 'number' && checkpoint.timestampMs > 0) {
    metadata.timestamp = checkpoint.timestampMs;
    metadata.timestampSource = 'item';
  }
  return {
    type: 'user',
    isCompactSummary: true,
    summarizeMetadata: metadata,
    message: { role: 'user', content: [{ type: 'text', text: summary }] },
  };
}

/**
 * Read all stored non-empty tool result texts (`step_type = 132`, `idx > minStepIdx`)
 * keyed by `callId` in a single SQLite snapshot copy.
 *
 * @param {string} convId
 * @param {string} [cliHome]
 * @param {number} [minStepIdx]
 * @returns {Map<string, string>}
 */
export function readStoredToolResultsSince(convId, cliHome, minStepIdx = -1) {
  const results = new Map();
  const normalizedId = normalizeConversationId(convId);
  if (!normalizedId) return results;
  const baseHome = cliHome || homedir();
  const dbPath = join(baseHome, '.gemini', 'antigravity-cli', 'conversations', `${normalizedId}.db`);
  if (!fs.existsSync(dbPath)) return results;
  const minIdx = Number.isInteger(minStepIdx) ? minStepIdx : -1;
  withConversationSnapshot(normalizedId, cliHome, 'failed to read stored tool results', (db) => {
    try {
      const rows = db.prepare(
        'SELECT step_payload FROM steps WHERE step_type = 132 AND idx > ? ORDER BY idx DESC'
      ).all(minIdx);
      for (const row of rows) {
        if (!row?.step_payload) continue;
        const calls = extractStepToolCalls(132, row.step_payload);
        if (calls.length === 0) continue;
        const text = extractStepToolResultText(row.step_payload);
        if (!text) continue;
        for (const call of calls) {
          if (call.callId && !results.has(call.callId)) {
            results.set(call.callId, text);
          }
        }
      }
    } catch {
      // Best-effort snapshot read
    }
  });
  return results;
}

/**
 * Read the stored result text for a specific `toolCallId` from a conversation's
 * SQLite database (`step_type = 132`). Used by ACP turns when `agy acp` omits
 * `rawOutput`/`content` on subagent updates.
 *
 * @param {string} convId
 * @param {string} toolCallId
 * @param {string} [cliHome]
 * @param {number} [minStepIdx]
 * @returns {string}
 */
export function readStoredToolResultText(convId, toolCallId, cliHome, minStepIdx = -1) {
  const targetCallId = typeof toolCallId === 'string' ? toolCallId.trim() : '';
  if (!targetCallId) return '';
  return readStoredToolResultsSince(convId, cliHome, minStepIdx).get(targetCallId) || '';
}

// agy retains task_details after completion. Only RUNNING and WAITING are live.
export function readBackgroundTasks(db, afterIdx, callIds, columns, stepIndices) {
  // With no reliable boundary a call ID (ACP) or a streamed step index
  // (print) must establish ownership.
  if (callIds?.size === 0 || stepIndices?.size === 0 || (afterIdx == null && !callIds)) return [];
  try {
    const cols = columns ?? new Set(db.prepare('PRAGMA table_info(steps)').all().map(c => c.name));
    if (!cols.has('task_details') || !cols.has('status') || !cols.has('step_payload')) return null;
    const rows = db.prepare(`
      SELECT idx, task_details, step_payload, status FROM steps
      WHERE step_type = 132 AND idx > ? AND status IN (2, 9) AND task_details IS NOT NULL
      ORDER BY idx
    `).all(afterIdx ?? -1);
    const tasks = [];
    for (const row of rows) {
      if (stepIndices && !stepIndices.has(row.idx)) continue;
      const task = decodeBackgroundTask(row.task_details, row.step_payload, callIds);
      if (task) tasks.push({ ...task, status: row.status === 9 ? 'waiting' : 'running' });
    }
    return tasks;
  } catch {
    // Optional task data must not discard the turn's reply, usage or tool inputs.
    return null;
  }
}

export function readTurnStoredSnapshot(convId, cliHome, { historyAfter, tasksAfter, taskCallIds, printTurn } = {}) {
  const normalizedId = normalizeConversationId(convId);
  if (!normalizedId) return null;
  const baseHome = cliHome || homedir();
  const dbPath = join(baseHome, '.gemini', 'antigravity-cli', 'conversations', `${normalizedId}.db`);
  if (!fs.existsSync(dbPath)) return null;
  return withConversationSnapshot(normalizedId, cliHome, 'failed to read stored turn snapshot', (db) => {
    try {
      const cols = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c?.name));
      const userBoundary = db.prepare(
        'SELECT MAX(idx) AS maxUserIdx FROM steps WHERE step_type = 14'
      ).get();
      const maxUserIdx = userBoundary && typeof userBoundary.maxUserIdx === 'number'
        ? userBoundary.maxUserIdx
        : -1;
      const stepBoundary = db.prepare('SELECT MAX(idx) AS maxIdx FROM steps').get();
      const maxStepIdx = stepBoundary && typeof stepBoundary.maxIdx === 'number'
        ? stepBoundary.maxIdx
        : -1;
      const selectCols = [
        'idx',
        'step_type',
        cols.has('metadata') ? 'metadata' : 'NULL AS metadata',
        cols.has('step_payload') ? 'step_payload' : 'NULL AS step_payload',
      ].join(', ');
      const rows = db.prepare(
        `SELECT ${selectCols} FROM steps WHERE step_type IN (15, 132) AND idx > ? ORDER BY idx`
      ).all(maxUserIdx);

      const thinkingSteps = [];
      const usageByIdx = new Map();
      const toolCallsByIdx = new Map();
      const agentToolCalls = [];
      let latestReply = null;

      for (const row of rows) {
        if (!row) continue;
        if (row.step_type === 15) {
          const answer = row.step_payload == null ? '' : agentDisplayText(row.step_payload);
          latestReply = { idx: row.idx, answer };
          thinkingSteps.push({
            idx: row.idx,
            answer,
            summaries: row.step_payload == null ? [] : agentThinkingSummaries(row.step_payload),
          });
          if (row.step_payload != null) {
            extractStepToolCalls(15, row.step_payload).forEach((call, position) => {
              agentToolCalls.push({ stepIdx: row.idx, key: call.callId || `${row.idx}#${position}`, ...call });
            });
          }
          if (row.metadata != null) {
            const usage = readStoredAgentUsageFields(row.metadata);
            if (usage && Object.keys(usage).length > 0) {
              usageByIdx.set(row.idx, usage);
            }
          }
        } else if (row.step_type === 132 && row.step_payload != null) {
          const calls = extractStepToolCalls(132, row.step_payload);
          if (calls.length > 0) {
            toolCallsByIdx.set(row.idx, calls[0]);
          }
        }
      }

      // Only ACP turn startup needs older IDs for replay suppression. The current
      // turn was decoded above. Node 22.12 lacks StatementSync.iterate(), so
      // read bounded pages by step index, retaining only IDs between pages.
      let historicalToolCallIds;
      if (Number.isInteger(historyAfter) && historyAfter < maxUserIdx && cols.has('step_payload')) {
        historicalToolCallIds = new Set();
        const history = db.prepare(
          'SELECT idx, step_type, step_payload FROM steps WHERE idx > ? AND idx < ? '
          + 'AND step_type IN (15, 132) AND step_payload IS NOT NULL ORDER BY idx LIMIT ?'
        );
        const pageSize = 64;
        let cursor = historyAfter;
        while (cursor < maxUserIdx) {
          const page = history.all(cursor, maxUserIdx, pageSize);
          for (const row of page) {
            for (const call of extractStepToolCalls(row.step_type, row.step_payload)) {
              if (call.callId) historicalToolCallIds.add(call.callId);
            }
          }
          if (page.length < pageSize) break;
          cursor = page.at(-1).idx;
        }
      }

      let backgroundTasks;
      if (printTurn) {
        // A late write may follow the pre-send snapshot but precede this user.
        // Without a known boundary only accept steps observed on this stream.
        const { priorMaxIdx, userIdx, toolSteps } = printTurn;
        const confirmed = priorMaxIdx === -1 || userIdx >= 0
          || (Number.isInteger(priorMaxIdx) && maxUserIdx > priorMaxIdx);
        const boundary = Math.max(priorMaxIdx ?? -1, userIdx, maxUserIdx);
        backgroundTasks = readBackgroundTasks(db, boundary, undefined, cols, confirmed ? undefined : toolSteps);
      } else if (taskCallIds || Number.isInteger(tasksAfter)) {
        // ACP can still own jobs from earlier turns.
        backgroundTasks = readBackgroundTasks(db, tasksAfter, taskCallIds, cols);
      }
      return {
        conversationId: normalizedId,
        ...(backgroundTasks !== undefined && { backgroundTasks }),
        maxUserIdx,
        maxStepIdx,
        latestReply,
        thinkingSteps,
        usageByIdx,
        toolCallsByIdx,
        storedToolCallIds: new Set([...toolCallsByIdx.values()].map(call => call.callId).filter(Boolean)),
        historicalToolCallIds,
        agentToolCalls,
      };
    } catch {
      return null;
    }
  });
}

const TOOL_PATH_KEYS = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'TargetFile',
  'targetFile',
  'AbsolutePath',
  'File',
];

function extractComparableToolPath(params) {
  if (!params || typeof params !== 'object') return '';
  for (const key of TOOL_PATH_KEYS) {
    if (typeof params[key] === 'string' && params[key]) {
      return params[key];
    }
  }
  return '';
}

function mergeToolInputParams(streamParams, storedParams) {
  const base = streamParams && typeof streamParams === 'object' && !Array.isArray(streamParams)
    ? streamParams
    : {};
  if (!storedParams || typeof storedParams !== 'object' || Array.isArray(storedParams)) {
    return base;
  }
  return { ...base, ...storedParams };
}

function jsonValuesEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key) || !jsonValuesEqual(a[key], b[key])) return false;
  }
  return true;
}

/**
 * Reads agent thinking steps and user step presence from a conversation SQLite snapshot.
 *
 * @param {string} convId Conversation UUID.
 * @param {string} [cliHome] Optional home directory override.
 * @returns {{ steps: Array<{ idx: number, answer: string|null, summaries: string[] }>, hasUserSteps: boolean }|null} stored thinking steps or null when unavailable
 */
export function readStoredThinkingSteps(convId, cliHome) {
  return withConversationSnapshot(convId, cliHome, 'thinking summaries unavailable', (db) => {
    const userBoundary = db.prepare(
      'SELECT MAX(idx) AS maxUserIdx FROM steps WHERE step_type = 14'
    ).get();
    const minIdx = userBoundary && typeof userBoundary.maxUserIdx === 'number'
      ? userBoundary.maxUserIdx
      : -1;
    const rows = db.prepare(
      'SELECT idx, step_payload FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx'
    ).all(minIdx);
    const steps = [];
    for (const row of rows) {
      if (!row || row.step_payload == null) continue;
      steps.push({
        idx: row.idx,
        answer: agentDisplayText(row.step_payload),
        summaries: agentThinkingSummaries(row.step_payload),
      });
    }
    return { steps, hasUserSteps: minIdx >= 0 };
  });
}

/**
 * Plugin Thinking flag. Java sends a boolean and treats null as enabled
 * (`thinking == null || thinking` in MarkerCliBridge). Explicit false,
 * "false", 0, and "0" turn summaries off. A missing value stays on.
 * @param {unknown} value
 * @returns {boolean}
 */
export function thinkingEnabled(value) {
  return !(value === false || value === 'false' || value === 0 || value === '0');
}

/**
 * Suffix of a stored thinking summary that was not emitted yet.
 * A longer value that still starts with `previous` is the same paragraph
 * growing in place. Anything else is a replacement and is emitted whole.
 * @param {string} previous
 * @param {string} next
 * @returns {string}
 */
export function thinkingSummaryDelta(previous, next) {
  if (!next) return '';
  if (!previous) return next;
  if (next.startsWith(previous)) return next.slice(previous.length);
  return next;
}

/**
 * Runs one Gemini CLI turn, streaming NDJSON events onto the bridge marker protocol with idle-silence reaping and activity checks.
 * @param {object} [options] Turn configuration options.
 * @param {string} options.message Prompt text for the turn.
 * @param {string} [options.sessionId] Existing conversation UUID to resume.
 * @param {string} [options.cwd] Clamped working directory path.
 * @param {string} [options.model] Full catalog model slug.
 * @param {string} [options.reasoningEffort] Reasoning effort tier (accepted for compatibility).
 * @param {Array} [options.attachments] Image attachments to materialize.
 * @param {string} [options.requestedCwd] Working directory requested before clamping.
 * @param {string} [options.permissionMode] Unified permission mode identifier.
 * @param {boolean} [options.sandbox] Independent terminal isolation switch.
 * @param {boolean} [options.geminiSandbox] Sandbox switch from the Java bridge.
 * @param {string} [options.cliHome] Optional home directory override.
 * @param {unknown} [options.thinking] Plugin Thinking flag.
 * @param {number} [options.postResultKillDelayMs] Grace period in ms after terminal result before killing a lingering child.
 * @param {{signal?: AbortSignal, onBackgroundTasks?: (sessionId: string, tasks: object[]) => void}} [control] Turn callbacks.
 * @returns {Promise<{outcome: string, sessionId?: string, error?: string}>} Result when the turn stream closes.
 */
export async function sendMessage({
  message,
  sessionId = '',
  cwd = '',
  model = '',
  reasoningEffort = '',
  attachments = [],
  requestedCwd = '',
  permissionMode = '',
  sandbox = false,
  geminiSandbox,
  cliHome = '',
  thinking,
  postResultKillDelayMs,
} = {}, { signal, onBackgroundTasks } = {}) {
  if (signal?.aborted) return { outcome: 'cancelled' };
  const rejection = rejectInvalidGeminiResume(sessionId);
  if (rejection) return rejection;
  beginStream();
  const showThinking = thinkingEnabled(thinking);

  let streamEnded = false;
  let backgroundSession;
  let backgroundSignature = '[]';
  const clearBackgroundTasks = () => {
    if (backgroundSession) onBackgroundTasks(backgroundSession, []);
    backgroundSession = undefined;
    backgroundSignature = '[]';
  };
  const emitStreamEndOnce = () => {
    if (streamEnded) return;
    streamEnded = true;
    clearBackgroundTasks();
    endStream();
  };

  let hadResult = false;
  let failureEmitted = false;
  let turnError;
  // Only agent text from the bound conversation can match result.response.
  let emittedAgentText = '';
  const emittedTextByStep = new Map();
  let lastAgentStepIndex = null;
  let lastAgentStepText = '';
  let unindexedToolPrefix = '';
  // Print mode writes the soft-deny explanation only on stderr, then reports
  // SUCCESS with an empty response. Hold that tail until the result (or the
  // process close, if the notice arrives after the result line).
  let stderrText = '';
  // Absolute stderr offsets: everything seen so far, and the end of the last notice given to a tool.
  let stderrSeenLength = 0;
  let stderrUsedLength = 0;
  // Stderr from offset `from` on, widened to that line's start so a notice split
  // across two reads stays whole, minus anything already given to a tool.
  const stderrSince = (from) => {
    const base = stderrSeenLength - stderrText.length;
    const lineStart = stderrText.lastIndexOf('\n', Math.max(0, from - base) - 1) + 1;
    return stderrText.slice(Math.max(lineStart, stderrUsedLength - base));
  };
  let deniedToolText = '';
  let emptyAnswerPending = false;
  let successReady = false;
  let successFooterEmitted = false;
  let successSessionId = '';
  const emitSuccessFooter = () => {
    if (!successReady || successFooterEmitted) return;
    successFooterEmitted = true;
    console.log(JSON.stringify({ success: true, sessionId: successSessionId }));
  };
  const noteToolDenial = (text, isError) => {
    if (!isError) return;
    const value = String(text || '').trim();
    if (!value) return;
    if (/user denied permission|auto-denied|headless mode cannot prompt|permission check failed/i.test(value)) {
      deniedToolText = value;
    }
  };
  const stepUsage = createStepUsageTracker(emitUsage);
  const emitFailure = (errorText, details) => {
    if (failureEmitted || hadResult) return;
    failureEmitted = true;
    const formatted = formatGeminiError(errorText);
    turnError = formatted;
    emitSendError(formatted, 'gemini');
    console.log(JSON.stringify({ success: false, error: formatted, details }));
  };

  let promptText = message || '';
  let imagePaths = [];

  // Silence-window reap state. The timer is armed only after a successful
  // spawn (onSpawn), reset by every parsed stdout line, and cleared in the
  // finally below — a reap timer firing on a finished turn is a defect.
  const idleReapMinutes = parseIdleReapMinutes(process.env.GEMINI_IDLE_REAP_MINUTES);
  const POST_RESULT_KILL_DELAY_MS = 2000;
  const parsedKillDelay = Number(postResultKillDelayMs);
  const resolvedPostResultKillDelayMs = Number.isFinite(parsedKillDelay) && parsedKillDelay >= 0
    ? parsedKillDelay
    : POST_RESULT_KILL_DELAY_MS;
  let reapChild = null;
  const stopPrint = () => killChildTree(reapChild, 'gemini');
  signal?.addEventListener('abort', stopPrint, { once: true });
  let reapTimer = null;
  const clearIdleReapTimer = () => {
    if (reapTimer !== null) {
      clearTimeout(reapTimer);
      reapTimer = null;
    }
  };
  let postResultKillTimer = null;
  const clearPostResultKillTimer = () => {
    if (postResultKillTimer !== null) {
      clearTimeout(postResultKillTimer);
      postResultKillTimer = null;
    }
  };
  const schedulePostResultKill = () => {
    clearPostResultKillTimer();
    postResultKillTimer = setTimeout(() => {
      postResultKillTimer = null;
      const alive = Boolean(reapChild && reapChild.exitCode === null && reapChild.signalCode === null);
      if (alive) {
        console.error('[gemini] post-result idle reap (process terminated; result already handled)');
        killChildTree(reapChild, 'gemini');
      }
      if (!emptyAnswerPending) {
        emitStreamEndOnce();
      }
    }, resolvedPostResultKillDelayMs);
    postResultKillTimer.unref?.();
  };
  // Declared beside the reap timer so the finally block can stop it. A const
  // inside the try is not visible there, and a leftover interval exits the
  // process with a failure after a successful turn.
  let thinkingPollTimer = null;
  const stopThinkingPoll = () => {
    if (thinkingPollTimer !== null) {
      clearInterval(thinkingPollTimer);
      thinkingPollTimer = null;
    }
  };
  try {
    // EVERYTHING between beginStream() and the spawn stays inside this try:
    // a throw here (CLI resolution, path/attachment work, ...) must still
    // produce a well-formed stream with [SEND_ERROR] + [STREAM_END].
    try {
      // A rejected attachment must never vanish silently: one visible notice
      // per rejection, emitted as the leading content delta before the turn's
      // own answer (same channel as the workspace-substitution notice).
      for (const { name, reason } of collectAttachmentRejections(attachments)) {
        console.error(`[gemini] attachment not delivered: ${name} (${reason})`);
        emitJsonStringMarker(
          '[CONTENT_DELTA]',
          `[Notice] Attachment not delivered: "${name}" (${reason}).\n\n`
        );
      }

      imagePaths = await materializeImageAttachments(attachments);
      if (imagePaths.length > 0) {
        promptText = buildReadPathPromptWithImages(promptText, imagePaths);
        logDebug('image attachments', imagePaths.length, imagePaths);
      }
    } catch (err) {
      // Images never block the turn: continue without them.
      console.error('[Gemini] failed to materialize image attachments:', err?.message || err);
    }
    signal?.throwIfAborted();
    promptText = reformatFileLineReferences(promptText);

    const bin = resolveGeminiCliPath();
    const args = buildGeminiArgs({
      sessionId,
      model,
      permissionMode,
      sandbox: Boolean(geminiSandbox ?? sandbox),
    });

    const env = applyAgyNoAutoUpdate(process.env);
    const home = env.HOME || env.USERPROFILE || homedir();
    enrichPathWithBinDirs(env, commonCliBinDirs(home));

    const workCwd = selectWorkingDirectory(cwd);
    const requestedRaw = normalizeSentinelPath(requestedCwd || cwd);
    // A relative requestedCwd means "relative to the workspace the turn runs
    // in", and ANY request needs normalizing before comparing: resolve()
    // handles both relative and absolute forms, stripping trailing separators
    // and collapsing . / .. — so "/proj/sub/" compares equal to the resolve()d
    // workCwd "/proj/sub" instead of reading as a substitution.
    const requested = requestedRaw ? resolve(workCwd, requestedRaw) : '';

    if (requested && normalizePathForComparison(workCwd) !== normalizePathForComparison(requested)) {
      const reason = classifyWorkspaceSubstitutionReason(requested);
      const notice = `[Notice] Working directory substituted: requested "${requested}", using "${workCwd}" (${reason}).\n\n`;
      emitJsonStringMarker('[CONTENT_DELTA]', notice);
    }

    const requestedSessionId = normalizeConversationId(sessionId);
    let polledSessionId = requestedSessionId;
    let streamConversationConfirmed = false;
    let conversationGeneration = 0;
    const retiredConversationIds = new Set();
    if (requestedSessionId) {
      emitSessionId(requestedSessionId);
    }

    logDebug('spawn', bin, args.slice(0, 2).join(' '), `promptLen=${String(promptText || '').length}`, `cwd=${workCwd}`);

    // step_index values whose tool_use marker was already emitted — tool steps
    // report ACTIVE then DONE/ERROR for the same index.
    const emittedToolUseIds = new Set();
    const emittedToolResultIds = new Set();
    const toolStates = new Map();
    // stdout step index -> key of the agent-row call lent to it until its own tool row commits.
    const borrowedCallKeyByStep = new Map();
    const streamAgentStepIndices = new Set();
    let streamUserStepIdx = -1;
    // stderr offset at each tool's ACTIVE step: its notice can only come after that.
    const toolStderrStart = new Map();
    // shortcut: a tool first seen already finished has no start, so a notice that landed after
    // the previous tool ended goes to it, and a notice split around a later tool's start goes to
    // that later tool; agy's stdout/stderr order is unknown, revisit with live captures.
    const takeDenyNotice = (toolIndex) => {
      const text = stderrSince(toolStderrStart.get(toolIndex) ?? stderrUsedLength);
      const textStart = stderrSeenLength - text.length;
      let lineEnd = 0;
      // One notice line per tool; the next tool starts after that line.
      for (const line of text.split('\n')) {
        lineEnd += line.length + 1;
        const notice = extractHeadlessDenyNotice(line);
        if (notice) {
          stderrUsedLength = textStart + Math.min(lineEnd, text.length);
          return notice;
        }
      }
      return '';
    };
    // FIFO of tool_use ids minted without a step_index whose terminal state
    // has not arrived yet. Interleaved unnamed tools (ACTIVE A, ACTIVE B,
    // DONE A, ERROR B) pair in start order, not "most recent wins".
    const pendingUnnamedToolIds = [];
    const pairToolId = (stepIndex, terminal) => {
      if (stepIndex !== undefined && stepIndex !== null) {
        return conversationGeneration ? `${conversationGeneration}:${stepIndex}` : String(stepIndex);
      }
      if (terminal && pendingUnnamedToolIds.length) return pendingUnnamedToolIds.shift();

      // A terminal-only step gets its own ID without leaving an open entry.
      const id = `tool-${emittedToolUseIds.size + 1}`;
      if (!terminal) pendingUnnamedToolIds.push(id);
      return id;
    };

    const activeInvokeSubagentCalls = new Set();
    const subagentStartTimes = new Map();
    const deferredInvokeSubagentCalls = new Set();
    const trackedSubagentConversationIds = new Set();
    // SQLite stores agent snapshots. Stream deltas need their own cursor so
    // a poll that gets ahead of stdout does not consume the same prefix twice.
    const thinkingByStep = new Map();
    let thinkingEndsWithNewline = true;
    let lastThinkingPollStamp = '';
    let lastThinkingReadAt = 0;
    let cachedDbSnapshot = null;
    // An unreadable resume database is distinct from a known empty one (-1).
    let preseededMaxStepIdx;
    const taskToolSteps = new Set();
    let taskEvidenceChanged = false;
    const turnBoundary = (snapshot, convId = polledSessionId) => Math.max(
      convId === requestedSessionId ? preseededMaxStepIdx ?? -1 : -1,
      convId === polledSessionId ? streamUserStepIdx : -1,
      snapshot?.conversationId === convId ? snapshot.maxUserIdx : -1,
    );
    // A row can commit after our pre-send read and still belong to the previous turn.
    const hasStoredTurnBoundary = (snapshot) => snapshot.conversationId !== requestedSessionId
      || (preseededMaxStepIdx ?? -1) < 0 || Math.max(snapshot.maxUserIdx, streamUserStepIdx) > preseededMaxStepIdx;
    let lastWatchedStepKey = '';
    // Every read copies the whole conversation DB, so reads are spaced out.
    const THINKING_POLL_MS = 500;
    // A little under the interval, so timer jitter never makes a tick skip its read.
    const THINKING_MIN_READ_GAP_MS = THINKING_POLL_MS - 50;
    const turnStartMs = Date.now();
    const trackedWorkCwd = (normalizeSentinelPath(cwd) || process.env.IDEA_PROJECT_PATH || process.env.PROJECT_PATH)
      ? workCwd
      : '';
    const turnActivityState = {
      turnStartedAt: turnStartMs,
      lastDbSig: null,
      lastWorkCwdSig: null,
      initialized: false,
    };
    isTurnActivityLive({
      sessionId: requestedSessionId,
      cliHome,
      workCwd: trackedWorkCwd,
      silenceMs: 0,
      now: turnStartMs,
      state: turnActivityState,
    });
    turnActivityState.initialized = true;

    const armIdleReapTimer = () => {
      clearIdleReapTimer();
      if (idleReapMinutes <= 0) return;
      reapTimer = setTimeout(reapHungTurn, idleReapMinutes * 60 * 1000);
      // The child's pipes keep the loop alive while the turn runs; unref only
      // stops an armed timer from delaying a runner that is done otherwise.
      reapTimer.unref?.();
    };
    // Last time the CLI itself showed life (stdout line, stderr, stored thinking).
    // Deferrals in reapHungTurn deliberately do not move it.
    let lastCliActivityAt = Date.now();
    const resetIdleReapTimer = () => {
      lastCliActivityAt = Date.now();
      if (reapTimer !== null) {
        armIdleReapTimer();
      }
    };

    const emitThinking = (text) => {
      if (!text) return;
      thinkingEndsWithNewline = text.endsWith('\n');
      resetIdleReapTimer();
      emitJsonStringMarker('[THINKING_DELTA]', text);
    };

    const emitStepThinking = (key, snapshot, delta, stored = false) => {
      if (!showThinking || (!snapshot && !delta)) return;
      const progress = thinkingByStep.get(key) ?? { stream: '', stored: '' };
      const full = typeof delta === 'string' && delta ? progress.stream + delta : snapshot;
      if (typeof full !== 'string') return;
      const ownKey = stored ? 'stored' : 'stream';
      const prevOwn = progress[ownKey];
      // Do not rewind a source's own cursor on a delayed shorter snapshot.
      if (prevOwn.startsWith(full)) return;
      const other = stored ? progress.stream : progress.stored;
      progress[ownKey] = full;
      thinkingByStep.set(key, progress);
      if (other.startsWith(full)) return;
      // Only borrow the other source's prefix when this payload extends it;
      // divergent SQLite summaries and stdout text must keep separate cursors.
      const base = full.startsWith(other) && other.length > prevOwn.length ? other : prevOwn;
      const novel = thinkingSummaryDelta(base, full);
      if (!novel) return;
      const divergentFromOther = !other || !full.startsWith(other);
      // Separate divergent SQLite summaries and stdout thinking in either arrival order
      // without adding newlines between independent stream-only steps (where other is empty).
      const separate = (stored || Boolean(other)) && !prevOwn && !thinkingEndsWithNewline
        && !novel.startsWith('\n') && divergentFromOther;
      emitThinking(separate ? '\n' + novel : novel);
    };

    const summarizeStoredStep = (step, streamed) => {
      const answer = typeof step.answer === 'string' ? step.answer.trim() : '';
      const parts = [];
      for (const summary of step.summaries) {
        const trimmed = typeof summary === 'string' ? summary.trim() : '';
        if (!trimmed) continue;
        if (answer && trimmed === answer) continue;
        if (streamed && trimmed === streamed) continue;
        parts.push(trimmed);
      }
      return parts.join('\n');
    };

    const emitStoredThinkingFromSnapshot = (convId, stored, streamedAnswer) => {
      if (!showThinking || !stored || !Array.isArray(stored.thinkingSteps)) return;
      if (!hasStoredTurnBoundary(stored)) return;
      const boundary = turnBoundary(stored, convId);
      const streamed = typeof streamedAnswer === 'string' ? streamedAnswer.trim() : '';
      for (const step of stored.thinkingSteps) {
        if (step.idx <= boundary) continue;
        emitStepThinking('agent_response:' + step.idx, summarizeStoredStep(step, streamed), null, true);
      }
    };

    const resolveStoredToolCall = ({ stepIndex, toolName, streamParams, snapshot }) => {
      if (!snapshot || snapshot.conversationId !== polledSessionId || typeof stepIndex !== 'number') return null;
      const boundary = turnBoundary(snapshot);
      borrowedCallKeyByStep.delete(stepIndex);
      if (stepIndex <= boundary) {
        return null;
      }
      const exactCall = snapshot.toolCallsByIdx?.get(stepIndex);
      if (exactCall) {
        // The tool's own row can fill a missing name. A conflicting name
        // rules out enrichment from any other call for this index.
        return !toolName || exactCall.name === toolName ? exactCall : null;
      }
      // On resume, a late model row can still belong to the previous user.
      // A path match alone cannot establish turn ownership.
      if (!toolName || !hasStoredTurnBoundary(snapshot)) return null;
      const calls = Array.isArray(snapshot.agentToolCalls) ? snapshot.agentToolCalls : [];
      // Only the immediately preceding model step can have requested this
      // tool. A sparse older row may still contain an abandoned call.
      const caller = snapshot.thinkingSteps.findLast(step => step.idx < stepIndex);
      if (!caller || caller.idx <= boundary) return null;
      for (const idx of streamAgentStepIndices) {
        // SQLite may still be missing the model step that stdout already saw.
        if (idx > caller.idx && idx < stepIndex) return null;
      }
      const lentElsewhere = new Set(borrowedCallKeyByStep.values());
      const streamPath = extractComparableToolPath(streamParams);
      const streamEntries = streamParams && typeof streamParams === 'object' && !Array.isArray(streamParams)
        ? Object.entries(streamParams)
        : [];
      let match = null;
      for (const call of calls) {
        if (call.stepIdx !== caller.idx || call.name !== toolName || lentElsewhere.has(call.key)
          || (call.callId && snapshot.storedToolCallIds.has(call.callId))) continue;
        const callInput = call.input;
        const callPath = extractComparableToolPath(callInput);
        if (streamPath && callPath && streamPath !== callPath) continue;
        const sharedEntries = streamEntries.filter(([key]) => Object.hasOwn(callInput, key));
        if (sharedEntries.some(([key, value]) => !jsonValuesEqual(value, callInput[key]))) continue;
        // An unknown argument does not rule this call out. Count it when
        // checking ambiguity, but require positive evidence before borrowing.
        if (match) return null;
        match = { call, agrees: sharedEntries.length > 0 || (streamPath && streamPath === callPath) };
      }
      if (!match?.agrees) return null;
      borrowedCallKeyByStep.set(stepIndex, match.call.key);
      return match.call;
    };

    const reconcileToolInputs = (snapshot) => {
      if (!snapshot) return;
      // Tools with their own row go first, so the calls they claim are free to re-lend.
      const entries = [...toolStates.entries()].sort(([, a], [, b]) =>
        Number(!snapshot.toolCallsByIdx?.has(a.stepIndex)) - Number(!snapshot.toolCallsByIdx?.has(b.stepIndex)));
      for (const [toolIndex, toolState] of entries) {
        // stdout can settle a tool before SQLite commits its full arguments.
        // A later snapshot still updates that tool_use without replaying its result.
        const storedCall = resolveStoredToolCall({
          stepIndex: toolState.stepIndex,
          toolName: toolState.streamToolName,
          streamParams: toolState.streamParams,
          snapshot,
        });
        // A newer caller or user boundary can invalidate an earlier match.
        if (!storedCall && !toolState.hadStoredCall) continue;
        toolState.hadStoredCall = Boolean(storedCall);
        const toolName = toolState.streamToolName || storedCall?.name || 'tool';
        const resolvedInput = mergeToolInputParams(toolState.streamParams, storedCall?.input);
        if (toolState.toolName !== toolName || !jsonValuesEqual(toolState.emittedInput, resolvedInput)) {
          toolState.toolName = toolName;
          toolState.emittedInput = resolvedInput;
          emitToolUseMessage({ id: toolIndex, name: toolName, input: resolvedInput });
        }
      }
    };

    const emitSettledDbUsages = (snapshot) => {
      if (!snapshot || snapshot.conversationId !== polledSessionId) return;
      const boundary = turnBoundary(snapshot);
      for (const [idx, usage] of snapshot.usageByIdx) {
        if (idx <= boundary) continue;
        // A higher index can arrive before the preceding step's terminal update.
        // Keep partial counters open for that update instead of publishing zeros.
        if (!stepUsage.isSettled(idx, usage)) continue;
        if (hasStoredTurnBoundary(snapshot) || streamAgentStepIndices.has(idx)) stepUsage.emitStored(idx, usage);
      }
    };

    const finishConversationUsage = (snapshot) => {
      const boundary = turnBoundary(snapshot);
      const hasUserBoundary = snapshot && hasStoredTurnBoundary(snapshot);
      for (const [idx, usage] of snapshot?.usageByIdx ?? []) {
        if (idx > boundary && (hasUserBoundary || streamAgentStepIndices.has(idx))) {
          stepUsage.emitStored(idx, usage);
        }
      }
      stepUsage.finishStream(boundary, snapshot?.usageByIdx, hasUserBoundary, streamAgentStepIndices);
      return boundary;
    };

    const capturePreSendBoundary = (convIdRaw) => {
      const convId = normalizeConversationId(convIdRaw);
      if (!convId) return;
      const rawSig = getConversationDbSignature(convId, cliHome);
      if (!rawSig) return;
      const stored = readTurnStoredSnapshot(convId, cliHome);
      if (!stored) return;
      preseededMaxStepIdx = stored.maxStepIdx;
      lastThinkingPollStamp = `${convId}|${rawSig}`;
      cachedDbSnapshot = stored;
    };

    // Field 20.3 is the narration, and `step_type = 15/132` blobs carry the
    // unstripped tool arguments (`Target`, `Replacement`, etc.) plus per-step usage
    // that agy omits or defers on stream-json stdout. `force` bypasses the
    // unchanged-file skip so terminal reads never miss the latest DB write;
    // `unthrottled` skips only the time throttle.
    // A missing database is not an error: a new conversation has no file
    // until agy creates it.
    const pollStoredThinking = (convIdRaw, streamedAnswer, force = false, unthrottled = false) => {
      const convId = normalizeConversationId(convIdRaw);
      if (!convId) return null;
      const sameConversation = cachedDbSnapshot?.conversationId === convId;
      const rawSig = getConversationDbSignature(convId, cliHome);
      if (!rawSig) return sameConversation ? cachedDbSnapshot : null;
      const stamp = `${convId}|${rawSig}`;
      if (!force && !taskEvidenceChanged && stamp === lastThinkingPollStamp && cachedDbSnapshot) {
        // A new stdout step can settle usage already present in the last read.
        if (unthrottled) emitSettledDbUsages(cachedDbSnapshot);
        return cachedDbSnapshot;
      }
      if (!force && !unthrottled && sameConversation && Date.now() - lastThinkingReadAt < THINKING_MIN_READ_GAP_MS) {
        return cachedDbSnapshot;
      }
      lastThinkingReadAt = Date.now();
      const stored = readTurnStoredSnapshot(convId, cliHome, {
        printTurn: onBackgroundTasks && {
          priorMaxIdx: convId === requestedSessionId ? preseededMaxStepIdx : -1,
          userIdx: convId === polledSessionId ? streamUserStepIdx : -1,
          toolSteps: taskToolSteps,
        },
      });
      if (!stored) return sameConversation ? cachedDbSnapshot : null;
      taskEvidenceChanged = false;
      if (stored.backgroundTasks && !streamEnded) {
        const next = JSON.stringify(stored.backgroundTasks);
        if (next !== backgroundSignature) {
          onBackgroundTasks(convId, stored.backgroundTasks);
          backgroundSession = stored.backgroundTasks.length ? convId : undefined;
          backgroundSignature = next;
        }
      }
      const hadPriorStamp = Boolean(lastThinkingPollStamp);
      const stampChanged = stamp !== lastThinkingPollStamp;
      lastThinkingPollStamp = stamp;
      cachedDbSnapshot = stored;
      if (hadPriorStamp && stampChanged) {
        resetIdleReapTimer();
      }
      emitStoredThinkingFromSnapshot(convId, stored, streamedAnswer);
      reconcileToolInputs(stored);
      emitSettledDbUsages(stored);
      return stored;
    };

    if (requestedSessionId) {
      capturePreSendBoundary(requestedSessionId);
    }

    // DONE may precede the commit that moves a command to the background.
    let watchTasks = false;
    const needsIdleDbReads = () => showThinking || watchTasks || backgroundSession || emittedToolUseIds.size > emittedToolResultIds.size;

    // Print mode stays quiet while the model is only thinking or waiting on a tool,
    // so a poll updates stored thinking, enriched tool inputs, and step usage
    // before the next stdout event arrives.
    const ensureThinkingPoll = () => {
      const tick = () => {
        if (hadResult || failureEmitted) {
          stopThinkingPoll();
          return;
        }
        if (!needsIdleDbReads()) return;
        // Before init a fresh turn has no id; the newest DB in the shared folder may be another window's.
        const targetId = polledSessionId;
        if (targetId) {
          pollStoredThinking(targetId, emittedAgentText, false);
        }
      };
      tick();
      if (thinkingPollTimer === null) {
        thinkingPollTimer = setInterval(tick, THINKING_POLL_MS);
        thinkingPollTimer.unref?.();
      }
    };

    // A tool whose ACTIVE step never gets a terminal state (turn aborted
    // mid-tool, stream closed early) must not leave a dangling tool bubble:
    // close every unresolved tool_use with an error result before the stream
    // ends.
    const flushUnresolvedTools = () => {
      const targetId = polledSessionId;
      if (targetId && emittedToolUseIds.size > emittedToolResultIds.size) {
        pollStoredThinking(targetId, emittedAgentText, true, true);
      }
      const open = [...emittedToolUseIds].filter((id) => !emittedToolResultIds.has(id));
      // A notice most likely explains the latest tool that started before it, so newest asks first.
      const notices = new Map(open.slice().reverse().map((id) => [id, takeDenyNotice(id)]));
      for (const id of open) {
        emittedToolResultIds.add(id);
        const content = notices.get(id) || 'interrupted';
        noteToolDenial(content, true);
        emitToolResultMessage({ toolUseId: id, content, isError: true });
      }
      activeInvokeSubagentCalls.clear();
      subagentStartTimes.clear();
      deferredInvokeSubagentCalls.clear();
    };

    // A rotation first reported by the result keeps the streamed answer, so
    // result.response is reconciled against what the user already saw.
    const bindConversation = (convId, keepStreamedText = false) => {
      if (!convId || convId === polledSessionId) return;
      if (polledSessionId) {
        // Keep already delivered output, but never use another conversation's
        // step numbers to identify tools, boundaries, or the context snapshot.
        flushUnresolvedTools();
        // The old conversation can commit its last counters after our latest read.
        const finalSnapshot = pollStoredThinking(polledSessionId, emittedAgentText, true, true);
        finishConversationUsage(finalSnapshot?.conversationId === polledSessionId ? finalSnapshot : null);
        retiredConversationIds.add(polledSessionId);
        clearBackgroundTasks();
        conversationGeneration += 1;
        toolStates.clear();
        watchTasks = false;
        taskToolSteps.clear();
        taskEvidenceChanged = false;
        borrowedCallKeyByStep.clear();
        toolStderrStart.clear();
        pendingUnnamedToolIds.length = 0;
        streamUserStepIdx = -1;
        streamAgentStepIndices.clear();
        stepUsage.resetConversation();
        emittedTextByStep.clear();
        lastAgentStepIndex = null;
        if (!keepStreamedText) {
          emittedAgentText = '';
          lastAgentStepText = '';
          unindexedToolPrefix = '';
        }
        lastWatchedStepKey = '';
        thinkingByStep.clear();
        cachedDbSnapshot = null;
        lastThinkingPollStamp = '';
      }
      polledSessionId = convId;
      turnActivityState.lastDbSig = getConversationDbSignature(convId, cliHome);
      // The Java bridge takes the live conversation binding from this marker.
      emitSessionId(convId);
    };

    // Reap decision: no parsed stream line arrived within the window. Kill
    // the detached process group FIRST (the close event that follows lands
    // on an already-failing stream), then exactly one actionable error, then
    // close dangling tool bubbles and end the stream exactly once.
    function reapHungTurn() {
      clearIdleReapTimer();
      if (!hadResult && !failureEmitted) {
        const now = Date.now();
        const silenceMs = idleReapMinutes * 60 * 1000;
        const activeSessionId = polledSessionId;
        // Project file changes cannot be told apart from the user's own edits in the
        // IDE, so they may only extend a silent turn up to WORK_CWD_MAX_SILENCE_WINDOWS.
        const workCwdMayDefer = now - lastCliActivityAt < silenceMs * WORK_CWD_MAX_SILENCE_WINDOWS;
        let hasLiveActivity = isTurnActivityLive({
          sessionId: activeSessionId,
          cliHome,
          workCwd: workCwdMayDefer ? trackedWorkCwd : '',
          silenceMs,
          now,
          state: turnActivityState,
        });
        if (!hasLiveActivity && trackedSubagentConversationIds.size > 0) {
          for (const childId of trackedSubagentConversationIds) {
            if (isSubagentChildLive(childId, cliHome, idleReapMinutes, now)) {
              hasLiveActivity = true;
              break;
            }
          }
        }
        if (!hasLiveActivity && activeInvokeSubagentCalls.size > 0) {
          const maxUnverifiedDeferralMs = idleReapMinutes * 60 * 1000 * 1.5;
          for (const toolIndex of activeInvokeSubagentCalls) {
            const startedAt = subagentStartTimes.get(toolIndex) ?? now;
            if (!deferredInvokeSubagentCalls.has(toolIndex) && (now - startedAt) < maxUnverifiedDeferralMs) {
              deferredInvokeSubagentCalls.add(toolIndex);
              hasLiveActivity = true;
            }
          }
        }
        if (hasLiveActivity) {
          turnActivityState.turnStartedAt = now;
          armIdleReapTimer();
          return;
        }
      }
      stopThinkingPoll();
      const alive = Boolean(reapChild && reapChild.exitCode === null && reapChild.signalCode === null);
      killChildTree(reapChild, 'gemini');
      if (hadResult || failureEmitted) {
        console.error('[gemini] post-result idle reap (process terminated; result already handled)');
        if (!emptyAnswerPending) {
          emitStreamEndOnce();
        }
        return;
      }
      // failureEmitted is set synchronously here, so the close handler that
      // fires a moment later cannot layer the generic NO_RESULT error on top.
      emitFailure(buildIdleReapMessage(idleReapMinutes, alive), { status: 'IDLE_REAP', idleMinutes: idleReapMinutes });
      flushUnresolvedTools();
      emitStreamEndOnce();
    }

    await runCliStreaming({
      bin,
      args,
      cwd: workCwd,
      env,
      label: 'gemini',
      // The turn's prompt travels on stdin as one NDJSON user message —
      // see buildGeminiArgs for why it can never ride argv.
      stdinData: buildGeminiStdinPayload(promptText),
      emitEndStream: false,
      onSpawn: (child) => {
        reapChild = child;
        lastCliActivityAt = Date.now();
        armIdleReapTimer();
        ensureThinkingPoll();
      },
      onError: (msg) => {
        if (signal?.aborted) return;
        // CLI-driven failures (spawn error or nonzero exit, both reported by
        // runCliStreaming through this callback) never override a result
        // already delivered; before a result they are authoritative and must
        // produce the final payload too — a silent dead turn with no JSON
        // footer is worse than a duplicated [SEND_ERROR].
        if (hadResult) {
          console.error('[gemini] post-result CLI error (ignored): ' + msg);
          return;
        }
        if (failureEmitted) return;
        // An old agy fails on flags it does not know; say so. Only the version verdict
        // is used: the verifier's help-flag checks were never run against a real agy.
        let hint = '';
        try {
          const verdict = verifyAgyBinary(bin, { env, timeout: 3000, versionOnly: true });
          if (verdict.reason === 'unsupported_version') hint = `\n\n${verdict.error}`;
        } catch (error) {
          console.error('[gemini] agy version probe failed:', error?.message || error);
        }
        emitFailure(msg + hint, { status: 'CLI_ERROR' });
      },
      onStderr: (text) => {
        if (signal?.aborted) return;
        if (text) {
          resetIdleReapTimer();
        }
        stderrText = (stderrText + text).slice(-8000);
        stderrSeenLength += String(text || '').length;
        if (!emptyAnswerPending) return;
        const notice = extractHeadlessDenyNotice(stderrText);
        if (!notice) return;
        emptyAnswerPending = false;
        emitJsonStringMarker('[CONTENT_DELTA]', notice);
        emitStreamEndOnce();
        emitSuccessFooter();
        schedulePostResultKill();
      },
      onCloseBeforeEnd: () => {
        flushUnresolvedTools();
        if (signal?.aborted) return;
        // A stream that closes with no result event and no reported error
        // would otherwise be a silent dead turn (exit 0, nothing rendered).
        if (!hadResult && !failureEmitted) {
          emitFailure('Gemini CLI ended without a result payload', { status: 'NO_RESULT' });
        }
        if (emptyAnswerPending) {
          emptyAnswerPending = false;
          const notice = extractHeadlessDenyNotice(stderrText) || deniedToolText;
          if (notice) emitJsonStringMarker('[CONTENT_DELTA]', notice);
          emitStreamEndOnce();
          emitSuccessFooter();
        }
        emitStreamEndOnce();
      },
      onLine: (line) => {
        if (signal?.aborted || hadResult || failureEmitted) return;
        if (!line || !line.trim()) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          console.error('[gemini] unparseable stream line:', String(line).slice(0, 500));
          return;
        }
        if (!event || typeof event !== 'object') return;

        // Evidence of life: EVERY parsed line (known or unknown event) resets
        // the silence window — silence is the only thing the watchdog ever
        // measures, so streaming output keeps a turn alive indefinitely.
        resetIdleReapTimer();

        if (event.event === 'init') {
          // bindConversation only announces IDs that have not already been bound.
          const initConvId = normalizeConversationId(event.conversation_id);
          if (retiredConversationIds.has(initConvId)) return;
          bindConversation(initConvId);
          if (initConvId) streamConversationConfirmed = true;
          ensureThinkingPoll();
        } else if (event.event === 'step_update') {
          const step = event.step_update;
          if (!step || typeof step !== 'object') return;

          const stepConvId = normalizeConversationId(step.conversation_id);
          if (stepConvId) {
            if (streamConversationConfirmed && stepConvId !== polledSessionId) return;
            bindConversation(stepConvId);
            streamConversationConfirmed = true;
          }
          const terminal = step.state === 'DONE' || step.state === 'ERROR';
          const numericIdx = typeof step.step_index === 'number' ? step.step_index : null;
          // Stdout can also replay steps from before the current user turn.
          // Filter them before they can emit text, tools, or counters.
          const previousStep = numericIdx !== null && (step.step_type === 'user_input'
            ? polledSessionId === requestedSessionId && numericIdx <= (preseededMaxStepIdx ?? -1)
            : numericIdx <= turnBoundary(cachedDbSnapshot));
          if (previousStep) return;
          const usageStepKey = stepUsage.record(step, terminal);
          if (numericIdx !== null) {
            const newUserBoundary = step.step_type === 'user_input' && step.step_index > streamUserStepIdx;
            const newModelStep = step.step_type === 'agent_response' && !streamAgentStepIndices.has(step.step_index);
            if (newUserBoundary) streamUserStepIdx = step.step_index;
            if (onBackgroundTasks && requestedSessionId && polledSessionId === requestedSessionId) {
              // The same DB bytes can now be attributed to this print turn.
              if (newUserBoundary) taskEvidenceChanged = true;
              if (streamUserStepIdx < 0 && step.step_type === 'tool' && !taskToolSteps.has(numericIdx)) {
                taskToolSteps.add(numericIdx);
                taskEvidenceChanged = true;
              }
            }
            if (step.step_type === 'agent_response') {
              streamAgentStepIndices.add(step.step_index);
            }
            if ((newUserBoundary || (newModelStep && borrowedCallKeyByStep.size > 0))
              && cachedDbSnapshot?.conversationId === polledSessionId) {
              if (newUserBoundary) emitStoredThinkingFromSnapshot(polledSessionId, cachedDbSnapshot, emittedAgentText);
              reconcileToolInputs(cachedDbSnapshot);
            }
          }
          ensureThinkingPoll();

          const watchedStep = step.step_type === 'agent_response'
            || step.step_type === 'tool'
            || step.step_type === 'error_message';
          // Once stdout usage is emitted it cannot be amended. Consult the DB
          // before settlement even when thinking and its periodic poll are off.
          // An earlier read (for a tool) may have cached only part of this step's counters.
          const settlesStreamUsage = terminal && stepUsage.needsSnapshot(usageStepKey,
            numericIdx === null ? undefined : cachedDbSnapshot?.usageByIdx.get(numericIdx));
          let currentDbSnapshot = cachedDbSnapshot;
          if (watchedStep && (step.step_type === 'tool' || settlesStreamUsage || needsIdleDbReads())) {
            // A step's first line (and any tool event) is read unthrottled so
            // stored thinking and full tool parameters precede the UI update.
            const stepKey = `${step.step_type}:${step.step_index}`;
            const newStep = stepKey !== lastWatchedStepKey;
            lastWatchedStepKey = stepKey;
            currentDbSnapshot = pollStoredThinking(
              polledSessionId,
              emittedAgentText,
              terminal,
              newStep || step.step_type === 'tool',
            );
          }

          // This event may itself have triggered the read that revealed a newer user row.
          if (numericIdx !== null && step.step_type !== 'user_input'
            && numericIdx <= turnBoundary(currentDbSnapshot)) return;

          // Emit thinking before the answer, but check tool completion before accepting tool deltas.
          if (step.step_type !== 'tool') {
            const key = `${step.step_type}:${step.step_index ?? ''}`;
            emitStepThinking(key, step.thinking, step.thinking_delta);
            // Without an index the next agent step reuses this key, even if
            // its first thinking snapshot is identical to the previous one.
            if (terminal && step.step_type === 'agent_response' && step.step_index == null) {
              thinkingByStep.delete(key);
            }
          }

          if (step.step_type === 'agent_response') {
            const hasStepIndex = step.step_index !== undefined && step.step_index !== null;
            // Late usage or thinking from an earlier step must not replace
            // the text used to fill the final response suffix.
            const olderStep = numericIdx !== null && lastAgentStepIndex !== null && numericIdx < lastAgentStepIndex;
            if (!olderStep && hasStepIndex && step.step_index !== lastAgentStepIndex) {
              lastAgentStepIndex = step.step_index;
              lastAgentStepText = emittedTextByStep.get(step.step_index) || '';
            }
            if (typeof step.text_delta === 'string' && step.text_delta) {
              emittedAgentText += step.text_delta;
              unindexedToolPrefix = '';
              const prefix = olderStep ? (emittedTextByStep.get(step.step_index) || '') : lastAgentStepText;
              const text = prefix + step.text_delta;
              if (!olderStep) lastAgentStepText = text;
              if (hasStepIndex) emittedTextByStep.set(step.step_index, text);
              emitJsonStringMarker('[CONTENT_DELTA]', step.text_delta);
            }
            if (terminal && usageStepKey !== null) {
              stepUsage.settle(usageStepKey, numericIdx, currentDbSnapshot?.usageByIdx.get(numericIdx));
            }
          } else if (step.step_type === 'tool') {
            // Live-verified shapes (agy 1.1.24, fixtures/):
            //   ACTIVE: { step_index, state:"ACTIVE", step_type:"tool", tool_name, tool_info:{ name, parameters } }
            //   DONE:   ... tool_info:{ name, parameters, output: "<string>" }
            //   ERROR:  ... tool_info:{ name, parameters, error:{ type:"TOOL_ERROR", message } }
            const toolIndex = pairToolId(step.step_index, terminal);
            const previousTool = toolStates.get(toolIndex);
            const completed = emittedToolResultIds.has(toolIndex);
            if (completed && step.state === 'ACTIVE') return;
            // Late terminal frames may fill arguments without restarting thinking or the final answer.
            const thinkingKey = 'tool:' + toolIndex;
            if (!completed) {
              // Only the first frame starts a tool. Even unindexed calls can finish after the answer.
              if (!previousTool && (numericIdx === null || lastAgentStepIndex === null || numericIdx >= lastAgentStepIndex)) {
                // A terminal-only, unnumbered tool has no ordering evidence.
                // Keep the possible prefix until the result confirms it.
                unindexedToolPrefix = terminal && numericIdx === null ? lastAgentStepText || unindexedToolPrefix : '';
                lastAgentStepIndex = null;
                lastAgentStepText = '';
              }
              emitStepThinking(thinkingKey, step.thinking, step.thinking_delta);
            }
            const streamToolName = step.tool_name || step.tool_info?.name || previousTool?.streamToolName || '';
            // Terminal events may repeat only the path; keep arguments already
            // delivered by ACTIVE while allowing newer fields to replace them.
            const toolParams = mergeToolInputParams(previousTool?.streamParams, step.tool_info?.parameters);

            const isKnownState = step.state === 'ACTIVE' || terminal;
            if (!isKnownState) {
              console.error(`[gemini] unknown tool step state: ${String(step.state)}`);
            }
            const storedCall = resolveStoredToolCall({
              stepIndex: numericIdx, toolName: streamToolName, streamParams: toolParams, snapshot: currentDbSnapshot,
            });
            const toolName = streamToolName || storedCall?.name || 'tool';
            const normalizedToolName = toolName.toLowerCase().trim();
            if (onBackgroundTasks && (normalizedToolName === 'run_command' || normalizedToolName === 'schedule')) {
              watchTasks = true;
            }
            if ((normalizedToolName === 'manage_subagent' || normalizedToolName === 'manage_subagents')
                && terminal) {
              applyManageSubagentLiveness(
                trackedSubagentConversationIds,
                extractToolResultText(step.tool_info?.output),
              );
            }
            if (normalizedToolName === 'invoke_subagent') {
              if (step.state === 'ACTIVE') {
                activeInvokeSubagentCalls.add(toolIndex);
                subagentStartTimes.set(toolIndex, Date.now());
                deferredInvokeSubagentCalls.delete(toolIndex);
              } else if (step.state === 'DONE') {
                activeInvokeSubagentCalls.delete(toolIndex);
                subagentStartTimes.delete(toolIndex);
                deferredInvokeSubagentCalls.delete(toolIndex);
                const outputText = extractToolResultText(step.tool_info?.output);
                for (const cid of extractSubagentConversationIds(outputText)) {
                  trackedSubagentConversationIds.add(cid);
                }
              } else if (step.state === 'ERROR') {
                activeInvokeSubagentCalls.delete(toolIndex);
                subagentStartTimes.delete(toolIndex);
                deferredInvokeSubagentCalls.delete(toolIndex);
                const err = step.tool_info?.error;
                const errorText = [
                  extractToolResultText(step.tool_info?.output),
                  typeof err?.message === 'string' ? err.message : '',
                ].filter(Boolean).join('\n');
                for (const cid of extractSubagentConversationIds(errorText)) {
                  trackedSubagentConversationIds.add(cid);
                }
              }
            }
            // Every known state introduces the tool once, and updates its tool_use
            // input in place if the DB snapshot later fills parameters stripped
            // from stream-json stdout (such as edit_file Target/Replacement).
            const resolvedToolParams = mergeToolInputParams(toolParams, storedCall?.input);
            if (isKnownState && !emittedToolUseIds.has(toolIndex)) {
              emittedToolUseIds.add(toolIndex);
              toolStates.set(toolIndex, {
                toolName,
                streamToolName,
                stepIndex: numericIdx,
                streamParams: toolParams,
                emittedInput: resolvedToolParams,
                hadStoredCall: Boolean(storedCall),
              });
              emitToolUseMessage({ id: toolIndex, name: toolName, input: resolvedToolParams });
              if (step.state === 'ACTIVE') toolStderrStart.set(toolIndex, stderrSeenLength);
            } else if (isKnownState && previousTool) {
              // A later terminal update can fill arguments without repeating the tool result.
              const changed = previousTool.toolName !== toolName || !jsonValuesEqual(previousTool.emittedInput, resolvedToolParams);
              previousTool.streamParams = toolParams;
              previousTool.toolName = toolName;
              previousTool.streamToolName = streamToolName;
              previousTool.hadStoredCall = Boolean(storedCall);
              if (changed) {
                previousTool.emittedInput = resolvedToolParams;
                emitToolUseMessage({ id: toolIndex, name: toolName, input: resolvedToolParams });
              }
            }
            if (terminal && !completed) {
              emittedToolResultIds.add(toolIndex);
              thinkingByStep.delete(thinkingKey);
              const { content, isError } = resolveTerminalToolResult(
                step.state, step.tool_info, () => takeDenyNotice(toolIndex),
              );
              noteToolDenial(content, isError);
              emitToolResultMessage({ toolUseId: toolIndex, content, isError });
            }
          } else if (step.step_type === 'error_message') {
            // Live captures show these steps carry no renderable content today
            // (no text_delta) — log what IS there instead of passing silently.
            console.error('[gemini] error_message step:', JSON.stringify(step).slice(0, 2000));
          } else if (step.step_type === 'system_message') {
            // The CLI's own notices ride these steps. No capture has pinned which
            // field carries the body yet, so the payload is logged rather than
            // rendered from a guessed key — a wrong guess here would put internal
            // bookkeeping into the chat. The compaction case does not depend on this
            // path: it is read from the checkpoint the CLI writes (see
            // readTurnCompactionCheckpoint).
            console.error('[gemini] system_message step:', JSON.stringify(step).slice(0, 2000));
          } else if (!KNOWN_STEP_TYPES.has(step.step_type)) {
            console.error(`[gemini] unknown step_update step_type: ${String(step.step_type)}`);
          }
        } else if (event.event === 'result') {
          // Re-entry guard: exactly one terminal branch per turn.
          if (hadResult || failureEmitted) return;
          const res = event.result || {};
          const resultConversationId = normalizeConversationId(res.conversation_id);
          if (retiredConversationIds.has(resultConversationId)) return;
          hadResult = true;
          stopThinkingPoll();
          bindConversation(resultConversationId, true);
          // Tools still without a terminal state when the result arrives are
          // never getting one — close them before the terminal markers.
          flushUnresolvedTools();
          // Emit one [USAGE] per agent step in the current turn before the stream ends.
          // In agy, `result.usage` sums `ModelUsageStats` across every `step_type = 15`
          // row in the ENTIRE conversation database (across all tool calls and all prior
          // turns), which inflates the context ring to tens of millions of tokens on long
          // sessions. Emitting each `step_type = 15` step of the current turn (`idx > maxUserIdx`
          // in `.db`, or counters from `step_update.usage`) lets Java's
          // TurnUsageAccumulator sum all steps of this turn into `turnUsage` while keeping
          // the latest step in `message.usage` and the context ring.
          const convIdForUsage = polledSessionId;
          const responseText = res.response == null ? '' : String(res.response);
          if (!lastAgentStepText && unindexedToolPrefix && responseText.startsWith(unindexedToolPrefix)) {
            lastAgentStepText = unindexedToolPrefix;
          }
          const dbTurnSnapshot = convIdForUsage
            ? pollStoredThinking(convIdForUsage, responseText || emittedAgentText, true, true)
            : null;
          // SQLite may still expose the previous user turn. The stdout boundary
          // belongs to this send even when its user row has not committed yet.
          // Without a stdout user step, rows already stored before the send are the previous turn's.
          const usageBoundary = finishConversationUsage(dbTurnSnapshot);
          // A resumed conversation's aggregate includes earlier turns.
          if (!requestedSessionId) stepUsage.emitFallback(res.usage);
          const finalSessionId = polledSessionId;
          // Print mode's own stream close uses a canned ERROR after the
          // answer is already in result.response. That is not a failed turn.
          const deliveredDespiteClose = isDeliveredPrintModeClose(
            res.status,
            res.error,
            responseText,
            emittedAgentText,
            lastAgentStepText,
          );
          if (res.status === 'SUCCESS' || deliveredDespiteClose) {
            if (deliveredDespiteClose) {
              console.error(
                '[gemini] print mode labeled a delivered answer as an interrupted stream; closing the turn as success'
              );
            }
            // A turn whose text never arrived as text_delta steps must not
            // render empty — fall back to the result's own response text.
            // When deltas did arrive but stop short of result.response (agy
            // closes the turn before the last drip flush reaches stdout), emit
            // only the missing suffix. In multi-step turns, reconcile against
            // both the whole-turn text and the final agent step's text.
            let shown = emittedAgentText;
            let lastStepShown = lastAgentStepText;
            const reconciled = reconcileFinalResponseText(
              responseText,
              emittedAgentText,
              lastAgentStepText,
            );
            if (reconciled.textToEmit) {
              if (reconciled.isSuffix) {
                console.error(
                  `[gemini] result.response extends streamed text by ${reconciled.textToEmit.length} chars; emitting the missing suffix`
                );
              }
              emitJsonStringMarker('[CONTENT_DELTA]', reconciled.textToEmit);
              shown += reconciled.textToEmit;
              lastStepShown += reconciled.textToEmit;
            }

            const latestReply = dbTurnSnapshot?.latestReply;
            if (shown && latestReply && latestReply.idx > usageBoundary
              && (hasStoredTurnBoundary(dbTurnSnapshot) || streamAgentStepIndices.has(latestReply.idx))) {
              const storedSuffix = missingStoredSuffix(lastStepShown || shown, latestReply.answer)
                || missingStoredSuffix(shown, latestReply.answer);
              if (storedSuffix) {
                console.error(
                  `[gemini] stored reply extends streamed text by ${storedSuffix.length} chars; emitting the missing suffix`
                );
                emitJsonStringMarker('[CONTENT_DELTA]', storedSuffix);
                shown += storedSuffix;
              }
            }

            // agy 1.3.5 closes the turn after a soft-deny: SUCCESS, empty
            // response, no text_delta. The reason is stderr (or the tool
            // error). Wait for process close if the notice has not arrived,
            // so the chat is not a usage footer with no answer.
            successReady = true;
            successSessionId = finalSessionId;
            const denyNotice = extractHeadlessDenyNotice(stderrText);
            if (!shown && denyNotice) {
              emitJsonStringMarker('[CONTENT_DELTA]', denyNotice);
              emitStreamEndOnce();
              emitSuccessFooter();
              schedulePostResultKill();
            } else if (!shown) {
              // A compaction turn ends exactly like a soft-deny one: SUCCESS with no
              // answer text, because the CLI rewrote the trajectory instead of
              // replying. Rendering that as an empty reply would hide the one thing
              // that happened, so the checkpoint written for this turn is surfaced as
              // the compact-summary card instead.
              const compaction = readTurnCompactionCheckpoint(finalSessionId, cliHome,
                turnBoundary(dbTurnSnapshot, normalizeConversationId(finalSessionId)));
              if (compaction) {
                emitMessageMarker(createCompactionMessage(compaction));
                emitStreamEndOnce();
                emitSuccessFooter();
                schedulePostResultKill();
              } else {
                emptyAnswerPending = true;
                // The kill makes the close handler flush the pending (empty) answer.
                schedulePostResultKill();
              }
            } else {
              emitStreamEndOnce();
              emitSuccessFooter();
              schedulePostResultKill();
            }
          } else {
            // res.response is model prose, never an error cause — log it for
            // diagnosis but keep it out of formatGeminiError / the classifier.
            if (res.response) {
              console.error('[gemini] result.response:', String(res.response).slice(0, 2000));
            }
            failureEmitted = true;
            const rawError = res.error || `Turn failed with status: ${res.status}`;
            const formatted = formatGeminiError(rawError);
            turnError = formatted;
            emitSendError(formatted, 'gemini');
            emitStreamEndOnce();
            console.log(JSON.stringify({
              success: false,
              error: formatted,
              details: { status: res.status, rawError },
            }));
            schedulePostResultKill();
          }
        } else {
          console.error(`[gemini] unknown event: ${String(event.event)}`);
        }
      },
    });
  } catch (err) {
    // A throw after a result (or after a failure) is late — the terminal
    // branch already went out on the wire and must not be overridden.
    if (signal?.aborted) {
      return { outcome: 'cancelled', sessionId: successSessionId || undefined };
    }
    if (hadResult || failureEmitted) {
      console.error('[gemini] late failure after terminal event (ignored):', err?.message || err);
    } else {
      emitFailure(err?.message || String(err), { status: 'PRE_SPAWN_ERROR' });
    }
  } finally {
    signal?.removeEventListener('abort', stopPrint);
    clearIdleReapTimer();
    clearPostResultKillTimer();
    stopThinkingPoll();
    emitStreamEndOnce();
    await cleanupMaterializedImagePaths(imagePaths);
  }
  if (signal?.aborted) return { outcome: 'cancelled', sessionId: successSessionId || undefined };
  if (failureEmitted) return { outcome: 'error', error: turnError };
  return { outcome: 'completed', sessionId: successSessionId };
}
