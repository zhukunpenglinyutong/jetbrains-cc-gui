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
 *   { "type":"message_end", "message":{"role":"assistant","usage":{...},"stopReason":"stop"|"error","errorMessage":"..."} }
 *   { "type":"agent_end", "messages":[...], "willRetry":false }
 *   { "type":"auto_retry_end", "success":false, "finalError":"..." }
 *
 * Auth/config comes from PI CLI native home (~/.pi).
 */

import { homedir } from 'os';
import { resolvePiCliPath, buildCliSpawnEnv } from '../../utils/cli-path.js';
import { runCliStreaming } from '../../utils/cli-spawn.js';
import {
  beginStream,
  emitJsonStringMarker,
  emitSendError,
  emitSessionId,
  emitToolResultMessage,
  createToolIds,
  emitToolUseMessage,
  emitUsage,
  endStream,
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
const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
const SIGNAL_EXIT_CODES = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};
const SIGNAL_SETTLE_MS = 150;

function logDebug(...args) {
  console.error('[DEBUG][PI]', ...args);
}

function resolveModelFlag(model) {
  if (model == null) return null;
  const trimmed = String(model).trim();
  if (!trimmed || trimmed.startsWith('-') || /[\r\n]/.test(trimmed)) return null;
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

function isSafePiSessionId(value) {
  if (!isNonEmptySessionId(value)) return false;
  const trimmed = value.trim();
  return !/[\r\n]/.test(trimmed) && !trimmed.startsWith('-');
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

function extractErrorText(value, depth = 0, { allowMetaFallback = true } = {}) {
  if (value == null || depth > 3) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    for (const key of ['errorMessage', 'finalError', 'message', 'error']) {
      if (typeof value[key] === 'string' && value[key].trim()) {
        return value[key].trim();
      }
    }
    if (value.data && typeof value.data === 'object') {
      const nested = extractErrorText(value.data, depth + 1, { allowMetaFallback });
      if (nested) return nested;
    } else if (typeof value.data === 'string' && value.data.trim()) {
      return value.data.trim();
    }
    if (value.error && typeof value.error === 'object') {
      const nested = extractErrorText(value.error, depth + 1, { allowMetaFallback });
      if (nested) return nested;
    }
    if (allowMetaFallback) {
      if (typeof value.code === 'string' && value.code.trim()) {
        return value.code.trim();
      }
      if (typeof value.name === 'string' && value.name.trim()) {
        return value.name.trim();
      }
    }
  }
  return '';
}

function extractEventErrorText(container, primary = container?.error) {
  return (
    extractErrorText(primary, 0, { allowMetaFallback: false })
    || extractErrorText(container, 0, { allowMetaFallback: false })
    || extractErrorText(primary)
    || extractErrorText(container)
  );
}

function findLastAssistantMessage(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && typeof msg === 'object' && msg.role === 'assistant') {
      return msg;
    }
  }
  return null;
}

/**
 * Normalize PI token reports onto the Claude usage schema the `[USAGE]` marker carries.
 *
 * PI shares the pi-ai usage shape with OMP:
 *   { input, output, cacheRead, cacheWrite, totalTokens, cost: { total } }
 * `input` excludes cached tokens, so the context ring adds the cache figures.
 * Java drops raw PI keys (it only recognises the snake_case schema), which is why
 * PI never showed a context bar; emitting canonical keys fixes the numerator.
 *
 * @param {object} usage assistant-message usage from PI
 * @returns {object|null} usage in the Claude schema, or null without positive figures
 */
export function normalizePiUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const toCount = (value) => Math.max(0, Math.floor(Number(value) || 0));
  const input = toCount(usage.input);
  const output = toCount(usage.output);
  const cacheRead = toCount(usage.cacheRead);
  const cacheWrite = toCount(usage.cacheWrite);
  const total = toCount(usage.totalTokens) || input + output + cacheRead + cacheWrite;
  if (total <= 0) return null;

  const normalized = {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    total_tokens: total,
  };
  const cost = usage.cost && typeof usage.cost === 'object' ? usage.cost.total : undefined;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
    normalized.cost_usd = cost;
  }
  return normalized;
}

/**
 * Stateful processor for PI CLI `--print --mode json` NDJSON events.
 *
 * PI exits with code 0 even when provider requests fail (including after
 * exhausting auto-retries). Tracking the latest terminal error across
 * retries ensures transient errors that recover on retry are suppressed,
 * while unrecovered errors surface via `sendError` before the stream closes.
 * Draft collectors can checkpoint successful text on attemptComplete (also
 * replayed in turn and agent summaries) and roll back on attemptDiscard.
 */
export function createPiEventProcessor(emit = {}, {
  isTerminalTool = (event) => event.result?.terminate === true,
  settleOnAgentEnd = false,
} = {}) {
  const ids = createToolIds();
  const toolTerminations = new Map();
  let hasPendingError = false;
  let pendingErrorText = '';
  let truncatedByLength = false;
  let emittedError = false;
  let lastAssistantStopReason = '';
  let retryOutstanding = false;
  let retried = false;
  let assistantPending = false;
  let awaitingToolFollowup = false;
  let abortScope = null;

  const recordError = (text) => {
    hasPendingError = true;
    truncatedByLength = false;
    const normalized = extractErrorText(text);
    if (normalized) {
      pendingErrorText = normalized;
    }
  };

  const clearPendingError = () => {
    hasPendingError = false;
    pendingErrorText = '';
  };

  const clearAttemptState = () => {
    clearPendingError();
    truncatedByLength = false;
  };

  const startRetry = (event) => {
    emit.attemptDiscard?.();
    clearAttemptState();
    lastAssistantStopReason = '';
    retryOutstanding = true;
    retried = true;
    emit.retryStart?.(event);
  };

  const abort = (scope = 'attempt') => {
    clearAttemptState();
    retryOutstanding = false;
    abortScope = scope;
  };

  const beginAttempt = () => {
    // An extension may queue a new turn without an explicit retry event.
    if (hasPendingError || truncatedByLength || abortScope === 'attempt') {
      emit.attemptDiscard?.();
    }
    clearAttemptState();
    abortScope = null;
    lastAssistantStopReason = '';
    assistantPending = true;
    toolTerminations.clear();
  };

  const settleTerminalTools = () => {
    if (!assistantPending && lastAssistantStopReason === 'toolUse'
      && toolTerminations.size > 0 && [...toolTerminations.values()].every(Boolean)) {
      awaitingToolFollowup = false;
    }
  };

  const emitErrorOnce = (message) => {
    if (emittedError) return false;
    const text = extractErrorText(message) || 'Unknown PI error';
    emittedError = true;
    emit.sendError?.(text);
    return true;
  };

  const observeAssistantMessage = (msg, { emitUsageOnSuccess = false } = {}) => {
    if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') return;
    lastAssistantStopReason = typeof msg.stopReason === 'string' ? msg.stopReason : '';
    assistantPending = lastAssistantStopReason === 'pending';
    if (lastAssistantStopReason && lastAssistantStopReason !== 'pending') {
      retryOutstanding = false;
      awaitingToolFollowup = lastAssistantStopReason === 'toolUse';
    }
    if (msg.stopReason === 'error') {
      recordError(msg.errorMessage);
      return;
    }
    if (msg.stopReason === 'aborted') {
      abort();
      return;
    }
    if (msg.stopReason === 'pending') {
      return;
    }
    if (emitUsageOnSuccess && msg.usage && typeof msg.usage === 'object') {
      const normalized = normalizePiUsage(msg.usage);
      if (normalized) emit.usage?.(normalized);
    }
    clearPendingError();
    truncatedByLength = msg.stopReason === 'length';
    if (msg.stopReason === 'stop' || msg.stopReason === 'toolUse') {
      emit.attemptComplete?.();
    }
  };

  return {
    processLine(line) {
      if (abortScope === 'run' || !line || !line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;
      // An aborted assistant can be superseded by a queued turn. Ignore
      // trailing deltas and summaries until that turn or a final run abort.
      if (abortScope === 'attempt' && event.type !== 'turn_start' && event.type !== 'agent_settled') return;

      switch (event.type) {
        case 'session': {
          if (isSafePiSessionId(event.id)) emit.sessionId?.(event.id.trim());
          break;
        }
        case 'turn_start': {
          beginAttempt();
          break;
        }
        case 'message_start': {
          // Each new assistant attempt starts with a fresh error state so a
          // stale errorMessage from an earlier retry cannot shadow the final
          // attempt's stderr or JSON diagnostics.
          if (event.message && typeof event.message === 'object' && event.message.role === 'assistant') {
            beginAttempt();
            if (event.message.stopReason === 'error') {
              recordError(event.message.errorMessage);
            } else if (event.message.stopReason === 'aborted') {
              abort();
            }
          }
          break;
        }
        case 'message_update': {
          const update = event.assistantMessageEvent;
          if (!update || typeof update !== 'object') break;
          if (update.type === 'text_delta' && typeof update.delta === 'string' && update.delta) {
            emit.contentDelta?.(update.delta);
          } else if (update.type === 'thinking_delta' && typeof update.delta === 'string' && update.delta) {
            emit.thinkingDelta?.(update.delta);
          } else if (update.type === 'error') {
            if (update.reason === 'aborted') {
              abort();
            } else {
              recordError(extractEventErrorText(update));
            }
          }
          break;
        }
        case 'tool_execution_start': {
          const id = ids.start(event.toolCallId, event.toolName);
          // ctx.executeTool() helpers are visible, but only the model's own
          // calls participate in Pi's batch termination decision.
          if (!event.parentToolCallId) {
            awaitingToolFollowup = true;
            toolTerminations.set(id, false);
          }
          emit.toolUse?.({
            id,
            name: typeof event.toolName === 'string' ? event.toolName : '',
            input: event.args && typeof event.args === 'object' ? event.args : {},
          });
          break;
        }
        case 'tool_execution_end': {
          const toolUseId = ids.finish(event.toolCallId, event.toolName);
          if (!event.parentToolCallId && toolTerminations.has(toolUseId)) {
            toolTerminations.set(toolUseId, isTerminalTool(event));
          }
          emit.toolResult?.({
            toolUseId,
            content: extractToolResultText(event.result),
            isError: Boolean(event.isError),
          });
          break;
        }
        case 'message_end': {
          observeAssistantMessage(event.message, { emitUsageOnSuccess: true });
          break;
        }
        case 'turn_end': {
          observeAssistantMessage(event.message);
          break;
        }
        case 'agent_end': {
          // Agent history can still end in the previous assistant message.
          if (!assistantPending) observeAssistantMessage(findLastAssistantMessage(event.messages));
          if (settleOnAgentEnd && !event.willRetry) settleTerminalTools();
          break;
        }
        case 'auto_retry_start': {
          startRetry(event);
          break;
        }
        case 'auto_retry_end': {
          if (event.success === true) {
            retryOutstanding = false;
            clearPendingError();
          } else if (event.success === false) {
            retryOutstanding = false;
            recordError(event.finalError);
          }
          break;
        }
        case 'agent_settled': {
          if (event.aborted === true) {
            abort('run');
          } else if (event.aborted === false) {
            settleTerminalTools();
          }
          break;
        }
        case 'compaction_end': {
          if (event.aborted === true) {
            // Compaction itself was cancelled (e.g. by an extension hook);
            // keep any primary provider error intact. Turn-level aborts clear
            // errors via agent_settled(aborted=true) or process signals.
            break;
          }
          if (event.willRetry === true) {
            startRetry(event);
            break;
          }
          // Background auto-compaction (threshold or post-stop overflow) runs
          // for future turns and must neither fail an already-completed reply
          // nor mask the primary provider error from a failed turn.
          const postTurnAutoCompaction = !hasPendingError
            && lastAssistantStopReason === 'stop'
            && event.reason !== 'manual';
          if (!event.result && event.reason !== 'threshold' && !postTurnAutoCompaction) {
            recordError(event.errorMessage);
          }
          break;
        }
        case 'error': {
          recordError(extractEventErrorText(event));
          break;
        }
        default:
          break;
      }
    },

    isAborted() {
      return abortScope !== null;
    },

    hasPendingError() {
      return !abortScope && (hasPendingError || truncatedByLength || retryOutstanding || assistantPending || awaitingToolFollowup);
    },

    getPendingError() {
      const resolved = this.resolveError();
      return resolved || null;
    },

    resolveError(cliError = '', stderrTail = '') {
      if (abortScope) return '';
      const cliText = extractErrorText(cliError);
      // Separate pipes cannot establish whether a diagnostic preceded a retry.
      // The runner logs all stderr with a diagnostic marker.
      const stderrText = retried ? '' : extractErrorText(stderrTail);
      if (pendingErrorText) return pendingErrorText;
      if (hasPendingError) return stderrText || (!retried && cliText) || 'PI request failed';
      if (retryOutstanding) return 'PI response stream ended before the retry completed';
      if (assistantPending || awaitingToolFollowup) return 'PI response stream ended before the assistant completed';
      if (truncatedByLength) return 'PI response truncated due to output token limit (stopReason=length)';
      if (cliText) return stderrText ? `${cliText}\n${stderrText}` : cliText;
      return '';
    },

    reportCliError(message, stderrTail = '') {
      if (abortScope) return false;
      return emitErrorOnce(this.resolveError(message, stderrTail) || 'PI request failed');
    },

    flush(stderrTail = '') {
      const error = this.resolveError('', stderrTail);
      return error ? emitErrorOnce(error) : false;
    },
  };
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
  if (isSafePiSessionId(sessionId)) {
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
  const startsNewSession = sessionId == null || (typeof sessionId === 'string' && /^[ \t]*$/.test(sessionId));
  if (!startsNewSession && !isSafePiSessionId(sessionId)) {
    emitSendError('Cannot resume the conversation because the session ID is invalid.', 'PI');
    endStream();
    return;
  }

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
  const processor = createPiEventProcessor({
    sessionId: emitSessionId,
    contentDelta: (delta) => emitJsonStringMarker('[CONTENT_DELTA]', delta),
    thinkingDelta: (delta) => emitJsonStringMarker('[THINKING_DELTA]', delta),
    toolUse: emitToolUseMessage,
    toolResult: emitToolResultMessage,
    usage: emitUsage,
    sendError: (errorMessage) => emitSendError(errorMessage, 'PI'),
  });

  // Track plugin-initiated turn cancellation so a SIGTERM/SIGINT/SIGHUP during
  // a retry backoff or PI's own exit(143)/exit(129) does not emit a false
  // [SEND_ERROR] and exits non-zero so BaseSDKBridge records result.cancelled.
  let interrupted = false;
  let interruptExitCode = 143;
  let onInterruptWake = null;
  const onShutdownSignal = (signal) => {
    interrupted = true;
    interruptExitCode = SIGNAL_EXIT_CODES[signal] ?? 143;
    onInterruptWake?.();
  };
  for (const signal of SHUTDOWN_SIGNALS) {
    process.once(signal, onShutdownSignal);
  }

  let cliError = '';
  try {
    const result = await runCliStreaming({
      bin,
      args,
      cwd: workCwd,
      env,
      label: 'PI',
      emitEndStream: false,
      frameStderr: true,
      includeStderrInExitError: false,
      onLine: (line) => processor.processLine(line),
      onError: (errorMessage) => {
        cliError = errorMessage;
      },
    });

    const childSignal = result.signal;
    const childNumericSignalCode = (result.code === 129 || result.code === 130 || result.code === 143)
      ? result.code
      : null;
    const isSignalLikeExit = Boolean(
      (childSignal && SHUTDOWN_SIGNALS.includes(childSignal)) || childNumericSignalCode
    );

    // PlatformUtils.terminateProcess signals descendants (pi) before this
    // bridge process. When pi catches SIGTERM/SIGHUP and exits 143/129 before
    // our own shutdown signal arrives, wait briefly for the Stop signal before
    // deciding whether to suppress or report the error.
    if (!interrupted && isSignalLikeExit) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          onInterruptWake = null;
          resolve();
        }, SIGNAL_SETTLE_MS);
        onInterruptWake = () => {
          clearTimeout(timer);
          onInterruptWake = null;
          resolve();
        };
      });
    }

    const isDirectCancelExit = childSignal === 'SIGTERM'
      || childSignal === 'SIGINT'
      || childNumericSignalCode === 143
      || childNumericSignalCode === 130;

    if (!interrupted && isDirectCancelExit) {
      interrupted = true;
      interruptExitCode = childNumericSignalCode ?? SIGNAL_EXIT_CODES[childSignal] ?? 143;
    }

    if (processor.isAborted()) {
      console.log('[SEND_CANCELLED]');
      if (!interrupted) {
        interrupted = true;
        interruptExitCode = 130;
      }
    }

    if (!interrupted) {
      if (result.hadError || cliError) {
        processor.reportCliError(cliError || result.errorMessage, result.stderrTail);
      } else {
        processor.flush(result.stderrTail);
      }
    }
  } finally {
    onInterruptWake = null;
    for (const signal of SHUTDOWN_SIGNALS) {
      process.off(signal, onShutdownSignal);
    }
    endStream();
    if (interrupted && !process.exitCode) {
      process.exitCode = interruptExitCode;
    }
    await cleanupMaterializedImagePaths(imagePaths);
  }
}
