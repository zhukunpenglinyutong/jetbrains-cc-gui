#!/usr/bin/env node

/**
 * AI Bridge Daemon Process
 *
 * Long-running Node.js process that pre-loads the Claude SDK once and handles
 * multiple requests over stdin/stdout using NDJSON protocol.
 *
 * Protocol (stdin, one JSON per line):
 *   {"id":"1","method":"claude.send","params":{...}}
 *   {"id":"2","method":"heartbeat"}
 *
 * Protocol (stdout, one JSON per line):
 *   {"type":"daemon","event":"ready","pid":12345}           // daemon lifecycle
 *   {"id":"1","line":"[STREAM_START]"}                      // command output
 *   {"id":"1","line":"[CONTENT_DELTA] \"Hello\""}           // streaming delta
 *   {"id":"1","done":true,"success":true}                   // command complete
 *   {"id":"2","type":"heartbeat","ts":1234567890}           // heartbeat response
 *
 * Key advantages over per-request spawning:
 * - SDK loaded once at startup (~2-5s saved per request)
 * - Process always warm (no cold start)
 * - Persistent session state across requests
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'readline';
import { handleClaudeCommand } from './channels/claude-channel.js';
import { handleCodexCommand } from './channels/codex-channel.js';
import { handleGrokCommand } from './channels/grok-channel.js';
import { handleZcodeCommand } from './channels/zcode-channel.js';
import { loadClaudeSdk, isClaudeSdkAvailable } from './utils/sdk-loader.js';
import {
  sendMessagePersistent,
  sendMessageWithAttachmentsPersistent,
  preconnectPersistent,
  shutdownPersistentRuntimes,
  abortCurrentTurn,
  abortTurnPersistent as claudeAbortTurnPersistent,
  matchesClaudeStopTarget,
  validateClaudeStopTarget,
  resetRuntimePersistent,
  getContextUsagePersistent,
  askSideQuestionPersistent,
  getSnapshot as getClaudeRuntimeSnapshot,
  setPermissionModePersistent,
  steerPersistent,
} from './services/claude/persistent-query-service.js';
import { isSteerCapable } from './services/claude/steer-service.js';
import { getRuntimeForSession, getActiveTurnRuntime } from './services/claude/runtime-registry.js';
import {
  sendMessagePersistent as grokSendPersistent,
  preconnectPersistent as grokPreconnectPersistent,
  resetRuntimePersistent as grokResetRuntimePersistent,
  abortCurrentTurn as grokAbortCurrentTurn,
  shutdownPersistentRuntimes as grokShutdownPersistentRuntimes,
  setPermissionModePersistent as grokSetPermissionModePersistent,
  getContextUsagePersistent as grokGetContextUsagePersistent,
  getUsagePersistent as grokGetUsagePersistent,
  getPlanUsagePersistent as grokGetPlanUsagePersistent,
  getRuntimeSnapshot as getGrokRuntimeSnapshot
} from './services/grok/persistent-acp-service.js';
import {
  sendMessagePersistent as zcodeSendPersistent,
  preconnectPersistent as zcodePreconnectPersistent,
  resetRuntimePersistent as zcodeResetRuntimePersistent,
  abortCurrentTurn as zcodeAbortCurrentTurn,
  shutdownPersistentRuntimes as zcodeShutdownPersistentRuntimes,
  setPermissionModePersistent as zcodeSetPermissionModePersistent,
  getContextUsagePersistent as zcodeGetContextUsagePersistent,
  getUsagePersistent as zcodeGetUsagePersistent,
  getRuntimeSnapshot as getZcodeRuntimeSnapshot
} from './services/zcode/persistent-zcode-service.js';
import {
  sendMessagePersistent as geminiSendPersistent,
  setPermissionModePersistent as geminiSetPermissionModePersistent,
  shutdownPersistentRuntimes as geminiShutdownPersistentRuntimes,
  getRuntimeSnapshot as getGeminiRuntimeSnapshot
} from './services/gemini/persistent-agy-service.js';
import {
  codexSendPersistent,
  codexExecutePlanPersistent,
  codexCompactPersistent,
  codexReviewPersistent,
  codexPreconnectPersistent,
  codexSteerPersistent,
  codexGetCapabilities,
  codexRespondInteractionPersistent,
  codexRespondInteractionErrorPersistent,
  codexAbortTurnPersistent,
  codexUpdateSettingsPersistent,
  codexReleaseThreadPersistent,
  codexResetRuntimePersistent,
  codexListThreadsPersistent,
  codexCountThreadMessagesPersistent,
  codexReadThreadPersistent,
  codexReadHistoryPagePersistent,
  codexReadSubagentPersistent,
  codexListModelsPersistent,
  codexListSkillsPersistent,
  codexGetMcpStatusPersistent,
  codexReloadMcpPersistent,
  codexShutdownPersistentRuntimes,
  getCodexRuntimeSnapshot,
  setCodexPristineBaseEnv,
} from './services/codex/persistent-codex-service.js';
import { injectStartupEnvVars, isWebviewControlledEnvVar, isDangerousEnvVar } from './config/api-config.js';
import { cleanupStaleTempImages } from './services/claude/attachment-service.js';
import { regenerateSessionTitle } from './services/session-title-service.js';
import { DaemonOutputWriter, normalizeStdoutWriteArgs } from './utils/daemon-output-writer.js';

// =============================================================================
// Startup Environment Setup (must run before any HTTPS connection)
// =============================================================================

// Sync proxy/TLS settings and AWS credentials from ~/.claude/settings.json
// BEFORE SDK preloading or any other network activity, but only for explicitly
// authorized Local settings.json / CLI Login modes. Without this, users behind
// corporate SSL-inspection proxies in those modes will get certificate
// verification errors, and Bedrock auth fails for desktop-launched IDEs.
injectStartupEnvVars();

// Freeze the pristine base environment AFTER startup env injection but BEFORE
// any request can apply request-scoped params.env to process.env. Codex
// runtime construction must never bake a concurrent Claude request's injected
// credentials into its child process environment.
setCodexPristineBaseEnv(process.env);

// =============================================================================
// Constants
// =============================================================================

// NOTE: Keep in sync with package.json version when updating.
const DAEMON_VERSION = '1.0.0';
const DAEMON_IDLE_TIMEOUT_MS = 3 * 60 * 1000;
const DAEMON_IDLE_CHECK_INTERVAL_MS = 15 * 1000;

// =============================================================================
// State
// =============================================================================

let activeRequestId = null;
let isDaemonMode = true;
let sdkPreloaded = false;
let lastCommandActivityAt = Date.now();
let pendingCommandCount = 0;
let idleShutdownInFlight = false;
let idleShutdownGeneration = 0;

// =============================================================================
// Output Interception
//
// The existing message-service.js uses console.log('[TAG]', data) and
// process.stdout.write('[CONTENT_DELTA] ...\n') to communicate with Java.
// In daemon mode, we intercept these to wrap each line in a JSON envelope
// tagged with the current request ID, so Java can demux responses.
// =============================================================================

const _originalStdoutWrite = process.stdout.write.bind(process.stdout);
const _originalStderrWrite = process.stderr.write.bind(process.stderr);
const _originalConsoleLog = console.log.bind(console);
const _originalConsoleError = console.error.bind(console);

// =============================================================================
// GUI Login Environment Fix (must run before any subprocess spawns)
// =============================================================================
//
// GUI-launched IDEs (JetBrains via WSL on Windows, Dock-launched on macOS)
// don't source the user's shell init files, so the daemon inherits a minimal
// system PATH. Probe the user's login shell once at startup and apply a
// whitelist of runtime env vars so every subprocess this daemon spawns —
// Claude's Bash tool, Codex, MCP servers, any future tool — automatically
// sees the user's full environment without per-tool Java-side patches.

// Fix WSL-style HOME on native Windows: when the IDE/launcher injects a WSL mount
// path (e.g. HOME=/mnt/c/Users/me) but the daemon's Bash tool is Git Bash (MSYS,
// which uses /c/...), tools like git can't resolve it and fall back to a phantom
// ~/.gitconfig, breaking config/credentials. Normalize it to the native Windows home
// before any subprocess is spawned.
if (process.platform === 'win32' && /^\/mnt\/[a-z]\//i.test(process.env.HOME || '')) {
  const m = process.env.HOME.match(/^\/mnt\/([a-z])\/(.*)$/i);
  if (m) process.env.HOME = `${m[1].toUpperCase()}:/${m[2]}`;
}

if (process.platform !== 'win32' && !process.env.__AI_BRIDGE_ENV_PROBED) {
  // PATH is critical; runtime homes let tools resolve config/data dirs correctly
  const VARS_TO_INHERIT = new Set([
    'PATH',
    'NVM_DIR',
    'PYENV_ROOT',
    'RUSTUP_HOME', 'CARGO_HOME',
    'GOPATH', 'GOROOT',
    'JAVA_HOME',
    'SDKMAN_DIR', 'RBENV_ROOT',
  ]);

  const loginShell = process.env.SHELL || '/bin/bash';
  const shellBase = path.basename(loginShell);
  // fish reads config.fish by default; all other POSIX shells need -l for login profile
  const loginFlag = shellBase === 'fish' ? '-c' : '-lc';

  const tryProbeEnv = (shell, flag) => {
    try {
      return execFileSync(shell, [flag, 'env -0'], {
        timeout: 3000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
  };

  let raw = tryProbeEnv(loginShell, loginFlag);
  let probeSource = raw ? loginShell : null;

  if (!raw && loginShell !== '/bin/bash') {
    raw = tryProbeEnv('/bin/bash', '-lc');
    if (raw) probeSource = '/bin/bash';
  }

  let applied = 0;
  if (raw) {
    for (const entry of raw.split('\0')) {
      const eqIdx = entry.indexOf('=');
      if (eqIdx < 1) continue;
      const key = entry.slice(0, eqIdx);
      if (!VARS_TO_INHERIT.has(key)) continue;
      const val = entry.slice(eqIdx + 1);
      if (key === 'PATH') {
        // Merge rather than replace: the Java launcher already enriched PATH (Homebrew,
        // nvm, ...), so adopting a login-shell PATH wholesale would drop those entries
        // whenever the shell returns a minimal one. Union (current first, append only
        // unseen entries) keeps every launcher path while still picking up dirs the
        // launcher missed (pyenv/rustup/sdkman). This also fixes Apple-Silicon Homebrew
        // PATHs, which the old "$HOME must appear" guard wrongly rejected.
        const current = process.env.PATH || '';
        const seen = new Set(current.split(path.delimiter).filter(Boolean));
        const additions = val.split(path.delimiter).filter((p) => p && !seen.has(p));
        if (additions.length > 0) {
          process.env.PATH = current
            ? `${current}${path.delimiter}${additions.join(path.delimiter)}`
            : val;
          applied++;
        }
        continue;
      }
      if (val !== process.env[key]) {
        process.env[key] = val;
        applied++;
      }
    }
  }

  process.env.__AI_BRIDGE_ENV_PROBED = '1';
  _originalStderrWrite(
    `[daemon] env probe: shell=${probeSource ?? 'none'} vars-applied=${applied}\n`,
    'utf8',
  );
}

// One-shot diagnostic: confirms WSLENV-propagated vars actually reached the daemon.
// If CLAUDE_PERMISSION_DIR shows up as `unset` here while Java logs claim to have
// set it, WSLENV is not being honored and the permission bridge will hang.
_originalStderrWrite(
  `[daemon] bridge env: CLAUDE_PERMISSION_DIR=${process.env.CLAUDE_PERMISSION_DIR ?? 'unset'}`
  + ` CLAUDE_SESSION_ID=${process.env.CLAUDE_SESSION_ID ?? 'unset'}`
  + ` WSLENV=${process.env.WSLENV ?? 'unset'}\n`,
  'utf8',
);

// =============================================================================
// Bounded NDJSON Output
//
// Request lines, daemon events and completion receipts share one writer so
// backpressure, UTF-8 byte accounting and shutdown cleanup cannot diverge.
// =============================================================================

const CRITICAL_DAEMON_EVENTS = new Set([
  'ready', 'shutdown', 'error', 'startup_failed', 'idle_shutdown_request',
]);
const finalizedRequestIds = new Set();
const finalizedRequestOrder = [];
const inFlightRequestFinalizations = new Set();
const requestOutputFailures = new Map();
const rejectedCodexSnapshots = new Map();
let lastOutputDropNoticeAt = 0;

function notifyDroppedOutput(reason) {
  const now = Date.now();
  if (now - lastOutputDropNoticeAt < 5000) return;
  lastOutputDropNoticeAt = now;
  try {
    _originalStderrWrite(`[daemon] ${reason}\n`, 'utf8');
  } catch {
    // Best effort only; the stdout protocol must stay readable.
  }
}

function isControlRecord(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.type === 'heartbeat' || obj.type === 'status') return true;
  if (obj.type !== 'daemon') return false;
  if (CRITICAL_DAEMON_EVENTS.has(obj.event)) return true;
  return obj.event === 'codex_event'
    && (obj.kind === 'interactionRequested' || obj.kind === 'interactionResolved');
}

const CONTROL_REQUEST_MARKERS = new Set(['[STREAM_START]', '[STREAM_END]', '[MESSAGE_START]']);

function isControlRequestLine(line) {
  return CONTROL_REQUEST_MARKERS.has(line)
    || typeof line === 'string'
      && (line.startsWith('[MESSAGE_END]') || line.startsWith('[THREAD_ID]'));
}

function codexSnapshotIdentity(line) {
  if (typeof line !== 'string' || !line.startsWith('[MESSAGE] ')
      || !line.includes('"codexSnapshot":true')) return null;
  let message;
  try {
    message = JSON.parse(line.slice('[MESSAGE] '.length));
  } catch {
    return null;
  }
  if (message?.codexSnapshot !== true || message.codexItemId == null) return null;
  const threadId = String(message.codexThreadId ?? '');
  const turnId = message.codexTurnId == null ? '' : String(message.codexTurnId);
  const itemId = String(message.codexItemId);
  return {
    key: `${threadId}\u0000${turnId}\u0000${itemId}`,
    unboundKey: `${threadId}\u0000\u0000${itemId}`,
  };
}

const outputWriter = new DaemonOutputWriter(process.stdout, {
  write: (chunk, encoding, callback) => _originalStdoutWrite(chunk, encoding, callback),
  onError: (error) => notifyDroppedOutput(`stdout writer failed: ${error?.message || String(error)}`),
  onReject: (result) => {
    if (result.reason === 'line_too_large') {
      notifyDroppedOutput(`dropped oversized NDJSON line (${result.bytes} bytes)`);
    } else if (result.reason === 'queue_full' || result.reason === 'queue_timeout' || result.reason === 'waiter_limit') {
      notifyDroppedOutput('NDJSON output queue is full');
    }
  },
});

function rememberFinalizedRequest(id) {
  const key = String(id ?? '0');
  if (finalizedRequestIds.has(key)) return;
  finalizedRequestIds.add(key);
  finalizedRequestOrder.push(key);
  if (finalizedRequestOrder.length > 4096) {
    const oldest = finalizedRequestOrder.shift();
    if (oldest != null && oldest !== key) finalizedRequestIds.delete(oldest);
  }
}

function isRequestFinalized(id) {
  return id != null && finalizedRequestIds.has(String(id));
}

function markRequestOutputFailure(id, result) {
  if (id == null) return;
  const key = String(id);
  if (requestOutputFailures.has(key)) return;
  const tooLarge = result?.reason === 'line_too_large';
  requestOutputFailures.set(key, {
    code: tooLarge ? 'RESPONSE_TOO_LARGE' : 'OUTPUT_BACKPRESSURE',
    error: tooLarge
      ? 'A response line exceeded the daemon output size limit.'
      : 'A response line could not be queued because daemon output is backpressured.',
  });
}

function takeRequestOutputFailure(id) {
  if (id == null) return null;
  const key = String(id);
  const failure = requestOutputFailures.get(key) ?? null;
  requestOutputFailures.delete(key);
  return failure;
}

function rememberRejectedSnapshot(id, snapshotKey, result) {
  const key = String(id);
  let snapshots = rejectedCodexSnapshots.get(key);
  if (!snapshots) {
    snapshots = new Map();
    rejectedCodexSnapshots.set(key, snapshots);
  }
  snapshots.set(snapshotKey, result?.reason ?? 'queue_full');
}

function clearRejectedSnapshot(id, snapshotKey) {
  const key = String(id);
  const snapshots = rejectedCodexSnapshots.get(key);
  if (!snapshots) return;
  snapshots.delete(snapshotKey);
  if (snapshots.size === 0) rejectedCodexSnapshots.delete(key);
}

function takeRejectedSnapshots(id) {
  const key = String(id);
  const snapshots = rejectedCodexSnapshots.get(key) ?? null;
  rejectedCodexSnapshots.delete(key);
  return snapshots;
}

function snapshotFailure(snapshots) {
  for (const reason of snapshots.values()) {
    if (reason === 'line_too_large') {
      return {
        code: 'RESPONSE_TOO_LARGE',
        error: 'A Codex streaming snapshot exceeded the daemon output size limit.',
      };
    }
  }
  return {
    code: 'OUTPUT_BACKPRESSURE',
    error: 'A Codex streaming snapshot could not be delivered because daemon output is backpressured.',
  };
}

async function deliverFinalRecord(requestId, key, serialized, options = {}) {
  const writeOptions = {
    priority: 'control',
    ...(Number.isFinite(options.timeoutMs) ? { timeoutMs: options.timeoutMs } : {}),
    ...(typeof options.onWritten === 'function' ? { onWritten: options.onWritten } : {}),
  };
  let result;
  try {
    result = await outputWriter.writeSerializedWhenReady(serialized, writeOptions);
  } catch (error) {
    result = { accepted: false, reason: 'stream_error', error: error?.message || String(error) };
  }
  if (!result.accepted) {
    const code = result.reason === 'line_too_large' ? 'RESPONSE_TOO_LARGE'
      : result.reason === 'queue_timeout' || result.reason === 'queue_full' || result.reason === 'waiter_limit'
        ? 'OUTPUT_BACKPRESSURE'
        : result.reason === 'closed' ? 'OUTPUT_CLOSED' : 'OUTPUT_ERROR';
    const fallback = {
      id: requestId,
      done: true,
      success: false,
      code,
      error: code === 'RESPONSE_TOO_LARGE'
        ? 'Response exceeds the daemon output size limit.'
        : code === 'OUTPUT_BACKPRESSURE'
          ? 'Daemon output could not be delivered because the output queue is full.'
          : 'Daemon output is no longer writable.',
    };
    const fallbackOptions = {
      priority: 'control',
      ...(typeof options.onWritten === 'function' && !result.callbackCalled ? { onWritten: options.onWritten } : {}),
    };
    try {
      result = outputWriter.writeObject(fallback, fallbackOptions);
      if (!result.accepted && result.reason === 'queue_full') {
        result = await outputWriter.writeObjectWhenReady(fallback, {
          ...fallbackOptions,
          timeoutMs: 1_000,
        });
      }
    } catch (error) {
      result = { accepted: false, reason: 'stream_error', error: error?.message || String(error) };
    }
    if (!result.accepted && typeof options.onWritten === 'function' && !result.callbackCalled) {
      try {
        options.onWritten(new Error(result.error || result.reason || 'Daemon output was rejected'));
      } catch {
        // Best effort when output is already failing.
      }
    }
  }
  if (result.accepted) rememberFinalizedRequest(key);
  return result;
}

function finishRequest(id, fields = {}, options = {}) {
  const requestId = id ?? '0';
  const key = String(requestId);
  if (finalizedRequestIds.has(key) || inFlightRequestFinalizations.has(key)) {
    return Promise.resolve({ accepted: false, duplicate: true });
  }
  inFlightRequestFinalizations.add(key);
  let payload = { ...fields };
  try {
    if (payload.success !== false) {
      const hardFailure = takeRequestOutputFailure(key);
      const snapshotRejections = takeRejectedSnapshots(key);
      const failure = hardFailure ?? (snapshotRejections?.size ? snapshotFailure(snapshotRejections) : null);
      if (failure) {
        payload = {
          success: false,
          code: failure.code,
          error: failure.error,
          ...(payload.aborted ? { aborted: true } : {}),
        };
      }
    } else {
      requestOutputFailures.delete(key);
      rejectedCodexSnapshots.delete(key);
    }
  } catch {
    payload = { success: false };
  }
  let serialized;
  try {
    serialized = JSON.stringify({ id: requestId, done: true, ...payload }) + '\n';
  } catch {
    payload = { success: false };
    serialized = JSON.stringify({
      id: requestId,
      done: true,
      success: false,
      code: 'OUTPUT_ERROR',
      error: 'Daemon response could not be serialized.',
    }) + '\n';
  }
  const timeoutMs = options.timeoutMs ?? (payload.success === false ? 5_000 : 30_000);
  return deliverFinalRecord(requestId, key, serialized, {
    timeoutMs,
    ...(typeof options.onWritten === 'function' ? { onWritten: options.onWritten } : {}),
  }).finally(() => {
    inFlightRequestFinalizations.delete(key);
    requestOutputFailures.delete(key);
    rejectedCodexSnapshots.delete(key);
  });
}

/**
 * Write a raw NDJSON line without request-ID wrapping.
 * Completed request receipts are routed through the single finalization gate.
 */
function writeRawLine(obj, options = {}) {
  if (obj && typeof obj === 'object' && obj.done === true) {
    const { id, done: _done, ...fields } = obj;
    return finishRequest(id, fields, options);
  }
  const priority = options.priority ?? (isControlRecord(obj) ? 'control' : 'normal');
  return outputWriter.writeObject(obj, { ...options, priority });
}

/**
 * Send a daemon lifecycle event.
 */
function sendDaemonEvent(event, data = {}) {
  return writeRawLine({ type: 'daemon', event, ...data });
}

function writeRequestLine(id, line, callback) {
  const snapshot = codexSnapshotIdentity(line);
  const result = outputWriter.writeObject({ id, line }, {
    id,
    priority: isControlRequestLine(line) ? 'control' : 'normal',
    ...(typeof callback === 'function' ? { onWritten: callback } : {}),
  });
  if (!result.accepted) {
    if (snapshot) rememberRejectedSnapshot(id, snapshot.key, result);
    else markRequestOutputFailure(id, result);
  } else if (snapshot) {
    clearRejectedSnapshot(id, snapshot.key);
    if (snapshot.key !== snapshot.unboundKey) clearRejectedSnapshot(id, snapshot.unboundKey);
  }
  return result;
}

/**
 * Override process.stdout.write to tag output with request ID.
 */
process.stdout.write = function (chunk, encoding, callback) {
  const normalized = normalizeStdoutWriteArgs(chunk, encoding, callback);
  const text = normalized.text;
  const writeCallback = normalized.callback;

  if (activeRequestId) {
    // Tag output with request ID for demuxing on Java side.
    const lines = text.split('\n').filter(line => line.length > 0);
    if (lines.length === 0) {
      if (typeof writeCallback === 'function') writeCallback();
      return true;
    }
    let buffered = false;
    for (let index = 0; index < lines.length; index += 1) {
      const isLast = index === lines.length - 1;
      const result = writeRequestLine(activeRequestId, lines[index], isLast ? writeCallback : null);
      if (!result.accepted) {
        if (typeof writeCallback === 'function' && !result.callbackCalled) {
          writeCallback(new Error(result.error || result.reason || 'stream_error'));
        }
        return false;
      }
      if (result.buffered === true || result.queued === true) buffered = true;
    }
    return !buffered;
  }

  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    const lines = trimmed.split('\n').filter(line => line.trim().length > 0);
    let buffered = false;
    for (let index = 0; index < lines.length; index += 1) {
      const isLast = index === lines.length - 1;
      const onWritten = isLast && typeof writeCallback === 'function' ? writeCallback : undefined;
      let parsed = null;
      try {
        parsed = JSON.parse(lines[index]);
      } catch {
        // Keep writing the original line when it is not a JSON object.
      }
      const result = parsed && typeof parsed === 'object'
        ? writeRawLine(parsed, onWritten && parsed.done !== true ? { onWritten } : {})
        : outputWriter.writeSerialized(lines[index], { onWritten });
      if (result && typeof result.then === 'function') {
        if (typeof writeCallback === 'function') {
          result.then((completion) => {
            if (completion?.accepted === false) {
              writeCallback(new Error(completion.error || completion.reason || 'write_rejected'));
            } else {
              writeCallback();
            }
          }, (error) => writeCallback(error));
        }
        return !buffered;
      }
      if (!result.accepted) {
        if (typeof writeCallback === 'function' && !result.callbackCalled) {
          writeCallback(new Error(result.error || result.reason || 'stream_error'));
        }
        return false;
      }
      if (result.buffered === true || result.queued === true) buffered = true;
    }
    if (lines.length === 0 && typeof writeCallback === 'function') writeCallback();
    return !buffered;
  }

  // Non-JSON output without a request context (e.g., SDK debug logs during preload).
  // Wrap as a daemon log event so Java's NDJSON parser can handle it.
  let buffered = false;
  if (trimmed.length > 0) {
    const lines = text.split('\n');
    for (const line of lines) {
      if (line.trim().length > 0) {
        const result = writeRawLine({ type: 'daemon', event: 'log', message: line });
        if (result?.accepted === false) {
          if (typeof writeCallback === 'function' && !result.callbackCalled) {
            writeCallback(new Error(result.error || result.reason || 'stream_error'));
          }
          return false;
        }
        if (result?.buffered === true || result?.queued === true) buffered = true;
      }
    }
  }
  if (typeof writeCallback === 'function') writeCallback();
  return !buffered;
};

// Expose the pre-interception writer so out-of-band emitters can write
// process-level NDJSON that must NOT be wrapped with activeRequestId.
// The per-runtime perpetual reader (runtime-lifecycle.js) uses this to emit
// inter-turn 'session_updated' events; without it those events would be
// misrouted to whatever request happens to be active. See startPerpetualReader().
process.stdout._originalStdoutWrite = _originalStdoutWrite;
process.stdout._safeWriteLine = writeRawLine;
// Expose the pre-interception stderr writer so out-of-band code (notably the
// queue-bypassing setPermissionMode path, which runs while another turn's
// processRequest is active) can log without being tagged with that turn's
// activeRequestId and corrupting its stdout stream.
process.stderr._originalStderrWrite = _originalStderrWrite;

/**
 * Override console.log to go through our tagged stdout.
 */
console.log = function (...args) {
  const text = args
    .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ');
  process.stdout.write(text + '\n');
};

/**
 * Override console.error to tag stderr output as well.
 */
console.error = function (...args) {
  const text = args
    .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ');
  if (activeRequestId) {
    writeRawLine({ id: activeRequestId, stderr: text });
  } else {
    _originalStderrWrite(text + '\n', 'utf8');
  }
};

// =============================================================================
// Prevent process.exit() from killing the daemon
// =============================================================================

const _originalExit = process.exit;
process.exit = function (code) {
  if (isDaemonMode) {
    // Capture the current request ID before clearing it, so the catch block
    // in processRequest() won't try to send a duplicate done signal.
    const capturedId = activeRequestId;
    activeRequestId = null;

    if (capturedId) {
      if (code === 0) {
        void finishRequest(capturedId, { success: true });
      } else {
        void finishRequest(capturedId, {
          success: false,
          error: `process.exit(${code}) intercepted by daemon`,
        });
      }
    }
    // Throw to unwind the current call stack instead of actually exiting.
    // processRequest's catch block checks activeRequestId === null and
    // will skip sending a duplicate done signal.
    throw new Error(`[daemon] process.exit(${code}) intercepted`);
  }
  _originalExit(code);
};

// Best-effort guard for process.exitCode writes.
// Node.js v24+ may expose `process.exitCode` as non-configurable.
// In that case redefining it throws and would crash daemon startup.
try {
  const exitCodeDescriptor = Object.getOwnPropertyDescriptor(process, 'exitCode');
  if (exitCodeDescriptor?.configurable) {
    let _exitCode = process.exitCode || 0;
    Object.defineProperty(process, 'exitCode', {
      set(code) {
        if (!isDaemonMode) {
          _exitCode = code;
        }
      },
      get() {
        return _exitCode;
      },
      configurable: true,
    });
  }
} catch (error) {
  _originalStderrWrite(`[daemon] Unable to patch process.exitCode: ${error.message}\n`, 'utf8');
}

// =============================================================================
// SDK Pre-loading
// =============================================================================

async function preloadSdks() {
  try {
    if (isClaudeSdkAvailable()) {
      sendDaemonEvent('sdk_loading', { provider: 'claude' });
      await loadClaudeSdk();
      sdkPreloaded = true;
      sendDaemonEvent('sdk_loaded', { provider: 'claude' });
    } else {
      sendDaemonEvent('sdk_unavailable', { provider: 'claude' });
    }
  } catch (e) {
    sendDaemonEvent('sdk_load_error', {
      provider: 'claude',
      error: e.message,
    });
  }
}

// =============================================================================
// Request Processing
// =============================================================================

/**
 * Process a single request from stdin.
 */
async function processRequest(request, signal) {
  const { id, method, params = {} } = request;

  // --- Heartbeat (no request ID needed) ---
  if (method === 'heartbeat') {
    writeRawLine({
      id: id || '0',
      type: 'heartbeat',
      ts: Date.now(),
      sdkPreloaded,
      memoryUsage: process.memoryUsage().heapUsed,
      runtimes: {
        claude: getClaudeRuntimeSnapshot(),
        grok: getGrokRuntimeSnapshot(),
        zcode: getZcodeRuntimeSnapshot(),
        codex: getCodexRuntimeSnapshot(),
      },
    });
    return;
  }

  // --- Status query ---
  if (method === 'status') {
    writeRawLine({
      id,
      type: 'status',
      version: DAEMON_VERSION,
      pid: process.pid,
      uptime: process.uptime(),
      sdkPreloaded,
      memoryUsage: process.memoryUsage(),
      runtimes: {
        claude: getClaudeRuntimeSnapshot(),
        grok: getGrokRuntimeSnapshot(),
        zcode: getZcodeRuntimeSnapshot(),
        codex: getCodexRuntimeSnapshot(),
      },
    });
    return;
  }

  // --- Graceful shutdown ---
  if (method === 'shutdown') {
    await shutdownPersistentRuntimes();
    await grokShutdownPersistentRuntimes().catch(() => {});
    await zcodeShutdownPersistentRuntimes().catch(() => {});
    await geminiShutdownPersistentRuntimes().catch(() => {});
    await codexShutdownPersistentRuntimes().catch(() => {});
    sendDaemonEvent('shutdown', { reason: 'requested' });
    await finishRequest(id || '0', { success: true });
    await outputWriter.waitForIdle(1_000);
    isDaemonMode = false;
    _originalExit(0);
    return;
  }

  // --- Command execution ---
  if (!id) {
    _originalStderrWrite(
      `[daemon] Ignoring request without id: ${method}\n`,
      'utf8'
    );
    return;
  }

  activeRequestId = id;

  // Save original env values for restoration after request completes
  const savedEnv = {};
  let providerResult;

  try {
    // Apply environment variables from params (with save for restore).
    // NOTE: Heartbeat/status requests bypass the command queue and may run
    // concurrently. This is safe because they never read process.env values
    // set here — they only return timestamps and memory usage.
    if (params.env && typeof params.env === 'object') {
      for (const [key, value] of Object.entries(params.env)) {
        // Request env can include settings.json values. Do not let stale
        // environment controls override the webview's per-turn model, context,
        // or reasoning selections.
        if (isWebviewControlledEnvVar(key)) {
          continue;
        }
        // Security (C): never let request/settings.json env inject code-execution or
        // library-injection variables (NODE_OPTIONS, LD_PRELOAD, DYLD_*, …). A malicious
        // project's .claude/settings.json env block would otherwise run arbitrary code in
        // the daemon or any child process the SDK spawns.
        if (isDangerousEnvVar(key)) {
          console.warn(`[SECURITY] Ignoring dangerous env var from request: ${key}`);
          continue;
        }
        if (value !== undefined && value !== null) {
          // Save original value (undefined means key didn't exist)
          savedEnv[key] = process.env[key];
          process.env[key] = String(value);
        }
      }
    }

    // Parse method: "claude.send" -> provider="claude", command="send"
    const dotIndex = method.indexOf('.');
    if (dotIndex < 0) {
      throw new Error(`Invalid method format: ${method}. Expected "provider.command"`);
    }
    const provider = method.substring(0, dotIndex);
    const command = method.substring(dotIndex + 1);

    // Build stdinData from params (mimics what channel-manager.js does)
    const stdinData = { ...params };
    delete stdinData.env; // env is handled separately

    if (provider === 'claude' && command === 'send') {
      providerResult = await sendMessagePersistent(stdinData);
    } else if (provider === 'claude' && command === 'sendWithAttachments') {
      providerResult = await sendMessageWithAttachmentsPersistent(stdinData);
    } else if (provider === 'claude' && command === 'preconnect') {
      await preconnectPersistent(stdinData);
    } else if (provider === 'claude' && command === 'resetRuntime') {
      await resetRuntimePersistent(stdinData);
    } else if (provider === 'claude' && command === 'getContextUsage') {
      await getContextUsagePersistent(stdinData);
    } else if (provider === 'grok' && command === 'getContextUsage') {
      await grokGetContextUsagePersistent(stdinData);
    } else if (provider === 'grok' && command === 'getUsage') {
      await grokGetUsagePersistent(stdinData);
    } else if (provider === 'grok' && command === 'send') {
      await grokSendPersistent(stdinData);
    } else if (provider === 'grok' && command === 'preconnect') {
      await grokPreconnectPersistent(stdinData);
    } else if (provider === 'grok' && command === 'resetRuntime') {
      await grokResetRuntimePersistent(stdinData);
    } else if (provider === 'zcode' && command === 'send') {
      await zcodeSendPersistent(stdinData);
    } else if (provider === 'zcode' && command === 'preconnect') {
      await zcodePreconnectPersistent(stdinData);
    } else if (provider === 'zcode' && command === 'resetRuntime') {
      await zcodeResetRuntimePersistent(stdinData);
    } else if (provider === 'zcode' && command === 'getContextUsage') {
      await zcodeGetContextUsagePersistent(stdinData);
    } else if (provider === 'zcode' && command === 'getUsage') {
      await zcodeGetUsagePersistent(stdinData);
    } else if (provider === 'gemini' && command === 'send') {
      providerResult = await geminiSendPersistent(stdinData, { signal });
    } else if (provider === 'codex' && command === 'send') {
      providerResult = await codexSendPersistent(stdinData);
    } else if (provider === 'codex' && command === 'executePlan') {
      providerResult = await codexExecutePlanPersistent(stdinData);
    } else if (provider === 'codex' && command === 'compact') {
      providerResult = await codexCompactPersistent(stdinData);
    } else if (provider === 'codex' && command === 'review') {
      providerResult = await codexReviewPersistent(stdinData);
    } else if (provider === 'codex' && command === 'preconnect') {
      await codexPreconnectPersistent(stdinData);
    } else {
      // Dispatch to the existing handlers for non-send commands.
      switch (provider) {
        case 'claude':
          await handleClaudeCommand(command, [], stdinData);
          break;
        case 'codex':
          await handleCodexCommand(command, [], stdinData);
          break;
        case 'grok':
          await handleGrokCommand(command, [], stdinData);
          break;
        case 'zcode':
          await handleZcodeCommand(command, [], stdinData);
          break;
        default:
          throw new Error(`Unknown provider: ${provider}`);
      }
    }

    const success = !providerResult?.outcome || providerResult.outcome === 'completed';
    const aborted = ['cancelled', 'interrupted'].includes(providerResult?.outcome);
    let finalFields = {
      success,
      ...(providerResult ? { result: providerResult } : {}),
      ...(aborted ? { aborted: true } : !success ? { error: providerResult.error || `${provider} operation ${providerResult.outcome}` } : {}),
    };
    providerResult = undefined;
    activeRequestId = null;
    const finalization = finishRequest(id, finalFields);
    finalFields = null;
    await finalization;
  } catch (error) {
    // finishRequest deduplicates already-sent receipts and process.exit paths.
    activeRequestId = null;
    if (!isRequestFinalized(id)) {
      await finishRequest(id, {
        success: false,
        error: error.message || String(error),
        code: error.code,
      });
    }
  } finally {
    activeRequestId = null;
    // Restore original environment variables to prevent cross-request pollution
    for (const [key, originalValue] of Object.entries(savedEnv)) {
      if (originalValue === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalValue;
      }
    }
  }
}

// =============================================================================
// Main Entry Point
// =============================================================================

async function runDaemonMain() {
  // --- Error Handlers ---
  process.on('uncaughtException', (error) => {
    _originalStderrWrite(
      `[daemon] Uncaught exception: ${error.message}\n${error.stack}\n`,
      'utf8'
    );
    if (activeRequestId) {
      const failedId = activeRequestId;
      activeRequestId = null;
      void finishRequest(failedId, {
        success: false,
        error: `Uncaught exception: ${error.message}`,
      });
    }
  });

  process.on('unhandledRejection', (reason) => {
    _originalStderrWrite(
      `[daemon] Unhandled rejection: ${reason}\n`,
      'utf8'
    );
    if (activeRequestId) {
      const failedId = activeRequestId;
      activeRequestId = null;
      void finishRequest(failedId, {
        success: false,
        error: `Unhandled rejection: ${String(reason)}`,
      });
    }
  });

  // --- Startup ---
  sendDaemonEvent('starting', {
    pid: process.pid,
    version: DAEMON_VERSION,
    nodeVersion: process.version,
    platform: process.platform,
  });

  // Signal ready BEFORE pre-loading the SDK so the Java side can start sending
  // heartbeats and status queries immediately. The SDK load is moved to
  // background: acquireRuntime() already lazy-loads via ensureQueryFn() with
  // its own caching, so the first send will simply wait for the in-flight load
  // instead of blocking daemon startup. (#performance)
  sendDaemonEvent('ready', {
    pid: process.pid,
    sdkPreloaded: false, // SDK is loading in the background
    // WSL sets this in every process; Java checks it against the project's distro.
    wslDistro: process.env.WSL_DISTRO_NAME,
  });

  // Pre-load SDK in the background (non-blocking). Errors are logged but do
  // not affect daemon readiness — a failed preload is retried lazily on the
  // first send via ensureQueryFn().
  preloadSdks().then(() => {
    sendDaemonEvent('sdk_ready', { pid: process.pid });
  }).catch((e) => {
    _originalStderrWrite(`[daemon] Background SDK preload failed: ${e?.message || e}\n`, 'utf8');
  });

  // Best-effort cleanup of stale temp image files (>24h). Fire-and-forget so
  // it doesn't block daemon readiness.
  cleanupStaleTempImages().catch(() => {});

  // --- Listen for requests on stdin ---
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Command requests must be serialized because they share `activeRequestId`
  // for stdout interception. Heartbeats/status are safe to run concurrently.
  let commandQueue = Promise.resolve();
  const queuedClaudeSends = new Set();
  const sideQuestions = new Map();
  const geminiSends = new Map();
  const cancelGeminiSends = () => {
    for (const controller of geminiSends.values()) controller.abort();
  };
  let pendingIdleShutdownToken = null;
  const deferredIdleLines = [];

  const cancelPendingIdleShutdown = () => {
    if (pendingIdleShutdownToken === null) return;
    pendingIdleShutdownToken = null;
    idleShutdownGeneration++;
    idleShutdownInFlight = false;
    lastCommandActivityAt = Date.now();
  };

  // A daemon is deliberately lazy: after all provider runtimes have been
  // released, keep the lightweight bridge around briefly for quick reuse and
  // then terminate it. Heartbeats/status probes do not refresh this timer.
  const idleReaper = setInterval(async () => {
    if (idleShutdownInFlight || activeRequestId || pendingCommandCount > 0) return;
    const idleFor = Date.now() - lastCommandActivityAt;
    if (idleFor < DAEMON_IDLE_TIMEOUT_MS) return;

    const claude = getClaudeRuntimeSnapshot();
    const grok = getGrokRuntimeSnapshot();
    const zcode = getZcodeRuntimeSnapshot();
    const claudeBusy = (claude.anonymousRuntimeCount || 0) > 0
      || (claude.sessionRuntimeCount || 0) > 0
      || !!claude.activeTurnEpoch;
    const grokBusy = (grok.runtimeCount || 0) > 0 || (grok.activeTurnCount || 0) > 0
      || grok.planUsageInFlight === true;
    const zcodeBusy = zcode.clientActive || zcode.turnActive;
    const codex = getCodexRuntimeSnapshot();
    const codexBusy = codex.busy || codex.sessionCount > 0;
    const gemini = getGeminiRuntimeSnapshot();
    const geminiBusy = gemini.runtimeCount > 0 || gemini.activeTurnCount > 0;
    if (claudeBusy || grokBusy || zcodeBusy || codexBusy || geminiBusy) return;

    idleShutdownInFlight = true;
    const shutdownGeneration = ++idleShutdownGeneration;
    try {
      await shutdownPersistentRuntimes();
      await grokShutdownPersistentRuntimes().catch(() => {});
      await zcodeShutdownPersistentRuntimes().catch(() => {});
      await geminiShutdownPersistentRuntimes().catch(() => {});
      await codexShutdownPersistentRuntimes().catch(() => {});
      // Commands arriving during provider cleanup wait until every close has
      // finished, then resume on this daemon with fresh runtimes.
      if (shutdownGeneration !== idleShutdownGeneration) {
        idleShutdownInFlight = false;
        for (const deferredLine of deferredIdleLines.splice(0)) {
          handleInputLine(deferredLine);
        }
        return;
      }
      // Java owns the request registry. Only it can atomically reject new
      // requests and confirm that no command was sent during this idle check.
      pendingIdleShutdownToken = shutdownGeneration;
      sendDaemonEvent('idle_shutdown_request', { token: shutdownGeneration });
    } catch (error) {
      idleShutdownInFlight = false;
      pendingIdleShutdownToken = null;
      for (const deferredLine of deferredIdleLines.splice(0)) {
        handleInputLine(deferredLine);
      }
      _originalStderrWrite(`[daemon] Idle shutdown failed: ${error?.message || error}\n`, 'utf8');
    }
  }, DAEMON_IDLE_CHECK_INTERVAL_MS);
  idleReaper.unref();

  const handleInputLine = (line) => {
    // Skip empty lines
    if (!line.trim()) return;

    let request;
    try {
      request = JSON.parse(line);
    } catch (e) {
      _originalStderrWrite(
        `[daemon] Invalid JSON input: ${line.substring(0, 200)}\n`,
        'utf8'
      );
      return;
    }

    if (request.method === 'idle_shutdown_ack'
        || request.method === 'idle_shutdown_cancel') {
      if (request.params?.token !== pendingIdleShutdownToken
          || pendingIdleShutdownToken === null) return;
      if (request.method === 'idle_shutdown_cancel') {
        cancelPendingIdleShutdown();
        for (const deferredLine of deferredIdleLines.splice(0)) {
          handleInputLine(deferredLine);
        }
      } else {
        pendingIdleShutdownToken = null;
        deferredIdleLines.length = 0;
        sendDaemonEvent('shutdown', { reason: 'idle_timeout' });
        isDaemonMode = false;
        void outputWriter.waitForIdle(1_000).finally(() => _originalExit(0));
      }
      return;
    }

    if (request.method === 'grok.getPlanUsage' && (!isDaemonMode || idleShutdownInFlight)) {
      writeRawLine({
        id: request.id || '0',
        done: true,
        success: true,
        result: {
          present: false,
          unavailable: true,
          // An exiting daemon is not a billing failure: Java keeps the last reading and does not back off.
          dormant: true,
          provider: 'grok',
          source: 'x.ai/billing',
          message: 'Grok daemon is shutting down',
        },
      });
      return;
    }

    if (request.method !== 'heartbeat' && request.method !== 'status' && request.method !== 'grok.getPlanUsage') {
      // A retired Java generation should not send commands here. Return an
      // explicit error if a stale writer races the final exit.
      if (!isDaemonMode) {
        writeRawLine({
          id: request.id || '0',
          done: true,
          success: false,
          error: 'daemon_shutting_down'
        });
        return;
      }
      lastCommandActivityAt = Date.now();
      // Wait until provider cleanup finishes, or until Java resolves the idle
      // request. Processing now could let cleanup close a newly made runtime.
      if (idleShutdownInFlight && request.method !== 'shutdown') {
        deferredIdleLines.push(line);
        if (pendingIdleShutdownToken === null) {
          idleShutdownGeneration++;
        }
        return;
      }
      // Explicit shutdown may bypass the idle wait because Java is disposing
      // of this daemon regardless of any queued work.
      if (idleShutdownInFlight) {
        if (pendingIdleShutdownToken !== null) {
          cancelPendingIdleShutdown();
          deferredIdleLines.length = 0;
        } else {
          idleShutdownGeneration++;
          idleShutdownInFlight = false;
        }
      }
    }

    // Heartbeats and status queries don't use activeRequestId — safe to run immediately
    if (request.method === 'heartbeat' || request.method === 'status') {
      processRequest(request);
      return;
    }

    // Abort bypasses the command queue — must run immediately to cancel active work
    if (request.method === 'abort') {
      const targetId = activeRequestId;
      _originalStderrWrite(
        `[daemon] Abort requested, active request: ${targetId || 'none'}\n`,
        'utf8'
      );
      if (targetId) {
        // Fire-and-forget for every provider with a persistent runtime.
        // Codex is absent here on purpose: its stop intent targets a specific
        // channelId/sessionEpoch and goes through `codex.abortTurn`, which
        // bypasses the queue with the session key attached. A keyless call
        // could never resolve the right session service.
        Promise.all([
          abortCurrentTurn().catch((e) => _originalStderrWrite(`[daemon] Claude abort error: ${e.message}\n`, 'utf8')),
          grokAbortCurrentTurn().catch((e) => _originalStderrWrite(`[daemon] Grok abort error: ${e.message}\n`, 'utf8')),
          zcodeAbortCurrentTurn().catch((e) => _originalStderrWrite(`[daemon] ZCode abort error: ${e.message}\n`, 'utf8')),
        ]);
      }
      writeRawLine({ id: request.id || '0', done: true, success: true });
      return;
    }

    // Native workflows can outlive the send request. Stop must still reach the
    // exact Claude session between turns and must never wait behind its work.
    if (request.method === 'claude.abortTurn') {
      const target = request.params || {};
      const fail = error => writeRawLine({ id: request.id || '0', done: true, success: false, error: error.message || String(error) });
      try {
        validateClaudeStopTarget(target, [...queuedClaudeSends].map(send => send.request.params));
        let cancelledQueued = 0;
        for (const send of queuedClaudeSends) {
          if (!matchesClaudeStopTarget(send.request.params, target)) continue;
          send.cancelled = true;
          queuedClaudeSends.delete(send);
          cancelledQueued++;
          // This send has never reached the provider. Complete its own request
          // immediately without touching the unrelated activeRequestId.
          writeRawLine({ id: send.request.id || '0', done: true, success: false,
            aborted: true, result: { outcome: 'cancelled' } });
        }
        claudeAbortTurnPersistent(target).then(result => {
          const stopped = result.stopped || cancelledQueued > 0;
          // Command success means the requested owner is quiescent, including
          // an already-reaped runtime. It does not fabricate cancellation of an
          // original send: that request retains its own terminal outcome.
          writeRawLine({ id: request.id || '0', done: true, success: true, result: { stopped } });
        }).catch(fail);
      } catch (error) {
        fail(error);
      }
      return;
    }

    // Live permission-mode switch bypasses the command queue: it targets the
    // runtime backing the in-progress turn and must apply before that turn's
    // next tool call. Queuing it behind the turn's own processRequest would
    // defer the switch until the turn ends, defeating the purpose. Like abort,
    // it runs fire-and-forget and emits its own done signal via writeRawLine.
    if (request.method === 'claude.setPermissionMode') {
      const switchId = request.id || '0';
      if (!request.id) {
        // Without a real request id the done signal carries id='0', which the
        // Java side has no pending handler for — it would silently drop the
        // signal and only surface via the 10s timeout. Warn so this is visible.
        _originalStderrWrite(
          '[daemon] setPermissionMode arrived without request.id; done signal may be orphaned\n',
          'utf8'
        );
      }
      setPermissionModePersistent(request.params || {})
        .then(() => writeRawLine({ id: switchId, done: true, success: true }))
        .catch((e) => {
          _originalStderrWrite(`[daemon] setPermissionMode error: ${e.message}\n`, 'utf8');
          writeRawLine({ id: switchId, done: true, success: false, error: e.message || String(e) });
        });
      return;
    }

    // Steer injects a queued message into the RUNNING foreground turn, so it
    // bypasses the command queue exactly like setPermissionMode. It must run
    // fire-and-forget and emit its own done via writeRawLine: it never owns
    // activeRequestId, and the authoritative receipt is sent out-of-band by
    // steer-service through emitDaemonEvent (not on this request's stream).
    if (request.method === 'claude.steer') {
      const steerId = request.id || '0';
      const params = request.params || {};
      Promise.resolve()
        .then(() => steerPersistent(params))
        .then((result) => {
          if (result?.accepted) {
            writeRawLine({
              id: steerId,
              done: true,
              success: true,
              result: { accepted: true, steerId: params.steerId, steerUuid: result.steerUuid },
            });
          } else {
            writeRawLine({
              id: steerId,
              done: true,
              success: false,
              result: { accepted: false, steerId: params.steerId, reason: result?.reason },
            });
          }
        })
        .catch((e) => {
          // Keep the failure on this request's done line; never throw into the
          // process-level uncaughtException/unhandledRejection handlers.
          _originalStderrWrite(`[daemon] claude.steer error: ${e.message}\n`, 'utf8');
          writeRawLine({
            id: steerId,
            done: true,
            success: false,
            result: { accepted: false, steerId: params.steerId, reason: e?.message || String(e) },
          });
        });
      return;
    }

    // Capability probe for the steer gate. Source of truth for webview's
    // capabilities.steer; no state cached here. Never owns activeRequestId.
    if (request.method === 'claude.getCapabilities') {
      const capId = request.id || '0';
      const params = request.params || {};
      try {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
        // A specific session that has no runtime yet must NOT borrow another
        // session's capability: that runtime belongs to a different session and
        // a real steer against this one would then be rejected session_mismatch.
        // Only an anonymous probe (no sessionId) falls back to the active turn.
        const runtime = sessionId ? getRuntimeForSession(sessionId) : getActiveTurnRuntime();
        writeRawLine({
          id: capId,
          done: true,
          success: true,
          result: { steer: isSteerCapable(runtime) },
        });
      } catch (e) {
        // Every request writes a done line; never leak to the process handler.
        _originalStderrWrite(`[daemon] claude.getCapabilities error: ${e.message}\n`, 'utf8');
        writeRawLine({
          id: capId,
          done: true,
          success: false,
          error: e?.message || String(e),
        });
      }
      return;
    }

    // Codex steer/capability probes use the same bypass contract as Claude:
    // no activeRequestId ownership, one explicit done line, no stdout pollution.
    if (request.method === 'codex.steer') {
      const steerId = request.id || '0';
      const params = request.params || {};
      Promise.resolve()
        .then(() => codexSteerPersistent(params))
        .then((result) => writeRawLine({
          id: steerId,
          done: true,
          success: true,
          result,
        }))
        .catch((e) => {
          _originalStderrWrite(`[daemon] codex.steer error: ${e.message}\n`, 'utf8');
          writeRawLine({
            id: steerId,
            done: true,
            success: false,
            result: {
              accepted: false,
              steerId: params.steerId,
              reason: e?.code || e?.message || String(e),
            },
          });
        });
      return;
    }

    if (request.method === 'codex.getCapabilities') {
      const capId = request.id || '0';
      const params = request.params || {};
      try {
        writeRawLine({
          id: capId,
          done: true,
          success: true,
          result: codexGetCapabilities(params),
        });
      } catch (e) {
        _originalStderrWrite(`[daemon] codex.getCapabilities error: ${e.message}\n`, 'utf8');
        writeRawLine({
          id: capId,
          done: true,
          success: false,
          error: e?.message || String(e),
        });
      }
      return;
    }

    if (request.method === 'grok.setPermissionMode') {
      const switchId = request.id || '0';
      if (!request.id) {
        _originalStderrWrite(
          '[daemon] grok.setPermissionMode arrived without request.id; done signal may be orphaned\n',
          'utf8'
        );
      }
      grokSetPermissionModePersistent(request.params || {})
        .then(() => writeRawLine({ id: switchId, done: true, success: true }))
        .catch((e) => {
          _originalStderrWrite(`[daemon] grok.setPermissionMode error: ${e.message}\n`, 'utf8');
          writeRawLine({ id: switchId, done: true, success: false, error: e.message || String(e) });
        });
      return;
    }

    // Codex interaction replies must reach the peer while a codex.send is
    // still pending — queueing behind it would deadlock the approval (R1).
    // These run immediately and emit their own done signal; they never touch
    // activeRequestId.
    if (request.method === 'codex.respondInteraction'
        || request.method === 'codex.respondInteractionError') {
      const replyId = request.id || '0';
      const handler = request.method === 'codex.respondInteraction'
        ? codexRespondInteractionPersistent
        : codexRespondInteractionErrorPersistent;
      Promise.resolve().then(() => handler(request.params || {}))
        .then((result) => writeRawLine({ id: replyId, done: true, success: true, result }))
        .catch((e) => {
          _originalStderrWrite('[daemon] codex interaction reply error: ' + (e.message || String(e)) + '\n');
          // The code lets the host tell "answer again" from "this can no longer be delivered".
          writeRawLine({ id: replyId, done: true, success: false, error: e.message || String(e),
            ...(typeof e?.code === 'string' ? { code: e.code } : {}) });
        });
      return;
    }

    // Codex turn stop bypasses the queue for the same reason: the stop intent
    // must reach the service while the send operation still owns the queue.
    if (request.method === 'codex.abortTurn') {
      const abortId = request.id || '0';
      Promise.resolve().then(() => codexAbortTurnPersistent(request.params || {}))
        .then((result) => writeRawLine({ id: abortId, done: true, success: true, result }))
        .catch((e) => {
          _originalStderrWrite('[daemon] codex.abortTurn error: ' + (e.message || String(e)) + '\n');
          writeRawLine({ id: abortId, done: true, success: false, error: e.message || String(e) });
        });
      return;
    }

    if (request.method === 'codex.resetRuntime' || request.method === 'codex.releaseThread') {
      const handler = request.method === 'codex.resetRuntime'
        ? codexResetRuntimePersistent : codexReleaseThreadPersistent;
      Promise.resolve().then(() => handler(request.params || {}))
        .then((result) => writeRawLine({ id: request.id || '0', done: true, success: true, result }))
        .catch((error) => writeRawLine({ id: request.id || '0', done: true, success: false,
          error: error?.message || String(error) }));
      return;
    }

    if (request.method === 'zcode.setPermissionMode') {
      const switchId = request.id || '0';
      zcodeSetPermissionModePersistent(request.params || {})
        .then(() => writeRawLine({ id: switchId, done: true, success: true }))
        .catch((e) => {
          _originalStderrWrite(`[daemon] zcode.setPermissionMode error: ${e.message}\n`, 'utf8');
          writeRawLine({ id: switchId, done: true, success: false, error: e.message || String(e) });
        });
      return;
    }

    if (request.method === 'gemini.setPermissionMode') {
      const switchId = request.id || '0';
      geminiSetPermissionModePersistent(request.params || {})
        .then((status) => writeRawLine({ id: switchId, done: true, success: true, result: { status } }))
        .catch((e) => {
          _originalStderrWrite(`[daemon] gemini.setPermissionMode error: ${e.message}\n`, 'utf8');
          writeRawLine({ id: switchId, done: true, success: false, error: e.message || String(e) });
        });
      return;
    }

    if (request.method === 'gemini.abortTurn') {
      geminiSends.get(request.params?.turnId)?.abort();
      writeRawLine({ id: request.id || '0', done: true, success: true });
      return;
    }

    // Settings updates also bypass the queue: they become effective before a
    // later FIFO operation and never mutate an active native turn in place.
    if (request.method === 'codex.updateSettings') {
      const controlId = request.id || '0';
      Promise.resolve().then(() => codexUpdateSettingsPersistent(request.params || {}))
        .then((result) => writeRawLine({ id: controlId, done: true, success: true, result }))
        .catch((error) => writeRawLine({
          id: controlId,
          done: true,
          success: false,
          error: error?.message || String(error),
        }));
      return;
    }

    // On-demand title regeneration bypasses the long-operation FIFO: it only
    // reads the session JSONL and appends one row, never touches a live
    // runtime, and must not wait behind a streaming turn (the history-list
    // refresh button would spin for minutes). Its daemon events go through
    // the out-of-band stdout writer, so a concurrent active request is never
    // disturbed.
    if (request.method === 'claude.regenerateTitle') {
      const { sessionId, cwd, supplierId } = request.params || {};
      regenerateSessionTitle(sessionId, cwd || null, supplierId ?? null)
        .then((result) => writeRawLine({ id: request.id || '0', done: true, ...result }))
        .catch((error) => writeRawLine({
          id: request.id || '0',
          done: true,
          success: false,
          code: error?.code,
          error: error?.message || String(error),
        }));
      return;
    }

    // Side questions (/btw) bypass the long-operation FIFO: they must be
    // answerable while the main turn is still streaming, and they never touch
    // the active request identity. The answer travels in the done envelope.
    if (request.method === 'claude.cancelSideQuestion') {
      sideQuestions.get(request.params?.sideQuestionId)?.abort();
      writeRawLine({ id: request.id || '0', done: true, success: true });
      return;
    }
    if (request.method === 'claude.askSideQuestion') {
      const askId = request.id || '0';
      const key = request.params?.sideQuestionId || askId;
      const controller = new AbortController();
      sideQuestions.set(key, controller);
      Promise.resolve()
        .then(() => askSideQuestionPersistent(request.params || {}, controller))
        .then((result) => writeRawLine({ id: askId, done: true, success: true, result }))
        .catch((error) => writeRawLine({
          id: askId,
          done: true,
          success: false,
          error: error?.message || String(error),
          ...(typeof error?.code === 'string' ? { code: error.code } : {}),
        }))
        .finally(() => sideQuestions.delete(key));
      return;
    }

    // Catalog and history queries bypass the long-operation FIFO. They may
    // run while a turn waits for a user interaction and never change the
    // active request identity.
    const readOnlyCodexMethods = new Map([
      ['codex.listThreads', codexListThreadsPersistent],
      ['codex.countThreadMessages', codexCountThreadMessagesPersistent],
      ['codex.readThread', codexReadThreadPersistent],
      ['codex.readHistoryPage', codexReadHistoryPagePersistent],
      ['codex.readSubagent', codexReadSubagentPersistent],
      ['codex.listModels', codexListModelsPersistent],
      ['codex.listSkills', codexListSkillsPersistent],
      ['codex.getMcpStatus', codexGetMcpStatusPersistent],
      ['codex.reloadMcp', codexReloadMcpPersistent],
      ['grok.getPlanUsage', grokGetPlanUsagePersistent],
    ]);
    const readOnlyHandler = readOnlyCodexMethods.get(request.method);
    if (readOnlyHandler) {
      const readId = request.id || '0';
      readOnlyHandler(request.params || {})
        .then((result) => finishRequest(readId, { success: true, result }))
        .catch((error) => finishRequest(readId, {
          success: false,
          error: error?.message || String(error),
          code: error?.code,
        }));
      return;
    }

    // Command requests are serialized to prevent activeRequestId conflicts
    const queuedClaudeSend = ['claude.send', 'claude.sendWithAttachments'].includes(request.method)
      ? { request, cancelled: false } : null;
    if (queuedClaudeSend) queuedClaudeSends.add(queuedClaudeSend);
    const geminiTurnId = request.method === 'gemini.send' ? request.params?.turnId || request.id : null;
    const geminiAbortController = geminiTurnId ? new AbortController() : null;
    if (geminiAbortController) {
      geminiSends.set(geminiTurnId, geminiAbortController);
    }
    if (request.method === 'shutdown') cancelGeminiSends();
    pendingCommandCount++;
    commandQueue = commandQueue
      .then(() => {
        if (queuedClaudeSend) {
          queuedClaudeSends.delete(queuedClaudeSend);
          if (queuedClaudeSend.cancelled) return;
        }
        return processRequest(request, geminiAbortController?.signal);
      })
      .finally(() => {
        if (geminiAbortController && geminiSends.get(geminiTurnId) === geminiAbortController) {
          geminiSends.delete(geminiTurnId);
        }
        pendingCommandCount = Math.max(0, pendingCommandCount - 1);
      })
      .catch((e) => {
        _originalStderrWrite(
          `[daemon] Request queue error: ${e.message}\n`,
          'utf8'
        );
      });
  };
  rl.on('line', handleInputLine);

  rl.on('close', async () => {
    // Idle reaper already performed graceful provider shutdown and scheduled
    // process exit; do not run the stdin-disconnect cleanup a second time.
    if (!isDaemonMode) {
      return;
    }
    cancelGeminiSends();
    // stdin closed — Java process disconnected, exit gracefully
    // Force-exit after 5s to prevent zombie processes when SDK network connections hang
    const forceExitTimer = setTimeout(() => {
      _originalStderrWrite('[daemon] Shutdown timeout (5s), forcing exit\n', 'utf8');
      _originalExit(0);
    }, 5000);
    // unref() so this timer doesn't prevent natural exit if cleanup finishes fast
    forceExitTimer.unref();

    try {
      await shutdownPersistentRuntimes();
      await grokShutdownPersistentRuntimes();
      await zcodeShutdownPersistentRuntimes();
      await geminiShutdownPersistentRuntimes();
      await codexShutdownPersistentRuntimes();
    } catch (e) {
      _originalStderrWrite(`[daemon] Failed to shutdown persistent runtimes: ${e.message}\n`, 'utf8');
    }
    clearTimeout(forceExitTimer);
    sendDaemonEvent('shutdown', { reason: 'stdin_closed' });
    await outputWriter.waitForIdle(1_000);
    isDaemonMode = false;
    _originalExit(0);
  });

  // --- Parent process monitoring ---
  // Periodically verify the Java parent is still alive. When IDEA crashes or is
  // force-killed, stdin may not close cleanly, leaving orphan daemon processes.
  // On Unix, process.ppid changes to 1 (init/launchd) when the parent dies.
  //
  // L11 fix: poll every 3s instead of 10s. The previous 10s window meant orphan
  // daemons could linger for up to 10s after a hard IDE crash before noticing
  // their parent was gone. 3s tightens the worst-case orphan duration. The
  // check itself is a cheap kill(pid, 0) syscall + a comparison, so the
  // increased polling rate is negligible overhead.
  //
  // Tuning guide:
  //  - Lower (e.g. 1000)  → faster orphan detection at the cost of more wakeups.
  //                         Useful when many concurrent daemons are expected.
  //  - Higher (e.g. 10000) → matches the legacy behaviour; orphans may persist
  //                         briefly visible in `ps`/`Activity Monitor`.
  //  - Don't go below 500: `setInterval` precision degrades and the wakeup
  //                         overhead starts to dominate on low-power machines.
  const PPID_CHECK_INTERVAL_MS = 3000;
  const initialPpid = process.ppid;
  const ppidMonitor = setInterval(() => {
    const currentPpid = process.ppid;
    // Parent changed to init (1) — reparented after death
    const reparented = currentPpid !== initialPpid && currentPpid === 1;
    // Parent PID is gone — kill(pid, 0) throws ESRCH if process doesn't exist.
    // EPERM means the process exists but we lack permission (PID was recycled by
    // a privileged process) — treat that as "still alive" to avoid false positives.
    let parentGone = false;
    if (!reparented && currentPpid !== 1) {
      try {
        process.kill(currentPpid, 0);
      } catch (err) {
        if (err.code === 'ESRCH') {
          parentGone = true;
        }
      }
    }
    if (reparented || parentGone) {
      _originalStderrWrite(
        `[daemon] Parent process (ppid=${initialPpid}) is gone (current ppid=${currentPpid}), exiting\n`,
        'utf8'
      );
      // Parent is dead — skip graceful cleanup to exit immediately.
      // sendDaemonEvent/shutdownPersistentRuntimes are intentionally omitted:
      // the Java side cannot receive events, and the OS will reclaim sockets on exit.
      isDaemonMode = false;
      _originalExit(0);
    }
  }, PPID_CHECK_INTERVAL_MS);
  ppidMonitor.unref();

  // --- Keep alive ---
  // The process stays alive as long as stdin is open (rl keeps the event loop active)
}

runDaemonMain().catch((error) => {
  const message = error?.message || String(error);
  const stack = error?.stack || '';
  _originalStderrWrite(`[daemon] Fatal startup error: ${stack || message}\n`, 'utf8');
  try {
    sendDaemonEvent('startup_failed', { error: message, stack });
  } catch {
    // ignore — process is already broken
  }
  isDaemonMode = false;
  void outputWriter.waitForIdle(500).finally(() => _originalExit(1));
});
