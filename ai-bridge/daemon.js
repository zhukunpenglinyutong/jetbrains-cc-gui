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

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'readline';
import { setFatalProcessEventHandler } from './utils/daemon-process-events.js';
import { DaemonOutputWriter, normalizeStdoutWriteArgs } from './utils/daemon-output-writer.js';
import { startSerialCommand } from './daemon/serial-commands.js';
import { loadClaudeSdk, isClaudeSdkAvailable } from './utils/sdk-loader.js';
import {
  shutdownPersistentRuntimes,
  getSnapshot as getClaudeRuntimeSnapshot,
} from './services/claude/persistent-query-service.js';
import {
  shutdownPersistentRuntimes as grokShutdownPersistentRuntimes,
  getPlanUsagePersistent as grokGetPlanUsagePersistent,
  getRuntimeSnapshot as getGrokRuntimeSnapshot
} from './services/grok/persistent-acp-service.js';
import {
  shutdownPersistentRuntimes as zcodeShutdownPersistentRuntimes,
  getRuntimeSnapshot as getZcodeRuntimeSnapshot
} from './services/zcode/persistent-zcode-service.js';
import {
  shutdownPersistentRuntimes as geminiShutdownPersistentRuntimes,
  getRuntimeSnapshot as getGeminiRuntimeSnapshot
} from './services/gemini/persistent-agy-service.js';
import {
  codexListThreadsPersistent,
  codexCountThreadMessagesPersistent,
  codexReadThreadPersistent,
  codexReadHistoryPagePersistent,
  codexReadSubagentPersistent,
  codexListModelsPersistent,
  codexValidateSupplierPersistent,
  codexListSkillsPersistent,
  codexGetMcpStatusPersistent,
  codexReloadMcpPersistent,
  cancelPendingCodexControls,
  codexShutdownPersistentRuntimes,
  getCodexRuntimeSnapshot,
  setCodexPristineBaseEnv,
} from './services/codex/persistent-codex-service.js';
import { injectStartupEnvVars } from './config/api-config.js';
import { cleanupStaleTempImages } from './services/claude/attachment-service.js';
import { applyRequestEnvironment, restoreRequestEnvironment } from './daemon/request-environment.js';
import { dispatchClaudeControl } from './daemon/claude-controls.js';
import { cancelQueuedCodexCommands, dispatchCodexControl, trackCodexCommand } from './daemon/codex-controls.js';
import { dispatchRuntimeControl } from './daemon/runtime-controls.js';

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

// Keep only the identity in async resources. SDK readers can outlive a turn.
const commandScope = new AsyncLocalStorage();
let activeRequest = null;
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
// Scope failures to a command instance, never to a reusable wire ID.
const requestOutputFailures = new WeakMap();
const rejectedCodexSnapshots = new WeakMap();
const deliveredAuthoritativeSnapshots = new WeakMap();
let lastOutputDropNoticeAt = 0;
let fatalOutputHandled = false;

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
    threadId,
    turnId,
    itemId,
    authoritative: message.codexAuthoritative === true,
  };
}

function snapshotMatches(record, snapshot) {
  return Boolean(record && snapshot)
    && record.threadId === snapshot.threadId
    && record.itemId === snapshot.itemId
    && (record.turnId === snapshot.turnId || !record.turnId || !snapshot.turnId);
}

function handleFatalOutputError(error) {
  try {
    _originalStderrWrite(`[daemon] Fatal stdout failure: ${error?.message || String(error)}\n`, 'utf8');
  } catch {
    // stderr may already be gone; exit still fails pending Java requests.
  }
  if (!isDaemonMode || fatalOutputHandled) return;
  fatalOutputHandled = true;
  isDaemonMode = false;
  setImmediate(() => _originalExit(1));
}

const outputWriter = new DaemonOutputWriter(process.stdout, {
  write: (chunk, encoding, callback) => _originalStdoutWrite(chunk, encoding, callback),
  onError: (error) => handleFatalOutputError(error),
  onReject: (result) => {
    if (result.reason === 'line_too_large') {
      notifyDroppedOutput(`dropped oversized NDJSON line (${result.bytes} bytes)`);
    } else if (['queue_full', 'queue_timeout', 'waiter_limit', 'terminal_capacity', 'terminal_record_too_large'].includes(result.reason)) {
      notifyDroppedOutput('NDJSON output queue is full');
    }
  },
});

function markRequestOutputFailure(key, result) {
  if (requestOutputFailures.has(key)) return;
  const tooLarge = result?.reason === 'line_too_large';
  requestOutputFailures.set(key, {
    code: tooLarge ? 'RESPONSE_TOO_LARGE' : 'OUTPUT_BACKPRESSURE',
    error: tooLarge
      ? 'A response line exceeded the daemon output size limit.'
      : 'A response line could not be queued because daemon output is backpressured.',
  });
}

function takeRequestOutputFailure(key) {
  const failure = requestOutputFailures.get(key) ?? null;
  requestOutputFailures.delete(key);
  return failure;
}

function rememberRejectedSnapshot(key, snapshot, result) {
  let snapshots = rejectedCodexSnapshots.get(key);
  if (!snapshots) {
    snapshots = new Map();
    rejectedCodexSnapshots.set(key, snapshots);
  }
  for (const [existingKey, existing] of [...snapshots.entries()]) {
    if (!snapshotMatches(existing, snapshot)) continue;
    if (existing.authoritative && !snapshot.authoritative) return;
    if (existingKey !== snapshot.key) snapshots.delete(existingKey);
  }
  snapshots.set(snapshot.key, {
    reason: result?.reason ?? 'queue_full',
    threadId: snapshot.threadId,
    turnId: snapshot.turnId,
    itemId: snapshot.itemId,
    authoritative: snapshot.authoritative,
  });
}

function clearRejectedSnapshots(key, snapshot, { includeAuthoritative = false } = {}) {
  const snapshots = rejectedCodexSnapshots.get(key);
  if (!snapshots) return;
  for (const [existingKey, existing] of [...snapshots.entries()]) {
    if (!snapshotMatches(existing, snapshot)) continue;
    if (existing.authoritative && !includeAuthoritative) continue;
    snapshots.delete(existingKey);
  }
  if (snapshots.size === 0) rejectedCodexSnapshots.delete(key);
}

function takeRejectedSnapshots(key) {
  const snapshots = rejectedCodexSnapshots.get(key) ?? null;
  rejectedCodexSnapshots.delete(key);
  return snapshots;
}

function snapshotFailure(snapshots) {
  for (const record of snapshots.values()) {
    if ((record?.reason ?? record) === 'line_too_large') {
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

function rememberDeliveredAuthoritative(key, snapshot) {
  let delivered = deliveredAuthoritativeSnapshots.get(key);
  if (!delivered) {
    delivered = new Map();
    deliveredAuthoritativeSnapshots.set(key, delivered);
  }
  delivered.set(snapshot.key, {
    threadId: snapshot.threadId,
    turnId: snapshot.turnId,
    itemId: snapshot.itemId,
  });
}

function hasDeliveredAuthoritative(key, snapshot) {
  const delivered = deliveredAuthoritativeSnapshots.get(key);
  if (!delivered) return false;
  for (const record of delivered.values()) {
    if (snapshotMatches(record, snapshot)) return true;
  }
  return false;
}

async function deliverFinalRecord(requestId, serialized, options = {}) {
  const onWritten = typeof options.onWritten === 'function' ? options.onWritten : null;
  const writeOptions = {
    priority: 'control',
    durable: true,
    ...(onWritten ? { onWritten } : {}),
  };
  let result;
  try {
    result = await outputWriter.writeSerializedWhenReady(serialized, writeOptions);
  } catch (error) {
    result = { accepted: false, reason: 'stream_error', error: error?.message || String(error) };
  }
  if (result.accepted) return result;
  let fallback = null;
  if (result.reason === 'line_too_large') {
    fallback = {
      code: 'RESPONSE_TOO_LARGE',
      error: 'Response exceeds the daemon output size limit.',
    };
  } else if (result.reason === 'terminal_record_too_large') {
    fallback = {
      code: 'OUTPUT_BACKPRESSURE',
      error: 'Daemon output is backpressured; the full response cannot be retained.',
    };
  } else if (result.reason === 'terminal_capacity') {
    handleFatalOutputError(new Error('Daemon terminal delivery capacity exhausted'));
  }
  if (fallback) {
    const fallbackSerialized = JSON.stringify({
      id: requestId,
      done: true,
      success: false,
      ...fallback,
    }) + '\n';
    const fallbackOptions = {
      priority: 'control',
      durable: true,
      ...(onWritten && !result.callbackCalled ? { onWritten } : {}),
    };
    try {
      result = await outputWriter.writeSerializedWhenReady(fallbackSerialized, fallbackOptions);
    } catch (error) {
      result = { accepted: false, reason: 'stream_error', error: error?.message || String(error) };
    }
    if (!result.accepted && result.reason === 'terminal_capacity') {
      handleFatalOutputError(new Error('Daemon terminal delivery capacity exhausted'));
    }
  }
  if (!result.accepted && onWritten && !result.callbackCalled) {
    try {
      onWritten(new Error(result.error || result.reason || 'Daemon output was rejected'));
    } catch {
      // Best effort when output is already failing.
    }
  }
  return result;
}

function finishRequest(key, fields = {}, options = {}) {
  const requestId = key.id ?? '0';
  let payload = { ...fields };
  try {
    const hardFailure = takeRequestOutputFailure(key);
    const snapshotRejections = takeRejectedSnapshots(key);
    deliveredAuthoritativeSnapshots.delete(key);
    const failure = hardFailure ?? (snapshotRejections?.size ? snapshotFailure(snapshotRejections) : null);
    if (failure) {
      payload = {
        ...payload,
        success: false,
        code: failure.code,
        error: failure.error,
      };
      delete payload.aborted;
    }
  } catch {
    payload = { success: false };
    requestOutputFailures.delete(key);
    rejectedCodexSnapshots.delete(key);
    deliveredAuthoritativeSnapshots.delete(key);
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
  return deliverFinalRecord(requestId, serialized, {
    ...(typeof options.onWritten === 'function' ? { onWritten: options.onWritten } : {}),
  });
}

/**
 * Write a raw NDJSON line without request-ID wrapping.
 * Control and read-only receipts use the same bounded writer as serial commands.
 */
function writeRawLine(obj, options = {}) {
  if (obj && typeof obj === 'object' && obj.done === true) {
    const { id, done: _done, ...fields } = obj;
    return finishRequest({ id }, fields, options);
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

function writeRequestLine(owner, line, callback) {
  const { id } = owner;
  const snapshot = codexSnapshotIdentity(line);
  if (snapshot && !snapshot.authoritative && hasDeliveredAuthoritative(owner, snapshot)) {
    if (typeof callback === 'function') callback();
    return { accepted: true, queued: false, suppressed: true, bytes: 0 };
  }
  const result = outputWriter.writeObject({ id, line }, {
    id,
    priority: isControlRequestLine(line) ? 'control' : 'normal',
    ...(typeof callback === 'function' ? { onWritten: callback } : {}),
  });
  if (!result.accepted) {
    if (snapshot) rememberRejectedSnapshot(owner, snapshot, result);
    else markRequestOutputFailure(owner, result);
  } else if (snapshot) {
    if (snapshot.authoritative) {
      rememberDeliveredAuthoritative(owner, snapshot);
      clearRejectedSnapshots(owner, snapshot, { includeAuthoritative: true });
    } else {
      clearRejectedSnapshots(owner, snapshot);
    }
  }
  return result;
}

// A detached SDK continuation can outlive its command, even when a later
// command reuses its wire ID. Unscoped IPC callbacks retain legacy routing.
function retiredCommand() {
  const owner = commandScope.getStore();
  return owner !== undefined && owner !== activeRequest;
}

/**
 * Override process.stdout.write to tag output with request ID.
 */
process.stdout.write = function (chunk, encoding, callback) {
  const normalized = normalizeStdoutWriteArgs(chunk, encoding, callback);
  if (retiredCommand()) {
    if (typeof normalized.callback === 'function') normalized.callback();
    return true;
  }
  const text = normalized.text;
  const writeCallback = normalized.callback;

  if (activeRequest) {
    // Tag output with request ID for demuxing on Java side.
    const lines = text.split('\n').filter(line => line.length > 0);
    if (lines.length === 0) {
      if (typeof writeCallback === 'function') writeCallback();
      return true;
    }
    let buffered = false;
    for (let index = 0; index < lines.length; index += 1) {
      const isLast = index === lines.length - 1;
      const result = writeRequestLine(activeRequest, lines[index], isLast ? writeCallback : null);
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
// process-level NDJSON that must NOT be wrapped with activeRequest.
// The per-runtime perpetual reader (runtime-lifecycle.js) uses this to emit
// inter-turn 'session_updated' events; without it those events would be
// misrouted to whatever request happens to be active. See startPerpetualReader().
process.stdout._originalStdoutWrite = _originalStdoutWrite;
process.stdout._safeWriteLine = writeRawLine;
setFatalProcessEventHandler(handleFatalOutputError);
// Expose the pre-interception stderr writer so out-of-band code (notably the
// queue-bypassing setPermissionMode path, which runs while another turn's
// processRequest is active) can log without being tagged with that turn's
// activeRequest and corrupting its stdout stream.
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
  if (retiredCommand()) return;
  const text = args
    .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ');
  if (activeRequest) {
    writeRawLine({ id: activeRequest.id, stderr: text });
  } else {
    _originalStderrWrite(text + '\n', 'utf8');
  }
};

// =============================================================================
// Prevent process.exit() from killing the daemon
// =============================================================================

function finishCommand(owner, outcome) {
  // An intercepted exit may have settled this operation already. Compare
  // identities even if a later request has reused the same wire ID.
  if (!owner || owner !== activeRequest) return;
  activeRequest = null;
  return finishRequest(owner, outcome);
}

const _originalExit = process.exit;
process.exit = function (code) {
  if (!isDaemonMode) return _originalExit(code);

  // Only the command that called exit may complete. Background callbacks
  // and out-of-band controls can run while another provider owns stdout.
  finishCommand(commandScope.getStore(), code === 0
    ? { success: true }
    : { success: false, error: `process.exit(${code}) intercepted by daemon` });
  throw new Error(`[daemon] process.exit(${code}) intercepted`);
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

function runtimeSnapshots() {
  return {
    claude: getClaudeRuntimeSnapshot(),
    grok: getGrokRuntimeSnapshot(),
    zcode: getZcodeRuntimeSnapshot(),
    codex: getCodexRuntimeSnapshot(),
  };
}

// Heartbeats and status do not own activeRequest. Keep the async boundary
// for probe failures while responding synchronously on the input line.
async function respondToProbe({ id, method }) {
  // --- Heartbeat (no request ID needed) ---
  if (method === 'heartbeat') {
    writeRawLine({
      id: id || '0',
      type: 'heartbeat',
      ts: Date.now(),
      sdkPreloaded,
      memoryUsage: process.memoryUsage().heapUsed,
      runtimes: runtimeSnapshots(),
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
      runtimes: runtimeSnapshots(),
    });
  }
}

// Explicit shutdown runs in the same FIFO as provider sends.
async function shutdownRequested(id) {
  await shutdownPersistentRuntimes();
  await grokShutdownPersistentRuntimes().catch(() => {});
  await zcodeShutdownPersistentRuntimes().catch(() => {});
  await geminiShutdownPersistentRuntimes().catch(() => {});
  await codexShutdownPersistentRuntimes().catch(() => {});
  sendDaemonEvent('shutdown', { reason: 'requested' });
  await writeRawLine({ id: id || '0', done: true, success: true });
  isDaemonMode = false;
  await outputWriter.waitForIdle(1_000);
  _originalExit(0);
}

// Catalog and history queries bypass the long-operation FIFO. They may
// run while a turn waits for a user interaction and never change the
// active request identity.
const readOnlyMethods = new Map([
  ['codex.listThreads', codexListThreadsPersistent],
  ['codex.countThreadMessages', codexCountThreadMessagesPersistent],
  ['codex.readThread', codexReadThreadPersistent],
  ['codex.readHistoryPage', codexReadHistoryPagePersistent],
  ['codex.readSubagent', codexReadSubagentPersistent],
  ['codex.listModels', codexListModelsPersistent],
  ['codex.validateSupplier', codexValidateSupplierPersistent],
  ['codex.listSkills', codexListSkillsPersistent],
  ['codex.getMcpStatus', codexGetMcpStatusPersistent],
  ['codex.reloadMcp', codexReloadMcpPersistent],
  ['grok.getPlanUsage', grokGetPlanUsagePersistent],
]);

function dispatchReadOnly(request, writeReply) {
  const handler = readOnlyMethods.get(request.method);
  if (!handler) return false;
  const readId = request.id || '0';
  handler(request.params || {})
    .then((result) => writeReply({ id: readId, done: true, success: true, result }))
    .catch((error) => writeReply({
      id: readId,
      done: true,
      success: false,
      error: error?.message || String(error),
      code: error?.code,
    }));
  return true;
}

/**
 * Process a single queued provider command from stdin.
 */
async function processRequest(request, signal) {
  const { id, method, params = {} } = request;

  // --- Command execution ---
  if (!id) {
    _originalStderrWrite(
      `[daemon] Ignoring request without id: ${method}\n`,
      'utf8'
    );
    return;
  }

  const owner = { id };
  activeRequest = owner;

  // Save original env values for restoration after request completes
  const savedEnv = {};

  try {
    applyRequestEnvironment(params, savedEnv);

    const { provider, operation, returnsResult } = commandScope.run(
      owner, startSerialCommand, method, params, signal, sendDaemonEvent
    );
    const result = await operation;
    const providerResult = returnsResult ? result : undefined;
    const success = !providerResult?.outcome || providerResult.outcome === 'completed';
    const aborted = ['cancelled', 'interrupted'].includes(providerResult?.outcome);
    const terminal = { success };
    if (providerResult) terminal.result = providerResult;
    if (aborted) {
      terminal.aborted = true;
    } else if (!success) {
      terminal.error = providerResult.error || `${provider} operation ${providerResult.outcome}`;
    }
    return finishCommand(owner, terminal);
  } catch (error) {
    return finishCommand(owner, {
      success: false,
      error: error?.message || String(error),
      code: error?.code,
    });
  } finally {
    activeRequest = null;
    restoreRequestEnvironment(savedEnv);
  }
}

// =============================================================================
// Main Entry Point
// =============================================================================

async function runDaemonMain() {
  // A process-level error has no reliable request owner. The awaited
  // operation still determines the result, even if a background task fails.
  process.on('uncaughtException', (error) => {
    _originalStderrWrite(
      `[daemon] Uncaught exception: ${error?.message || String(error)}\n${error?.stack || ''}\n`,
      'utf8'
    );
  });

  process.on('unhandledRejection', (reason) => {
    _originalStderrWrite(`[daemon] Unhandled rejection: ${String(reason)}\n`, 'utf8');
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

  // Command requests must be serialized because they share `activeRequest`
  // for stdout interception. Heartbeats/status are safe to run concurrently.
  let commandQueue = Promise.resolve();
  let shutdownQueued = false;
  const queuedClaudeSends = new Set();
  const geminiSends = new Map();
  const sharedControls = {
    writeRawLine,
    writeError: _originalStderrWrite,
    queuedClaudeSends,
    codexCommands: new Set(),
    sideQuestions: new Map(),
    geminiSends,
  };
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
    if (idleShutdownInFlight || activeRequest || pendingCommandCount > 0) return;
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

  const enqueueCommand = (request) => {
    // Command requests are serialized to prevent activeRequest conflicts
    const queuedClaudeSend = ['claude.send', 'claude.sendWithAttachments'].includes(request.method)
      ? { request, cancelled: false } : null;
    if (queuedClaudeSend) queuedClaudeSends.add(queuedClaudeSend);
    const codexCommand = trackCodexCommand(request, sharedControls);
    const geminiTurnId = request.method === 'gemini.send' ? request.params?.turnId || request.id : null;
    const geminiAbortController = geminiTurnId ? new AbortController() : null;
    if (geminiAbortController) {
      geminiSends.set(geminiTurnId, geminiAbortController);
    }
    if (request.method === 'shutdown') {
      shutdownQueued = true;
      cancelGeminiSends();
      cancelQueuedCodexCommands(sharedControls);
      cancelPendingCodexControls();
    }
    pendingCommandCount++;
    commandQueue = commandQueue
      .then(() => {
        if (queuedClaudeSend) {
          queuedClaudeSends.delete(queuedClaudeSend);
          if (queuedClaudeSend.cancelled) return;
        }
        if (codexCommand) {
          if (!sharedControls.codexCommands.has(codexCommand)) return;
          codexCommand.started = true;
        }
        if (request.method === 'shutdown') return shutdownRequested(request.id);
        return processRequest(request, geminiAbortController?.signal);
      })
      .finally(() => {
        if (codexCommand) sharedControls.codexCommands.delete(codexCommand);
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

    // Heartbeats and status queries don't use activeRequest — safe to run immediately
    if (request.method === 'heartbeat' || request.method === 'status') {
      respondToProbe(request);
      return;
    }

    // One gate per dispatch. A Claude abort may also settle distinct queued sends.
    const replyId = request.id || '0';
    let completed = false;
    const controls = {
      ...sharedControls,
      writeRawLine(record) {
        if (record.done === true && record.id === replyId) {
          if (completed) return;
          completed = true;
        }
        return writeRawLine(record);
      },
    };
    if (dispatchRuntimeControl(request, controls, activeRequest?.id)) return;
    if (dispatchClaudeControl(request, controls)) return;
    if (dispatchCodexControl(request, controls)) return;
    // An active turn can still receive Stop and approval replies while
    // shutdown waits in the FIFO, but no new Codex work may start after it.
    if (shutdownQueued && request.method?.startsWith('codex.')) {
      writeRawLine({ id: request.id || '0', done: true, success: false, error: 'daemon_shutting_down' });
      return;
    }
    if (dispatchReadOnly(request, controls.writeRawLine)) return;
    enqueueCommand(request);
  };
  rl.on('line', handleInputLine);

  rl.on('close', async () => {
    // Idle reaper already performed graceful provider shutdown and scheduled
    // process exit; do not run the stdin-disconnect cleanup a second time.
    if (!isDaemonMode) {
      return;
    }
    cancelGeminiSends();
    cancelQueuedCodexCommands(sharedControls);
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
