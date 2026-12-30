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
import { dispatchPiControl } from './daemon/pi-controls.js';
import { getRuntimeSnapshot as getPiRuntimeSnapshot, shutdownPersistentRuntimes as shutdownPi } from './services/pi/persistent-pi-service.js';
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

/**
 * Write a raw NDJSON line to stdout (bypasses interception).
 */
function writeRawLine(obj) {
  _originalStdoutWrite(JSON.stringify(obj) + '\n', 'utf8');
}

/**
 * Send a daemon lifecycle event.
 */
function sendDaemonEvent(event, data = {}) {
  writeRawLine({ type: 'daemon', event, ...data });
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
  if (typeof encoding === 'function') {
    callback = encoding;
    encoding = undefined;
  }
  if (retiredCommand()) {
    if (typeof callback === 'function') callback();
    return true;
  }
  // Convert Buffer to string if needed
  const text = typeof chunk === 'string' ? chunk : chunk.toString(encoding || 'utf8');

  if (activeRequest) {
    // Tag output with request ID for demuxing on Java side
    const lines = text.split('\n');
    for (const line of lines) {
      if (line.length > 0) {
        writeRawLine({ id: activeRequest.id, line });
      }
    }
    if (typeof callback === 'function') callback();
    return true;
  }

  // No active request — check if this is already JSON (daemon event).
  // SAFETY: writeRawLine() always produces lines starting with '{' (JSON.stringify
  // of an object), so they pass through to _originalStdoutWrite without recursion.
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    return _originalStdoutWrite(chunk, encoding, callback);
  }

  // Non-JSON output without a request context (e.g., SDK debug logs during preload)
  // Wrap as a daemon log event so Java's NDJSON parser can handle it
  if (trimmed.length > 0) {
    const lines = text.split('\n');
    for (const line of lines) {
      if (line.trim().length > 0) {
        writeRawLine({ type: 'daemon', event: 'log', message: line });
      }
    }
  }
  if (typeof callback === 'function') callback();
  return true;
};

// Expose the pre-interception writer so out-of-band emitters can write
// process-level NDJSON that must NOT be wrapped with activeRequest.
// The per-runtime perpetual reader (runtime-lifecycle.js) uses this to emit
// inter-turn 'session_updated' events; without it those events would be
// misrouted to whatever request happens to be active. See startPerpetualReader().
process.stdout._originalStdoutWrite = _originalStdoutWrite;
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
  writeRawLine({ id: owner.id, done: true, ...outcome });
  activeRequest = null;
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
    pi: getPiRuntimeSnapshot(),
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
  await shutdownPi().catch(() => {});
  await geminiShutdownPersistentRuntimes().catch(() => {});
  await codexShutdownPersistentRuntimes().catch(() => {});
  sendDaemonEvent('shutdown', { reason: 'requested' });
  writeRawLine({ id: id || '0', done: true, success: true });
  isDaemonMode = false;
  // Allow a brief delay for the response to flush before exiting
  setTimeout(() => _originalExit(0), 100);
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

function dispatchReadOnly(request) {
  const handler = readOnlyMethods.get(request.method);
  if (!handler) return false;
  const readId = request.id || '0';
  handler(request.params || {})
    .then((result) => writeRawLine({ id: readId, done: true, success: true, result }))
    .catch((error) => writeRawLine({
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
    finishCommand(owner, terminal);
  } catch (error) {
    finishCommand(owner, {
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
  const controls = {
    writeRawLine,
    writeError: _originalStderrWrite,
    queuedClaudeSends,
    codexCommands: new Set(),
    sideQuestions: new Map(),
    geminiSends,
    queuedPiSends: new Set(),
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
      await shutdownPi().catch(() => {});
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
    if (request.method === 'pi.send') controls.queuedPiSends.add(request);
    const codexCommand = trackCodexCommand(request, controls);
    const geminiTurnId = request.method === 'gemini.send' ? request.params?.turnId || request.id : null;
    const geminiAbortController = geminiTurnId ? new AbortController() : null;
    if (geminiAbortController) {
      geminiSends.set(geminiTurnId, geminiAbortController);
    }
    if (request.method === 'shutdown') {
      shutdownQueued = true;
      cancelGeminiSends();
      cancelQueuedCodexCommands(controls);
      cancelPendingCodexControls();
    }
    pendingCommandCount++;
    commandQueue = commandQueue
      .then(() => {
        if (request.method === 'pi.send' && !controls.queuedPiSends.delete(request)) return;
        if (queuedClaudeSend) {
          queuedClaudeSends.delete(queuedClaudeSend);
          if (queuedClaudeSend.cancelled) return;
        }
        if (codexCommand) {
          if (!controls.codexCommands.has(codexCommand)) return;
          codexCommand.started = true;
        }
        if (request.method === 'shutdown') return shutdownRequested(request.id);
        return processRequest(request, geminiAbortController?.signal);
      })
      .finally(() => {
        if (codexCommand) controls.codexCommands.delete(codexCommand);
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
        setTimeout(() => _originalExit(0), 100).unref();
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
      if (!isDaemonMode || (shutdownQueued && (request.method === 'shutdown' || request.method?.startsWith('pi.')))) {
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
        } else {
          idleShutdownGeneration++;
          idleShutdownInFlight = false;
        }
      }

      if (request.method === 'shutdown') {
        shutdownQueued = true;
        // Deferred lines were already parsed before the idle handshake.
        for (const deferredLine of deferredIdleLines.splice(0)) {
          const deferred = JSON.parse(deferredLine);
          writeRawLine({ id: deferred.id || '0', done: true, success: false, error: 'daemon_shutting_down' });
        }
        for (const queued of controls.queuedPiSends) {
          controls.queuedPiSends.delete(queued);
          writeRawLine({
            id: queued.id || '0', done: true, success: false, aborted: true,
            result: { outcome: 'cancelled' },
          });
        }
        // Retire active PI work before shutdown reaches the serialized command queue.
        // isDaemonMode stays active until shutdownRequested runs so foreground
        // providers keep their process.exit protection while finishing.
        void shutdownPi().catch(() => {});
        enqueueCommand(request);
        return;
      }
    }

    // Heartbeats and status queries don't use activeRequest — safe to run immediately
    if (request.method === 'heartbeat' || request.method === 'status') {
      respondToProbe(request);
      return;
    }

    if (dispatchRuntimeControl(request, controls, activeRequest?.id)) return;
    if (dispatchClaudeControl(request, controls)) return;
    if (dispatchCodexControl(request, controls)) return;
    if (dispatchPiControl(request, controls)) return;
    // An active turn can still receive Stop and approval replies while
    // shutdown waits in the FIFO, but no new Codex work may start after it.
    if (shutdownQueued && request.method?.startsWith('codex.')) {
      writeRawLine({ id: request.id || '0', done: true, success: false, error: 'daemon_shutting_down' });
      return;
    }
    if (dispatchReadOnly(request)) return;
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
    cancelQueuedCodexCommands(controls);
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
      await shutdownPi().catch(() => {});
      await geminiShutdownPersistentRuntimes();
      await codexShutdownPersistentRuntimes();
    } catch (e) {
      _originalStderrWrite(`[daemon] Failed to shutdown persistent runtimes: ${e.message}\n`, 'utf8');
    }
    clearTimeout(forceExitTimer);
    sendDaemonEvent('shutdown', { reason: 'stdin_closed' });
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
  setTimeout(() => _originalExit(1), 150);
});
