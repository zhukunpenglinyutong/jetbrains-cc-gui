/**
 * OpenCode CLI message service (MVP).
 *
 * Spawns local `opencode run --format json` and maps JSON events onto the
 * shared bridge marker protocol (same markers as Grok/Codex/Kimi).
 *
 * CLI (aligned with desktop-cc-gui):
 *   opencode run --format json [--model <id>] [--session <id>|--continue] <prompt>
 *
 * Auth/config comes from OpenCode native config (~/.config/opencode or OPENCODE_HOME).
 */

import { homedir } from 'os';
import { resolveOpenCodeCliPath, enrichPathWithBinDirs, commonCliBinDirs } from '../../utils/cli-path.js';
import { runCliStreaming } from '../../utils/cli-spawn.js';
import {
  beginStream,
  emitJsonStringMarker,
  emitSessionId,
  emitToolResultMessage,
  emitToolUseMessage,
  emitUsage,
  isNonEmptySessionId,
  normalizeSessionId,
  rejectInvalidResume,
  safePromptArg,
} from '../../utils/marker-protocol.js';
import {
  GROK_IMAGE_ONLY_FALLBACK_TEXT,
  cleanupMaterializedImagePaths,
  materializeImageAttachments,
} from '../../utils/cli-image-input.js';
import { resolveModelFlag, resolveOpenCodeContextWindow } from './config.js';
import { parseOpenCodeEvent } from './event-parser.js';
export { parseOpenCodeEvent };

function logDebug(...args) {
  console.error('[DEBUG][OpenCode]', ...args);
}

// OpenCode 1.x pushes each text/reasoning part exactly once, but future
// versions may re-push a part with cumulative text. Emit only the novel
// suffix so text never doubles in the UI. Also tolerates true incremental
// deltas: a follow-up that is not a prefix extension is emitted as-is.
function novelDelta(stateMap, partId, fullText) {
  if (!partId) return fullText;
  const prev = stateMap.get(partId);
  const novel = typeof prev === 'string' && fullText.startsWith(prev)
    ? fullText.slice(prev.length)
    : fullText;
  stateMap.set(partId, fullText);
  return novel;
}

/**
 * Map parsed OpenCode events onto marker emissions.
 *
 * The 1.x "tool" kind carries terminal state in a single event: emit the
 * tool_use card first, then pair the tool_result on the same callID. Legacy
 * two-phase kinds (tool_use / tool_result) keep their old behavior; the
 * started-dedup makes both shapes converge on one tool_use per id.
 *
 * @param {object} sink marker emitters: contentDelta/thinkingDelta/toolUse/toolResult/usage/sendError
 * @returns {(event: object) => void} dispatcher over parseOpenCodeEvent output
 */
export function createOpenCodeEventDispatcher(sink) {
  const seenToolStarts = new Set();
  const seenToolResults = new Set();
  const partTextState = new Map();

  return function dispatch(event) {
    switch (event.kind) {
      case 'text': {
        const novel = novelDelta(partTextState, event.partId, event.data);
        if (novel) sink.contentDelta(novel);
        break;
      }
      case 'thought': {
        const novel = novelDelta(partTextState, event.partId, event.data);
        if (novel) sink.thinkingDelta(novel);
        break;
      }
      case 'tool': {
        if (!seenToolStarts.has(event.id)) {
          seenToolStarts.add(event.id);
          sink.toolUse({ id: event.id, name: event.name, input: event.input });
        }
        if (
          (event.status === 'completed' || event.status === 'error' || event.status === 'failed')
          && !seenToolResults.has(event.id)
        ) {
          seenToolResults.add(event.id);
          sink.toolResult({ toolUseId: event.id, content: event.content, isError: event.isError });
        }
        break;
      }
      case 'tool_use':
        if (!seenToolStarts.has(event.id)) {
          seenToolStarts.add(event.id);
          sink.toolUse(event);
        }
        break;
      case 'tool_result':
        sink.toolResult({ toolUseId: event.toolCallId, content: event.content, isError: event.isError });
        break;
      case 'usage':
        sink.usage?.(event.usage);
        break;
      case 'error':
        sink.sendError(event.message);
        break;
      default:
        break;
    }
  };
}

/**
 * Build `opencode run` argv.
 *
 * IMPORTANT: prompt must come BEFORE `-f/--file`. OpenCode's yargs defines
 * `--file` as an array option, so trailing positionals after `-f <path>` are
 * greedily consumed as extra file paths → `File not found: <prompt>`.
 * Avoid `run -- <msg>` (broken on some OpenCode versions).
 *
 * `thinking` maps the plugin's "always thinking" toggle to OpenCode's
 * `--thinking` flag — without it non-interactive `run` suppresses reasoning
 * parts entirely (upstream default: false).
 *
 * @param {{ message?: string, sessionId?: string, model?: string, imagePaths?: string[], thinking?: boolean, autoApprove?: boolean }} opts
 * @returns {string[]}
 */
export function buildOpenCodeArgs({ message, sessionId, model, imagePaths = [], thinking = true, autoApprove = false }) {
  const args = ['run', '--format', 'json'];
  if (thinking) {
    args.push('--thinking');
  }
  if (autoApprove) {
    // Auto-approve permissions that are not explicitly denied; without it a
    // headless run can stall on permission prompts.
    args.push('--auto');
  }
  const modelFlag = resolveModelFlag(model);
  if (modelFlag) {
    args.push('--model', modelFlag);
  }
  if (isNonEmptySessionId(sessionId)) {
    args.push('--session', sessionId.trim());
  }
  // Prompt before file flags so yargs does not treat it as another --file value.
  args.push(safePromptArg(message));
  // Multimodal: `opencode run <prompt> -f <path>`
  for (const imagePath of imagePaths) {
    if (imagePath) {
      args.push('-f', imagePath);
    }
  }
  return args;
}

/**
 * @param {string} message
 * @param {string} sessionId
 * @param {string} cwd
 * @param {string} model
 * @param {string} [_reasoningEffort]
 * @param {Array} [attachments] image attachments (fileName/mediaType/data)
 * @param {boolean} [thinking] plugin "always thinking" toggle; adds --thinking (default true)
 * @param {string} [permissionMode] 'bypassPermissions' maps to OpenCode's --auto
 */
export async function sendMessage(
  message,
  sessionId = '',
  cwd = '',
  model = '',
  _reasoningEffort = '',
  attachments = [],
  thinking = true,
  permissionMode = ''
) {
  if (rejectInvalidResume(sessionId)) return;
  beginStream();

  let imagePaths = [];
  try {
    imagePaths = await materializeImageAttachments(attachments);
  } catch (err) {
    console.error('[OpenCode] failed to materialize image attachments:', err?.message || err);
  }

  // OpenCode requires a non-empty prompt even for image-only turns.
  let promptText = message || '';
  if (!String(promptText).trim() && imagePaths.length > 0) {
    promptText = GROK_IMAGE_ONLY_FALLBACK_TEXT;
  }

  const autoApprove = String(permissionMode || '').trim().toLowerCase() === 'bypasspermissions';
  const bin = resolveOpenCodeCliPath();
  const args = buildOpenCodeArgs({
    message: promptText,
    sessionId,
    model,
    imagePaths,
    thinking: thinking !== false,
    autoApprove,
  });
  let resolvedSessionId = normalizeSessionId(sessionId);
  if (resolvedSessionId) {
    emitSessionId(resolvedSessionId);
  }

  logDebug(
    'spawn',
    bin,
    `format=json model=${model || '-'} session=${resolvedSessionId || '-'}`,
    `promptLen=${String(promptText || '').length}`,
    `images=${imagePaths.length}`
  );

  const env = { ...process.env };
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  enrichPathWithBinDirs(env, commonCliBinDirs(home));

  const workCwd = cwd && cwd !== 'undefined' && cwd !== 'null' ? cwd : process.cwd();
  const modelContextWindow = resolveOpenCodeContextWindow(model, workCwd, home);
  const dispatch = createOpenCodeEventDispatcher({
    contentDelta: (text) => emitJsonStringMarker('[CONTENT_DELTA]', text),
    thinkingDelta: (text) => emitJsonStringMarker('[THINKING_DELTA]', text),
    toolUse: emitToolUseMessage,
    toolResult: emitToolResultMessage,
    usage: (usage) => {
      if (!usage || typeof usage !== 'object') return;
      const payload = modelContextWindow && modelContextWindow > 0 && !usage.model_context_window
        ? { ...usage, model_context_window: modelContextWindow }
        : usage;
      emitUsage(payload);
    },
    sendError: (errorMessage) =>
      console.log(`[SEND_ERROR] ${JSON.stringify({ error: errorMessage })}`),
  });

  try {
  await runCliStreaming({
    bin,
    args,
    cwd: workCwd,
    env,
    label: 'OpenCode',
    onLine: (line) => {
      const event = parseOpenCodeEvent(line);
      if (event.sessionId && event.sessionId !== resolvedSessionId) {
        resolvedSessionId = event.sessionId;
        emitSessionId(event.sessionId);
      }
      dispatch(event);
    },
  });
  } finally {
    await cleanupMaterializedImagePaths(imagePaths);
  }
}
