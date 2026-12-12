/**
 * PI CLI message service.
 *
 * Spawns local `pi` headless print mode with JSON event output and maps the
 * NDJSON event stream onto the shared bridge marker protocol (same markers
 * as Grok/Kimi/OpenCode).
 *
 * CLI:
 *   pi --print --mode json "<text>"
 *      [--model <pattern>] [--thinking <level>] [--session <id>]
 *
 * Session continuity: resume the exact session the Java side captured from a
 * previous turn via `--session <id>` (accepts an exact or partial session
 * UUID; sessions live under ~/.pi/agent/sessions/<encoded-cwd>/). Older PI builds
 * reject `--session-id` ('Unknown option'), while `--continue` would resume the
 * cwd's *most recent* session — the wrong one whenever several conversations
 * share a project. Without a session flag, each --print call creates a new
 * session and the model loses prior context.
 *
 * Stream events (NDJSON):
 *   { "type":"session", "id":"..." }
 *   { "type":"message_update", "assistantMessageEvent":{"type":"text_delta","delta":"..."} }
 *   { "type":"message_update", "assistantMessageEvent":{"type":"thinking_delta","delta":"..."} }
 *   { "type":"tool_execution_start", "toolName":"...", "toolCallId":"...", "args":{...} }
 *   { "type":"tool_execution_end", "toolCallId":"...", "isError":false, "result":{...} }
 *   { "type":"message_end", "message":{"role":"assistant","usage":{...}} }
 *
 * Auth/config comes from PI CLI native home (~/.pi).
 */

import { homedir } from 'os';
import { resolvePiCliPath, buildCliSpawnEnv } from '../../utils/cli-path.js';
import { runCliStreaming } from '../../utils/cli-spawn.js';
import {
  beginStream,
  emitJsonStringMarker,
  emitSessionId,
  emitToolResultMessage,
  createToolIds,
  emitToolUseMessage,
  emitUsage,
  isNonEmptySessionId,
  safePromptArg,
} from '../../utils/marker-protocol.js';
import {
  buildReadPathPromptWithImages,
  cleanupMaterializedImagePaths,
  materializeImageAttachments,
} from '../../utils/cli-image-input.js';
import { reformatFileLineReferences } from '../../utils/file-line-references.js';

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function logDebug(...args) {
  console.error('[DEBUG][PI]', ...args);
}

function resolveModelFlag(model) {
  if (model == null) return null;
  const trimmed = String(model).trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower === '__config_default__'
    || lower === 'auto'
    || lower === 'default'
    || lower === '(default)'
    || lower === 'config-default'
    || lower === 'config_default'
    || lower === 'pi-default'
    || lower === 'pi default'
  ) {
    return null;
  }
  return trimmed;
}

function resolveThinkingFlag(reasoningEffort) {
  if (reasoningEffort == null) return null;
  const normalized = String(reasoningEffort).trim().toLowerCase();
  return THINKING_LEVELS.has(normalized) ? normalized : null;
}

function extractToolResultText(result) {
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

export function buildPiArgs({ message, sessionId, model, reasoningEffort }) {
  const args = ['--print', '--mode', 'json'];
  const modelFlag = resolveModelFlag(model);
  if (modelFlag) {
    args.push('--model', modelFlag);
  }
  // Resume the exact session from the previous turn so multi-turn stays in
  // context. `--continue` would bind to the cwd's most recent session, which
  // may belong to a different conversation; `--session` pins the id.
  if (isNonEmptySessionId(sessionId)) {
    args.push('--session', sessionId.trim());
  }
  const thinkingFlag = resolveThinkingFlag(reasoningEffort);
  if (thinkingFlag) {
    args.push('--thinking', thinkingFlag);
  }
  // Prompt is a positional message argument (pi has no --prompt flag).
  args.push(safePromptArg(message));
  return args;
}

/**
 * @param {string} message
 * @param {string} sessionId
 * @param {string} cwd
 * @param {string} model
 * @param {string} [reasoningEffort] mapped to PI `--thinking` level
 * @param {Array} [attachments] image attachments (fileName/mediaType/data)
 */
export async function sendMessage(
  message,
  sessionId = '',
  cwd = '',
  model = '',
  reasoningEffort = '',
  attachments = []
) {
  beginStream();

  // PI headless has no dedicated multimodal flag; inject absolute paths and
  // ask the agent to Read the images (best-effort, same as non-vision Claude path).
  let promptText = message || '';
  let imagePaths = [];
  try {
    imagePaths = await materializeImageAttachments(attachments);
    if (imagePaths.length > 0) {
      promptText = buildReadPathPromptWithImages(promptText, imagePaths);
      logDebug('image attachments', imagePaths.length, imagePaths);
    }
  } catch (err) {
    console.error('[PI] failed to materialize image attachments:', err?.message || err);
  }
  promptText = reformatFileLineReferences(promptText);

  const bin = resolvePiCliPath();
  const args = buildPiArgs({ message: promptText, sessionId, model, reasoningEffort });

  logDebug('spawn', bin, args.slice(0, -1).join(' '),
    `promptLen=${String(promptText || '').length}`);

  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const env = buildCliSpawnEnv(bin, home);

  const workCwd = cwd && cwd !== 'undefined' && cwd !== 'null' ? cwd : process.cwd();

  try {
  const ids = createToolIds();
  await runCliStreaming({
    bin,
    args,
    cwd: workCwd,
    env,
    label: 'PI',
    onLine: (line) => {
      if (!line || !line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;

      switch (event.type) {
        case 'session': {
          const id = typeof event.id === 'string' ? event.id.trim() : '';
          if (id) emitSessionId(id);
          break;
        }
        case 'message_update': {
          const update = event.assistantMessageEvent;
          if (!update || typeof update !== 'object') break;
          if (update.type === 'text_delta' && typeof update.delta === 'string' && update.delta) {
            emitJsonStringMarker('[CONTENT_DELTA]', update.delta);
          } else if (update.type === 'thinking_delta' && typeof update.delta === 'string' && update.delta) {
            emitJsonStringMarker('[THINKING_DELTA]', update.delta);
          }
          break;
        }
        case 'tool_execution_start': {
          emitToolUseMessage({
            id: ids.start(event.toolCallId, event.toolName),
            name: typeof event.toolName === 'string' ? event.toolName : '',
            input: event.args && typeof event.args === 'object' ? event.args : {},
          });
          break;
        }
        case 'tool_execution_end': {
          emitToolResultMessage({
            toolUseId: ids.finish(event.toolCallId, event.toolName),
            content: extractToolResultText(event.result),
            isError: Boolean(event.isError),
          });
          break;
        }
        case 'message_end': {
          const msg = event.message;
          if (msg && msg.role === 'assistant' && msg.usage && typeof msg.usage === 'object') {
            emitUsage(msg.usage);
          }
          break;
        }
        default:
          break;
      }
    },
  });
  } finally {
    await cleanupMaterializedImagePaths(imagePaths);
  }
}
