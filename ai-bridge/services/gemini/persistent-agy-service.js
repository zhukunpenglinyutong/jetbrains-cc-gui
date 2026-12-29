/** Manages the ACP process and routes gemini.send through it or the existing print path. */

import { AsyncResource } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  AgyAcpClient,
  buildAgyPromptBlocks,
  mapAgyAcpUsage,
  resolveAgyAcpModeSpec,
  resolveAgyPermissionDecision,
} from './agy-acp-client.js';
import {
  buildIdleReapMessage,
  classifyWorkspaceSubstitutionReason,
  collectAttachmentRejections,
  createCompactionMessage,
  formatGeminiError,
  getConversationDbSignature,
  hasDisplayableGeminiUsage,
  normalizeConversationId,
  normalizeGeminiModelId,
  normalizeSentinelPath,
  readBackgroundTasks,
  readStoredToolResultsSince,
  readTurnCompactionCheckpoint,
  readTurnStoredSnapshot,
  rejectInvalidGeminiResume,
  resolveIdleReapMinutes,
  sendMessage as sendPrintMessage,
  thinkingEnabled,
} from './message-service.js';
import { withConversationSnapshot } from './conversation-snapshot.js';
import { compareSemver, parseSemver } from './agy-binary-verifier.js';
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
} from '../../utils/marker-protocol.js';
import { requestPermissionFromJava } from '../../permission-ipc.js';
import { withExecutionScope } from '../../utils/execution-scope.js';
import { commonCliBinDirs, enrichPathWithBinDirs, resolveCliSpawn, resolveGeminiCliPath } from '../../utils/cli-path.js';
import {
  normalizePathForComparison,
  selectWorkingDirectory,
} from '../../utils/path-utils.js';
import { reformatFileLineReferences } from '../../utils/file-line-references.js';

// =============================================================================
// Runtime Registry
// =============================================================================

/** runtimeKey -> runtime */
const runtimes = new Map();
const execFileAsync = promisify(execFile);
const ACP_MIN_VERSION = '1.5.0';
const CANCEL_GRACE_MS = 2000;
const TASK_RECEIPT_GRACE_MS = 50;

// Keep warm `agy acp` processes alive across idle gaps so subsequent turns avoid
// cold-starting the Antigravity language server, then reap after 5 minutes idle.
const GEMINI_RUNTIME_MAX_IDLE_MS = 5 * 60 * 1000;
const GEMINI_RUNTIME_CLEANUP_INTERVAL_MS = 30 * 1000;
let runtimeCleanupInFlight = false;

function normalizePermissionMode(mode) {
  const m = typeof mode === 'string' ? mode.trim() : '';
  return m || 'default';
}

function resolveSandboxFlag(params = {}) {
  return Boolean(params?.geminiSandbox ?? params?.sandbox);
}

function runtimeEpoch(params) {
  return String(params.runtimeSessionEpoch || params.epoch || 'default').trim() || 'default';
}

export function makeRuntimeKey(params = {}) {
  const epoch = runtimeEpoch(params);
  const workCwd = selectWorkingDirectory(params.cwd);
  const { posture } = resolveAgyAcpModeSpec(params.permissionMode, {
    sandbox: resolveSandboxFlag(params),
  });
  return `${epoch}|${workCwd}|${posture}`;
}

export function getRuntimeSnapshot() {
  const all = Array.from(runtimes.values());
  return {
    runtimeCount: all.filter((rt) => rt && !rt.closed).length,
    activeTurnCount: all.reduce((sum, rt) => sum + (rt?.activeTurnCount || 0), 0),
  };
}

function removeRuntime(runtime) {
  for (const [k, rt] of runtimes.entries()) {
    if (rt === runtime) {
      runtimes.delete(k);
    }
  }
}

async function disposeRuntime(runtime, options) {
  if (!runtime) return;
  if (runtime.closed) return runtime.closing;
  runtime.closed = true;
  runtime.live.backgroundTasks?.close();
  runtime.live.approval?.controller.abort();
  runtime.closing = (async () => {
    try {
      await runtime.client?.close(options);
    } catch {
      // best effort
    } finally {
      removeRuntime(runtime);
    }
    console.error('[GEMINI-DAEMON] runtime disposed');
  })();
  return runtime.closing;
}

export async function cleanupStaleRuntimes() {
  if (runtimeCleanupInFlight) return;
  runtimeCleanupInFlight = true;
  try {
    const now = Date.now();
    const stale = Array.from(runtimes.values()).filter((rt) => {
      if (!rt || rt.closed || (rt.activeTurnCount || 0) > 0) return false;
      return now - (rt.lastUsedAt || rt.createdAt || now) > GEMINI_RUNTIME_MAX_IDLE_MS;
    });
    for (const rt of stale) {
      // The database may have recovered after the bounded post-turn retries.
      if (rt.activeTurnCount || rt.live.backgroundTasks?.refresh()) continue;
      console.error(
        `[GEMINI-DAEMON] disposing stale runtime (idle ${Math.round((now - (rt.lastUsedAt || rt.createdAt || now)) / 1000)}s)`,
      );
      await disposeRuntime(rt);
    }
  } catch (err) {
    console.error('[GEMINI-DAEMON] idle cleanup failed:', err?.message || err);
  } finally {
    runtimeCleanupInFlight = false;
  }
}

const runtimeCleanupTimer = setInterval(() => {
  cleanupStaleRuntimes().catch(() => {});
}, GEMINI_RUNTIME_CLEANUP_INTERVAL_MS);
runtimeCleanupTimer.unref();

// =============================================================================
// Tool Output & Notification Normalization
// =============================================================================

/**
 * Extract human-readable text from an ACP `tool_call_update` payload.
 * Handles `rawOutput`, ACP `content` blocks, `output`, `result`, and `error`.
 */
export function extractAcpToolOutput(update) {
  if (!update || typeof update !== 'object') return '';

  const isEmptyPlainObject = (obj) => {
    const proto = Object.getPrototypeOf(obj);
    return (proto === Object.prototype || proto === null) && Object.keys(obj).length === 0;
  };

  const extractContentBlocks = (items) => items
    .map((item) => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return '';
      if (typeof item.text === 'string') return item.text;
      if (typeof item.content === 'string') return item.content;
      if (item.content && typeof item.content === 'object' && typeof item.content.text === 'string') {
        return item.content.text;
      }
      if (item.type === 'diff' && typeof item.path === 'string') {
        return `Updated ${item.path}`;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');

  const fromValue = (val) => {
    if (val == null) return '';
    if (typeof val === 'string') return val;
    if (Array.isArray(val)) {
      if (val.length === 0) return '';
      const blockText = extractContentBlocks(val);
      if (blockText) return blockText;
    }
    if (typeof val === 'object') {
      if (isEmptyPlainObject(val)) return '';
      if (typeof val.message === 'string' && val.message) return val.message;
      if (typeof val.output === 'string' && val.output) return val.output;
      if (typeof val.text === 'string' && val.text) return val.text;
      try {
        return JSON.stringify(val);
      } catch {
        return String(val);
      }
    }
    return String(val);
  };

  if (update.rawOutput !== undefined && update.rawOutput !== null && update.rawOutput !== '') {
    const text = fromValue(update.rawOutput);
    if (text) return text;
  }
  if (update.content !== undefined && update.content !== null) {
    // ACP content is always a ToolCallContent[] block list; an empty list (or blocks
    // carrying no text) represents missing output and must never serialize to "[]".
    const text = Array.isArray(update.content)
      ? extractContentBlocks(update.content)
      : fromValue(update.content);
    if (text) return text;
  }
  for (const field of ['error', 'output', 'result']) {
    if (update[field] !== undefined && update[field] !== null) {
      const text = fromValue(update[field]);
      if (text) return text;
    }
  }
  return '';
}

function mergeToolInput(update) {
  const args = update.args && typeof update.args === 'object' && !Array.isArray(update.args)
    ? update.args
    : null;
  const rawInput = update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)
    ? update.rawInput
    : null;
  if (args && rawInput) return { ...args, ...rawInput };
  return rawInput || args || {};
}

function stableJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Create a per-turn ACP `session/update` handler that emits shared marker
 * protocol lines (`[CONTENT_DELTA]`, `[THINKING_DELTA]`, `[MESSAGE]`, `[USAGE]`).
 */
export function createAgyAcpTurnHandler({
  showThinking = true,
  emitContentDelta = (text) => emitJsonStringMarker('[CONTENT_DELTA]', text),
  emitThinkingDelta = (text) => emitJsonStringMarker('[THINKING_DELTA]', text),
  emitToolUse = (payload) => emitToolUseMessage(payload),
  emitToolResult = (payload) => emitToolResultMessage(payload),
  emitContextUsage = (usage) => console.log('[CONTEXT_USAGE] ' + JSON.stringify(usage)),
  resolveToolOutput = null,
  priorSettledTools = null,
  onToolSettled = null,
  backgroundTasks = null,
} = {}) {
  const openTools = new Map(); // toolCallId -> { name, inputJson, status }
  const settledTools = new Set(priorSettledTools || []);
  const pendingTaskResults = new Map();
  let taskReceiptTimer;
  let taskReceiptDeadline = 0;
  let streamedText = '';
  let hasContextUsage = false;

  const storedOutput = (...args) => {
    try {
      return resolveToolOutput(...args) || '';
    } catch {
      return '';
    }
  };

  // Give a batch of terminal calls one short window to settle in order.
  // A missing row must not block other results during a long prompt.
  const flushTaskResults = (final) => {
    clearTimeout(taskReceiptTimer);
    taskReceiptTimer = undefined;
    const batch = Symbol();
    for (const [toolUseId, { output, status, isError }] of pendingTaskResults) {
      const content = output || storedOutput(toolUseId, batch);
      if (!content && !final) continue;
      pendingTaskResults.delete(toolUseId);
      emitToolResult({ toolUseId, content: content || (isError ? status : ''), isError });
    }
  };

  const handleNotification = (method, params) => {
    if (method !== 'session/update' || !params || typeof params !== 'object') return;
    const update = params.update;
    if (!update || typeof update !== 'object') return;
    const kind = update.sessionUpdate;

    if (kind === 'usage_update') {
      const { used, size } = update;
      // Ignore pre-turn used === 0 initialization placeholders so they neither flash 0%
      // occupancy nor suppress the stored SQLite usage fallback at turn end.
      if (Number.isSafeInteger(used) && used > 0 && Number.isSafeInteger(size) && size > 0) {
        hasContextUsage = true;
        emitContextUsage({ used, size });
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      if (!showThinking) return;
      const text = typeof update.content?.text === 'string'
        ? update.content.text
        : (typeof update.text === 'string' ? update.text : '');
      if (text) emitThinkingDelta(text);
      return;
    }

    if (kind === 'agent_message_chunk') {
      const text = typeof update.content?.text === 'string'
        ? update.content.text
        : (typeof update.text === 'string' ? update.text : '');
      if (text) {
        streamedText += text;
        emitContentDelta(text);
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId || update.tool_call_id || '').trim();
      const pending = pendingTaskResults.get(toolCallId);
      if (pending) {
        pending.output ||= extractAcpToolOutput(update);
        if (pending.output && !taskReceiptTimer) {
          pendingTaskResults.delete(toolCallId);
          emitToolResult({ toolUseId: toolCallId, content: pending.output, isError: pending.isError });
        }
        return;
      }
      if (!toolCallId || settledTools.has(toolCallId)) return;

      const existing = openTools.get(toolCallId);
      const name = String(update.name || existing?.name || update.title || 'tool').trim();
      const input = mergeToolInput(update);
      const inputJson = stableJson(input);

      const status = String(update.status || '').toLowerCase();
      if (!existing) {
        openTools.set(toolCallId, { name, inputJson, status });
        emitToolUse({ id: toolCallId, name, input });
      } else {
        existing.status = status || existing.status;
        if (update.name) {
          existing.name = name;
        }
        if (Object.keys(input).length > 0 && inputJson !== existing.inputJson) {
          existing.name = name;
          existing.inputJson = inputJson;
          emitToolUse({ id: toolCallId, name, input });
        }
      }

      const isTerminal =
        status === 'completed' ||
        status === 'done' ||
        status === 'failed' ||
        status === 'error' ||
        status === 'cancelled' ||
        status === 'canceled';
      backgroundTasks?.observe(toolCallId, name);
      if (isTerminal) {
        settledTools.add(toolCallId);
        onToolSettled?.(toolCallId);
        openTools.delete(toolCallId);
        const isError = status === 'failed' || status === 'error' || status === 'cancelled' || status === 'canceled';
        let output = extractAcpToolOutput(update);
        if (typeof resolveToolOutput === 'function') {
          const normalizedTool = name.toLowerCase().replace(/[ -]/g, '_');
          const subagent = normalizedTool === 'invoke_subagent' || normalizedTool === 'manage_subagent'
            || normalizedTool === 'manage_subagents';
          if (normalizedTool === 'manage_task') {
            // ACP can finish before the WAL commit. Accept richer updates
            // without replaying the tool use.
            if (!taskReceiptTimer) output ||= storedOutput(toolCallId);
            if (!output || taskReceiptTimer) {
              pendingTaskResults.set(toolCallId, { output, isError, status });
              if (!taskReceiptTimer) {
                taskReceiptDeadline = performance.now() + TASK_RECEIPT_GRACE_MS;
                taskReceiptTimer = setTimeout(() => flushTaskResults(false), TASK_RECEIPT_GRACE_MS).unref();
              }
              return;
            }
          } else if (!isError && subagent) {
            output ||= storedOutput(toolCallId);
          }
        }
        emitToolResult({ toolUseId: toolCallId, content: output || (isError ? status : ''), isError });
      }
    }
  };

  const flushUnresolvedTools = (reason = 'interrupted', { turnCompleted = false } = {}) => {
    flushTaskResults(true);
    for (const [toolCallId, info] of openTools) {
      if (settledTools.has(toolCallId)) continue;
      settledTools.add(toolCallId);
      onToolSettled?.(toolCallId);
      // agy acp leaves ask_question unresolved (`pending` or `in_progress`) and ends
      // the turn with `end_turn` so the user can answer in the next message; settle it
      // cleanly instead of flagging it as an interrupted tool failure.
      const isAwaitingAnswer = !info.status || info.status === 'pending' || info.status === 'in_progress';
      if (turnCompleted && info.name.toLowerCase() === 'ask_question' && isAwaitingAnswer) {
        emitToolResult({ toolUseId: toolCallId, content: '', isError: false });
        continue;
      }
      emitToolResult({ toolUseId: toolCallId, content: reason, isError: true });
    }
    openTools.clear();
  };

  return {
    handleNotification,
    flushUnresolvedTools,
    taskReceiptDelay: () => taskReceiptTimer ? Math.max(0, taskReceiptDeadline - performance.now()) : 0,
    getStreamedText: () => streamedText,
    hasContextUsage: () => hasContextUsage,
  };
}

// =============================================================================
// Runtime Lifecycle
// =============================================================================

const TASK_RETRY_DELAYS = [1000, 2000, 4000, 8000];

// Each event replaces the whole list. Keep one contribution per ACP monitor
// or temporary print turn, including while the other transport is active.
const activeTaskSources = new Set();

function createTaskSource(epoch, publish) {
  const source = { epoch, sessionId: '', tasks: [] };
  const replace = (sessionId, tasks) => {
    if (source.sessionId !== sessionId && source.tasks.length) replace(source.sessionId, []);
    if (JSON.stringify(source.tasks) === JSON.stringify(tasks)) return;
    source.sessionId = sessionId;
    source.tasks = tasks;
    if (tasks.length) activeTaskSources.add(source);
    else activeTaskSources.delete(source);
    const all = [];
    for (const entry of activeTaskSources) {
      if (entry.epoch === epoch && entry.sessionId === sessionId) all.push(...entry.tasks);
    }
    publish(sessionId, all);
  };
  return {
    replace,
    get active() { return source.tasks.length > 0; },
    clear() { if (source.tasks.length) replace(source.sessionId, []); },
  };
}

function createBackgroundTaskMonitor(runtime, cliHome, afterIdx, publish) {
  const { sessionId, epoch } = runtime;
  const callIds = new Set();
  const source = createTaskSource(epoch, publish);
  let timer;
  let nextPollAt;
  let signature;
  let observedThisTurn = false;
  let retryIndex = TASK_RETRY_DELAYS.length;
  let closed = false;
  const schedule = () => {
    if (closed) return;
    const delay = source.active || observedThisTurn ? 1000 : TASK_RETRY_DELAYS[retryIndex];
    if (!delay) return;
    // New calls can accelerate a slow retry, but cannot postpone an earlier poll.
    const due = Date.now() + delay;
    if (timer && nextPollAt <= due) return;
    clearTimeout(timer);
    nextPollAt = due;
    timer = setTimeout(() => {
      timer = undefined;
      if (!source.active && !observedThisTurn) retryIndex++;
      refresh();
    }, delay).unref();
  };
  const update = (next, stamp) => {
    if (closed) return;
    signature = stamp;
    source.replace(sessionId, next);
  };
  const refresh = () => {
    if (closed || !callIds.size) return false;
    const stamp = getConversationDbSignature(sessionId, cliHome);
    if (stamp && stamp !== signature) {
      const next = withConversationSnapshot(sessionId, cliHome, 'failed to read background tasks',
        db => readBackgroundTasks(db, afterIdx, callIds));
      if (next) update(next, stamp);
    }
    schedule();
    // A quiet job still owns the ACP process. Failed reads must not pin it forever.
    if (!source.active || !stamp || stamp !== signature) return false;
    runtime.lastUsedAt = Date.now();
    return true;
  };
  return {
    sessionId,
    afterIdx,
    callIds,
    observe(id, name) {
      if (closed || callIds.has(id) || !/^(run[ _-]command|schedule)$/i.test(name)) return;
      callIds.add(id);
      signature = undefined;
      observedThisTurn = true;
      schedule();
    },
    update,
    refresh,
    endTurn() {
      if (observedThisTurn) retryIndex = 0;
      observedThisTurn = false;
      schedule();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      source.clear();
    },
  };
}

async function supportsAcp(bin, cwd, signal) {
  const env = applyAgyNoAutoUpdate(process.env);
  enrichPathWithBinDirs(env, commonCliBinDirs(env.HOME || env.USERPROFILE || homedir()));
  const invocation = resolveCliSpawn(bin, ['--version'], { cwd, env, signal, timeout: 3000, windowsHide: true });
  try {
    const { stdout, stderr } = await execFileAsync(invocation.file, invocation.args, invocation.options);
    const version = (stdout + '\n' + stderr).split(/\r?\n/).map(parseSemver).find(Boolean);
    return !version || compareSemver(version, ACP_MIN_VERSION) >= 0;
  } catch {
    signal?.throwIfAborted();
    // An unrecognized version banner can still belong to an ACP-capable CLI.
    return true;
  }
}

async function acquireRuntime(params, { clientFactory = null, signal } = {}) {
  signal?.throwIfAborted();
  const key = makeRuntimeKey(params);
  const scope = key.slice(0, key.lastIndexOf('|'));
  // Another posture's warm agy keeps an older in-memory copy of the same conversation.
  for (const rt of [...runtimes.values()]) {
    if (rt.scope === scope && rt.key !== key && !rt.activeTurnCount) await disposeRuntime(rt);
  }
  const existing = runtimes.get(key);
  if (existing) {
    if (!existing.closed && existing.client?.alive) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    await disposeRuntime(existing);
  }

  const workCwd = selectWorkingDirectory(params.cwd);
  const epoch = runtimeEpoch(params);
  const modeSpec = resolveAgyAcpModeSpec(params.permissionMode, {
    sandbox: resolveSandboxFlag(params),
  });
  const bin = clientFactory ? undefined : resolveGeminiCliPath();
  if (bin && !await supportsAcp(bin, workCwd, signal)) {
    return null;
  }
  signal?.throwIfAborted();
  const live = {
    permissionMode: normalizePermissionMode(params.permissionMode),
  };

  const createClient = typeof clientFactory === 'function'
    ? clientFactory
    : (opts) => new AgyAcpClient(opts);

  const client = createClient({
    onExit: () => live.backgroundTasks?.close(),
    bin,
    extraArgs: modeSpec.spawnArgs,
    cwd: workCwd,
    env: applyAgyNoAutoUpdate(process.env),
    onStderr: (chunk) => {
      const text = String(chunk || '').trim();
      if (text) console.error('[GEMINI-ACP]', text.slice(0, 400));
    },
    onServerRequest: async (method, reqParams, id, acp) => {
      if (method === 'session/request_permission' || method === 'request_permission') {
        const approval = live.approval;
        const sessionId = reqParams?.sessionId ?? reqParams?.session_id;
        const cancelled = { outcome: { outcome: 'cancelled' } };
        const isCurrent = () => approval && live.approval === approval && acp.hasPendingPrompt
          && !approval.controller.signal.aborted;
        if (!isCurrent() || !sessionId || sessionId !== approval.sessionId) {
          acp.respond(id, cancelled);
          return true;
        }
        const { signal } = approval.controller;
        const decision = await resolveAgyPermissionDecision(reqParams, live.permissionMode, {
          requestPermission: (toolName, inputs) => withExecutionScope(approval.executionScope, () => (
            approval.requestPermission
              ? approval.requestPermission(toolName, inputs)
              : requestPermissionFromJava(toolName, inputs, { signal, cwd: workCwd })
          )),
        });
        // A dialog can outlive its prompt, including across turns of the same session.
        acp.respond(id, isCurrent() ? decision.response : cancelled);
        return true;
      }
      return false;
    },
  });

  const closeOnAbort = () => void client.close({ graceful: false }).catch(() => {});
  signal?.addEventListener('abort', closeOnAbort, { once: true });
  try {
    await client.initialize();
    signal?.throwIfAborted();
    const runtime = {
      key,
      scope,
      epoch,
      sessionId: '',
      sessionReady: false,
      modeSwitchSeq: 0,
      bypass: modeSpec.acpModeId === null,
      client,
      live,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      activeTurnCount: 0,
      closed: false,
    };
    runtimes.set(key, runtime);
    console.error(`[GEMINI-DAEMON] runtime created key=${key} posture=${modeSpec.posture}`);
    return runtime;
  } catch (err) {
    await client.close({ graceful: false }).catch(() => {});
    signal?.throwIfAborted();
    console.error('[GEMINI-DAEMON] ACP initialization failed:', err?.message || err);
    return null;
  } finally {
    signal?.removeEventListener('abort', closeOnAbort);
  }
}

// =============================================================================
// Public Daemon Operations
// =============================================================================

/**
 * Sends a turn through ACP, or through print mode if an ACP runtime cannot start.
 * @param {object} [params] Gemini turn payload from the bridge.
 * @param {object} [dependencies]
 * @param {((options: object) => object) | null} [dependencies.clientFactory] ACP client factory for tests.
 * @param {((toolName: string, inputs: object) => Promise<boolean>) | null} [dependencies.requestPermission]
 * @param {AbortSignal} [dependencies.signal]
 * @param {(sessionId: string, tasks: object[]) => void} [dependencies.onBackgroundTasks]
 * @param {(options: object, control: {signal?: AbortSignal}) => Promise<{outcome: string, sessionId?: string, error?: string}>} [dependencies.sendPrint]
 */
export async function sendMessagePersistent(
  params = {},
  { clientFactory = null, requestPermission = null, signal, sendPrint = sendPrintMessage, onBackgroundTasks } = {},
) {
  const message = params.message;
  if (typeof message !== 'string' || !message.trim()) {
    const text = 'Gemini send failed: the message is empty. Type a message and try again.';
    beginStream();
    emitSendError(text, 'gemini');
    endStream();
    console.log(JSON.stringify({ success: false, error: text, details: { status: 'EMPTY_MESSAGE' } }));
    return { outcome: 'error', error: text };
  }

  const rejection = rejectInvalidGeminiResume(params.sessionId);
  if (rejection) return rejection;

  let runtime = null;
  let streamStarted = false;
  let turnHandler = null;
  let silenceTimer = null;
  let cancelTimer = null;
  let forcedShutdown = null;
  let promptStarted = false;
  let unsubActivity = null;
  let originalOnNotification = null;
  let sessionId;
  const approvalController = new AbortController();

  const forceClose = () => {
    forcedShutdown ??= disposeRuntime(runtime, { graceful: false });
  };
  const interrupt = () => {
    approvalController.abort();
    if (!promptStarted) {
      forceClose();
      return;
    }
    runtime.client.cancel();
    // Older or wedged servers may never settle the pending prompt after cancel.
    cancelTimer = setTimeout(forceClose, CANCEL_GRACE_MS);
    cancelTimer.unref?.();
  };

  const clearSilenceTimer = () => {
    if (silenceTimer !== null) {
      clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  };

  try {
    signal?.throwIfAborted();
    const workCwd = selectWorkingDirectory(params.cwd);
    const permissionMode = normalizePermissionMode(params.permissionMode);
    const sandbox = resolveSandboxFlag(params);
    const showThinking = thinkingEnabled(params.thinking);
    const wantedSessionId = normalizeConversationId(params.sessionId);
    const wantedModel = normalizeGeminiModelId(params.model);

    const runtimeParams = { ...params, cwd: workCwd, sandbox };
    runtime = await acquireRuntime(runtimeParams, { clientFactory, signal });
    if (runtime?.pinnedModel && !wantedModel) {
      // Default (CLI) means the model a fresh agy picks; a warm one keeps the last pick.
      await disposeRuntime(runtime);
      runtime = await acquireRuntime(runtimeParams, { clientFactory, signal });
    }
    signal?.throwIfAborted();
    if (!runtime) {
      const source = onBackgroundTasks && createTaskSource(runtimeEpoch(params), onBackgroundTasks);
      try {
        return await sendPrint({ ...params, message, sandbox }, { signal, onBackgroundTasks: source?.replace });
      } finally {
        source?.clear();
      }
    }
    runtime.sessionId = wantedSessionId;
    runtime.sessionReady = false;
    runtime.modeSwitchSeq += 1;
    runtime.live.permissionMode = permissionMode;
    runtime.activeTurnCount += 1;
    runtime.lastUsedAt = Date.now();
    signal?.addEventListener('abort', interrupt, { once: true });

    beginStream();
    streamStarted = true;
    const requestedRaw = normalizeSentinelPath(params.requestedCwd || params.cwd);
    const requested = requestedRaw ? resolve(workCwd, requestedRaw) : '';
    if (requested && normalizePathForComparison(workCwd) !== normalizePathForComparison(requested)) {
      const reason = classifyWorkspaceSubstitutionReason(requested);
      emitJsonStringMarker(
        '[CONTENT_DELTA]',
        `[Notice] Working directory substituted: requested "${requested}", using "${workCwd}" (${reason}).\n\n`,
      );
    }

    for (const { name, reason } of collectAttachmentRejections(params.attachments)) {
      console.error(`[gemini-acp] attachment not delivered: ${name} (${reason})`);
      emitJsonStringMarker(
        '[CONTENT_DELTA]',
        `[Notice] Attachment not delivered: "${name}" (${reason}).\n\n`,
      );
    }

    // Ensure session is loaded/created BEFORE attaching live notification emitter
    // (session/load replays history notifications that must not enter the turn).
    const sessionInfo = await runtime.client.ensureSession({
      sessionId: wantedSessionId,
      cwd: workCwd,
    });
    signal?.throwIfAborted();
    sessionId = sessionInfo.sessionId;
    runtime.sessionId = sessionId;
    emitSessionId(sessionId);

    // Model choice is best-effort. The requested permission mode is mandatory.
    if (wantedModel) {
      try {
        await runtime.client.setModel(wantedModel);
        runtime.pinnedModel = true;
      } catch (err) {
        signal?.throwIfAborted();
        console.error(`[gemini-acp] session/set_model(${wantedModel}) failed: ${err?.message || err}`);
        const current = runtime.client.currentModelId;
        emitJsonStringMarker(
          '[CONTENT_DELTA]',
          `[Notice] Model "${wantedModel}" was not accepted by Antigravity CLI (${err?.message || err})`
            + (current ? `; this turn uses "${current}"` : '') + '.\n\n',
        );
      }
    }
    // Defer live switches until setup completes. A selection can change while
    // an earlier RPC is pending, so confirm the latest mode before prompting.
    while (!runtime.bypass) {
      const selection = runtime.live.permissionMode;
      const modeId = resolveAgyAcpModeSpec(selection).acpModeId;
      if (!modeId) break;
      try {
        await runtime.client.setMode(modeId);
      } catch (err) {
        throw new Error(`Mode "${modeId}" was not accepted by Antigravity CLI (${err?.message || err}). Prompt not sent.`, { cause: err });
      }
      signal?.throwIfAborted();
      if (runtime.live.permissionMode === selection) break;
    }
    runtime.sessionReady = true;

    const cliHome = params.cliHome || runtime.client.env?.HOME || runtime.client.env?.USERPROFILE;
    if (runtime.settledToolsSessionId !== sessionId) {
      runtime.settledToolsSessionId = sessionId;
      runtime.settledToolCallIds = new Set();
      runtime.storedToolsThrough = -1;
    }
    const before = readTurnStoredSnapshot(sessionId, cliHome, { historyAfter: runtime.storedToolsThrough });
    const startIndex = before?.maxStepIdx ?? -1;
    if (onBackgroundTasks && runtime.live.backgroundTasks?.sessionId !== sessionId) {
      runtime.live.backgroundTasks?.close();
      runtime.live.backgroundTasks = createBackgroundTaskMonitor(runtime, cliHome, before?.maxStepIdx, onBackgroundTasks);
    }
    // agy acp replays tool_call_update (in_progress -> completed) at the start of
    // the follow-up turn for a prior turn's ask_question using the same toolCallId.
    // Seed with both in-memory settled IDs and persisted prior-turn IDs so the
    // follow-up turn does not emit a duplicate card (even across runtime restarts).
    const priorSettledTools = runtime.settledToolCallIds;
    if (before) {
      for (const id of before.historicalToolCallIds || []) priorSettledTools.add(id);
      for (const id of before.storedToolCallIds) priorSettledTools.add(id);
      for (const call of before.agentToolCalls) {
        if (call.callId) priorSettledTools.add(call.callId);
      }
      runtime.storedToolsThrough = startIndex;
    }

    // Batch-cache SQLite tool results within the turn so parallel subagents flushed in
    // the same WAL commit share a single snapshot copy instead of copying the DB N times.
    const turnToolResultCache = new Map();
    let lastReceiptBatch;
    turnHandler = createAgyAcpTurnHandler({
      showThinking,
      priorSettledTools,
      backgroundTasks: runtime.live.backgroundTasks,
      onToolSettled: (toolCallId) => runtime.settledToolCallIds.add(toolCallId),
      resolveToolOutput: (toolCallId, batch) => {
        if (!turnToolResultCache.has(toolCallId) && (!batch || batch !== lastReceiptBatch)) {
          lastReceiptBatch = batch;
          for (const [id, text] of readStoredToolResultsSince(sessionId, cliHome, startIndex)) {
            turnToolResultCache.set(id, text);
          }
        }
        return turnToolResultCache.get(toolCallId) || '';
      },
    });
    originalOnNotification = runtime.client.onNotification;
    // The ACP reader can predate this turn. Bind the live handler to its sender.
    runtime.client.onNotification = AsyncResource.bind((method, notifParams) => {
      if (signal?.aborted) return;
      if (notifParams?.sessionId && notifParams.sessionId !== sessionId) return;
      turnHandler.handleNotification(method, notifParams);
      if (typeof originalOnNotification === 'function') {
        try {
          originalOnNotification(method, notifParams);
        } catch {
          // ignore
        }
      }
    });

    const promptText = reformatFileLineReferences(message);
    const promptBlocks = buildAgyPromptBlocks(promptText, params.attachments || []);

    // Sliding silence watchdog (respects GEMINI_IDLE_REAP_MINUTES; 0 disables).
    // Pauses while a permission dialog is waiting for the user.
    const idleReapMinutes = resolveIdleReapMinutes(process.env.GEMINI_IDLE_REAP_MINUTES, {
      allowSubMinuteFractions: true,
    });
    let rejectOnReap = null;

    const armSilenceTimer = () => {
      clearSilenceTimer();
      if (idleReapMinutes <= 0) return;
      silenceTimer = setTimeout(() => {
        if (runtime?.client?.pendingPermissionCount > 0) {
          // User is currently reading/deciding an IDE permission dialog: defer reap.
          armSilenceTimer();
          return;
        }
        const alive = Boolean(runtime?.client?.alive);
        const reapErr = new Error(buildIdleReapMessage(idleReapMinutes, alive));
        reapErr.isIdleReap = true;
        forceClose();
        if (typeof rejectOnReap === 'function') {
          rejectOnReap(reapErr);
        }
      }, idleReapMinutes * 60 * 1000);
      silenceTimer.unref?.();
    };

    unsubActivity = runtime.client.addActivityListener(() => armSilenceTimer());
    armSilenceTimer();

    signal?.throwIfAborted();
    promptStarted = true;
    runtime.live.approval = {
      sessionId, controller: approvalController, requestPermission, executionScope: params.executionScope,
    };
    const promptResult = await new Promise((resolvePrompt, rejectPrompt) => {
      rejectOnReap = rejectPrompt;
      runtime.client.prompt(promptBlocks).then(resolvePrompt, rejectPrompt);
    });

    clearSilenceTimer();

    const stopReason = String(promptResult?.stopReason || '').toLowerCase();
    const cancelled = signal?.aborted || stopReason === 'cancelled' || stopReason === 'canceled';
    if (cancelled) {
      turnHandler.flushUnresolvedTools('cancelled');
      return { outcome: 'cancelled', sessionId };
    }

    const receiptDelay = turnHandler.taskReceiptDelay();
    if (receiptDelay > 0) await delay(receiptDelay, undefined, { signal: signal ?? undefined });

    const monitor = runtime.live.backgroundTasks;
    const stamp = monitor && getConversationDbSignature(sessionId, cliHome);
    const snapshot = readTurnStoredSnapshot(sessionId, cliHome, { tasksAfter: monitor?.afterIdx, taskCallIds: monitor?.callIds });
    if (snapshot?.backgroundTasks) monitor.update(snapshot.backgroundTasks, stamp);
    // SQLite can still contain the preceding turn at prompt completion.
    // Only a newly committed user step makes the stored counters attributable.
    const storedUsages = snapshot && snapshot.maxUserIdx > startIndex
      ? [...snapshot.usageByIdx.values()].filter(hasDisplayableGeminiUsage)
      : [];
    const turnUsage = mapAgyAcpUsage(promptResult?.usage);
    const usages = storedUsages.length > 0 ? storedUsages : turnUsage ? [turnUsage] : [];
    for (const usage of usages) {
      // A per-turn aggregate cannot describe the model's current context window.
      emitUsage(turnHandler.hasContextUsage() || storedUsages.length === 0
        ? { ...usage, contextSnapshot: false }
        : usage);
    }

    if (!turnHandler.getStreamedText().trim()) {
      const checkpoint = readTurnCompactionCheckpoint(sessionId, cliHome, startIndex);
      if (checkpoint) emitMessageMarker(createCompactionMessage(checkpoint));
    }
    // Only a normal end_turn awaits the user's answer to a pending ask_question;
    // abnormal stops (e.g. max_tokens, refusal) must surface unresolved tools as interrupted.
    turnHandler.flushUnresolvedTools('interrupted', { turnCompleted: stopReason === 'end_turn' });
    return { outcome: 'completed', sessionId };
  } catch (err) {
    turnHandler?.flushUnresolvedTools(signal?.aborted ? 'cancelled' : 'interrupted');
    if (signal?.aborted) {
      return { outcome: 'cancelled', sessionId };
    }

    const formatted = err?.isIdleReap
      ? err.message
      : formatGeminiError(err?.message || String(err));
    if (streamStarted) emitSendError(formatted, 'gemini');

    // Dispose broken runtime so next turn starts fresh.
    if (runtime && (!runtime.client?.alive || err?.isIdleReap)) {
      await disposeRuntime(runtime).catch(() => {});
    }
    return { outcome: 'error', error: formatted };
  } finally {
    approvalController.abort();
    if (runtime?.live.approval?.controller === approvalController) delete runtime.live.approval;
    clearSilenceTimer();
    clearTimeout(cancelTimer);
    signal?.removeEventListener('abort', interrupt);
    if (forcedShutdown) await forcedShutdown;
    if (typeof unsubActivity === 'function') {
      try {
        unsubActivity();
      } catch {
        // ignore
      }
    }
    if (runtime) {
      runtime.live.backgroundTasks?.endTurn();
      if (runtime.client && originalOnNotification !== undefined) {
        runtime.client.onNotification = originalOnNotification;
      }
      runtime.activeTurnCount = Math.max(0, (runtime.activeTurnCount || 1) - 1);
      runtime.lastUsedAt = Date.now();
    }
    if (streamStarted) endStream();
  }
}

/**
 * Switches the permission mode on one live Gemini ACP session. Every supplied
 * identifier must match, since matching a different runtime can change its permissions.
 *
 * @returns {Promise<string>} The live switch status; an ACP rejection rejects the promise.
 */
export async function setPermissionModePersistent(params = {}) {
  const targetMode = normalizePermissionMode(params?.permissionMode);
  const sessionId = normalizeConversationId(params?.sessionId);
  if (params?.sessionId && !sessionId) return 'not-applied';
  const epoch = String(params?.runtimeSessionEpoch || params?.epoch || '').trim();

  if (!sessionId && !epoch) return 'not-applied';
  const matches = [...runtimes.values()].filter((runtime) =>
    !runtime.closed && runtime.client.alive
    && (!epoch || runtime.epoch === epoch)
    && (!sessionId || runtime.sessionId === sessionId)
  );
  if (matches.length !== 1) return 'not-applied';

  const [runtime] = matches;
  const { acpModeId } = resolveAgyAcpModeSpec(targetMode);
  if (acpModeId === null) {
    // Bridge-side auto-approval takes effect immediately on the active runtime.
    runtime.modeSwitchSeq += 1;
    runtime.live.permissionMode = targetMode;
    return 'applied';
  }
  if (runtime.bypass) {
    // Spawned with --dangerously-skip-permissions; CLI cannot downgrade mid-process.
    // Keep live.permissionMode aligned with the process posture; the next turn spawns fresh.
    return runtime.activeTurnCount > 0 ? 'deferred-until-next-turn' : 'not-applied';
  }
  const seq = ++runtime.modeSwitchSeq;
  if (!runtime.sessionReady) {
    // Session is still loading/creating; store targetMode so sendMessagePersistent
    // applies it once ensureSession settles.
    runtime.live.permissionMode = targetMode;
    return 'deferred-until-session-ready';
  }

  await runtime.client.setMode(acpModeId);
  // Only update live.permissionMode if no newer switch (e.g. mid-turn bypass)
  // superseded this RPC while it was in flight.
  if (runtime.modeSwitchSeq === seq) {
    runtime.live.permissionMode = targetMode;
  }
  return 'applied';
}

export async function shutdownPersistentRuntimes() {
  const all = Array.from(runtimes.values());
  for (const rt of all) {
    await disposeRuntime(rt);
  }
}
