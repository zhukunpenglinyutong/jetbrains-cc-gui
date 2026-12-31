/**
 * Persistent Codex app-server service (one instance per chat host).
 *
 * Owns the native runtime state machine, the root/parent/descendant thread
 * registry, operation dispatch phases, the session FIFO, and the settings
 * revision gate (design D1/D3/D4). The protocol transport is a
 * {@link CodexAppServerClient}; this layer never touches process streams.
 *
 * Runtime states (D3):
 *   STOPPED → STARTING → INITIALIZING → READY → DRAINING → STOPPED
 *   any active state → FAILED (protocol/process failure; next user op may restart)
 *
 * Thread states:
 *   UNLOADED → LOADING → IDLE; IDLE → STARTING → RUNNING/AWAITING_INTERACTION;
 *   LOADING/STARTING/RUNNING/AWAITING_INTERACTION/COMPACTING → INTERRUPTING →
 *   IDLE | FAILED; IDLE → STARTING → COMPACTING → IDLE.
 *
 * Operation dispatch phases (D3): notWritten → writtenUnconfirmed →
 * nativeTurnKnown → terminal. A terminal is finalized at most once; RPC acks,
 * local timeouts, single items, and retrying errors never end an operation.
 *
 * Stop semantics: notWritten + no uncertain bootstrap cancels locally with
 * zero RPC; writtenUnconfirmed keeps the cancel intent and interrupts the
 * moment the native turn id is known; the total confirmation budget is 10s
 * from cancelRequested — acks never reset it. When still unconfirmed the
 * child is closed, its exit awaited, and the operation finalized once (failed).
 *
 * Recovery never replays uncertain work: after a disconnect the thread is
 * resumed only — turn/start is never re-sent automatically.
 */

import { EventEmitter } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { dressContextForTurn } from './codex-ide-context.js';
import { codexUserClientId, isUserMessageItemType, projectCodexItemMessages } from './codex-item-projection.js';
import { recordCodexSteer } from './codex-steer-ledger.js';
import { ASYNC_QUESTION_METHOD, normalizeAsyncQuestions, asyncQuestionAnswer, asyncQuestionDismissal }
  from './codex-async-questions.js';
import { CodexAppServerClient, ClassifiedError } from './codex-appserver-client.js';
import { matchesEffectiveThreadSettings, nativeSandboxPolicy, toNativeThreadSettings } from './codex-thread-settings.js';
import { buildProjectDocFallbackConfig } from './codex-native-runtime-config.js';
import { CODEX_CLI_RECOMMENDED_MIN_VERSION, isCodexCliOutdated, parseCodexCliVersion } from './codex-utils.js';

// Only an explicit closing rejection proves that retrying resume replays no work.
const THREAD_RESUME_RETRY_DELAYS_MS = [250, 750];

// Codex refuses to redefine these ids (validate_reserved_model_provider_ids), so a
// replacement process aliasing a supplier onto them could never start.
const RESERVED_PROVIDER_IDS = new Set(['openai', 'ollama', 'lmstudio']);

const UNSUPPORTED_PROVIDER_SWITCH = 'This Codex CLI cannot switch the provider for this conversation. '
  + 'Keep its current supplier, or start a new conversation with the selected supplier.';

const PROVIDER_MISMATCH_MESSAGE = /Cannot change this thread's model provider from `([^`]+)` to `([^`]+)` on resume/;

// Process-local metadata for interaction events emitted to the daemon layer.
// A WeakMap keeps it off the NDJSON wire and off event snapshots.
const interactionEventMeta = new WeakMap();

/** Internal ownership metadata for an emitted interaction event. */
export function getCodexInteractionMeta(event) {
  return event && typeof event === 'object' ? interactionEventMeta.get(event) ?? null : null;
}

/**
 * Codex 0.166 attaches the resume provider mismatch as structured data. 0.169 moved the
 * check into config loading (app-server config_manager.rs) and reports it only as text.
 */
function resumeProviderMismatch(error) {
  if (error?.data?.type === 'modelProviderMismatch') return error.data;
  const match = PROVIDER_MISMATCH_MESSAGE.exec(error?.message ?? '');
  return match ? { type: 'modelProviderMismatch', modelProvider: match[1], currentModelProvider: match[2] } : null;
}

function isAgentMessageItemType(type) {
  return type === 'agentMessage' || type === 'agent_message';
}

function isEmptyAgentBodyPlaceholder(item) {
  if (!item || typeof item !== 'object') return false;
  const hasText = Object.hasOwn(item, 'text');
  const hasContent = Object.hasOwn(item, 'content');
  if (!hasText && !hasContent) return false;
  const emptyText = !hasText || item.text == null
    || (typeof item.text === 'string' && item.text.length === 0);
  const emptyContent = !hasContent || item.content == null
    || (Array.isArray(item.content) && item.content.length === 0)
    || (typeof item.content === 'string' && item.content.length === 0);
  return emptyText && emptyContent;
}

function withoutAgentBodyFields(item) {
  if (!item || typeof item !== 'object') return item;
  const copy = { ...item };
  delete copy.text;
  delete copy.content;
  return copy;
}

function assertProviderHeaders(providerId, requested, effective) {
  const selected = requested?.model_providers?.[providerId];
  const inherited = effective?.model_providers?.[providerId];
  const names = provider => Object.keys(provider ?? {}).map(name => name.toLowerCase());
  const allowed = new Set([...names(selected?.http_headers), ...names(selected?.env_http_headers)]);
  const inheritedNames = [...names(inherited?.http_headers), ...names(inherited?.env_http_headers)];
  if (inheritedNames.some(name => !allowed.has(name))) {
    throw new ClassifiedError('CODEX_PROVIDER_HEADERS_CONFLICT',
      'Codex would inherit headers from the previous provider. Keep the current supplier or start a new conversation.');
  }
}

export const SERVICE_STATES = Object.freeze([
  'stopped',
  'starting',
  'initializing',
  'ready',
  'draining',
  'failed',
]);

export const DISPATCH_PHASES = Object.freeze([
  'notWritten',
  'writtenUnconfirmed',
  'nativeTurnKnown',
  'terminal',
]);

export const OPERATION_KINDS = Object.freeze(['send', 'compact', 'review']);

/** Total stop confirmation budget from cancelRequested (D3). */
export const STOP_CONFIRMATION_BUDGET_MS = 10_000;

/**
 * Budget for an acked compaction to announce its native turn. Remote
 * compaction captures step context first, which can outlast the 10s stop
 * budget on large sessions, so a silent compaction only counts as wedged
 * after this longer window.
 */
export const COMPACT_ANNOUNCEMENT_BUDGET_MS = 60_000;

/** How long an async answer waits for Codex to accept it into the running turn. */
export const ASYNC_QUESTION_STEER_TIMEOUT_MS = 5_000;

const TERMINAL_TURN_STATUSES = new Set(['completed', 'failed', 'interrupted']);
// Coalesce full snapshots for high-frequency streaming deltas so long reasoning
// turns do not serialize an ever-growing message on every delta.
const STREAM_SNAPSHOT_INTERVAL_MS = 500;
const STREAM_TEXT_DELTA_METHODS = new Set([
  'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
]);

export class CodexAppServerService extends EventEmitter {
  /**
   * @param {object} opts
   * @param {() => (CodexAppServerClient|Promise<CodexAppServerClient>)} opts.clientFactory creates a fresh
   *        client per runtime generation (tests inject the stdio peer).
   * @param {string} [opts.sessionEpoch] channel/session epoch for event envelopes.
   * @param {string} [opts.channelId]
   * @param {object} [opts.launchOptions] fingerprint-relevant launch inputs
   *        ({authMode, apiKey, baseUrl, codexHome, ...}); see
   *        computeCodexRuntimeFingerprint.
   * @param {string} [opts.runtimeFingerprint] precomputed fingerprint.
   * @param {number} [opts.stopBudgetMs]
   * @param {number} [opts.asyncQuestionSteerTimeoutMs] wait for Codex to accept an async answer.
   * @param {number} [opts.startupAttempts] bounded runtime-start attempts; >1 lets
   *        the daemon fall back to the next resolved CLI when the chosen binary
   *        dies before READY (nothing was dispatched, so a retry replays nothing).
   * @param {(operation, event) => void} [opts.emitMarker] legacy marker emitter
   *        captured per operation (D4: background events must not impersonate
   *        the active request).
   */
  constructor({
    clientFactory,
    sessionEpoch = '1',
    channelId = 'codex',
    launchOptions = {},
    runtimeFingerprint = null,
    emitMarker = null,
    privacyIndex = null,
    stopBudgetMs = STOP_CONFIRMATION_BUDGET_MS,
    compactAnnouncementBudgetMs = COMPACT_ANNOUNCEMENT_BUDGET_MS,
    asyncQuestionSteerTimeoutMs = ASYNC_QUESTION_STEER_TIMEOUT_MS,
    startupAttempts = 1,
  } = {}) {
    super();
    // clientFactory may also be assigned right after construction (the daemon
    // layer resolves the CLI first); validated at ensureRuntime time.
    this.clientFactory = typeof clientFactory === 'function' ? clientFactory : null;
    this.sessionEpoch = String(sessionEpoch);
    this.channelId = channelId;
    this.launchOptions = launchOptions;
    this.runtimeFingerprint = runtimeFingerprint;
    this.emitMarker = emitMarker;
    this.privacyIndex = privacyIndex;
    // One attempt per resolved CLI candidate. Attempt 1 is the normal path;
    // extra attempts only exist when the daemon found alternatives.
    this.startupAttempts = Math.max(1, Math.trunc(Number(startupAttempts) || 1));
    // True while ensureRuntime owns the start; transport events are deferred to
    // the startup loop so a failed candidate can fall back instead of failing.
    this.startupInFlight = false;
    // Per-candidate startup failures of the current ensureRuntime() call, used
    // to explain which CLI was tried and why it refused to start.
    this.startupFailures = [];

    this.state = 'stopped';
    this.idleReleaseInProgress = false;
    this.retired = false;
    this.runtimeGeneration = 0;
    this.client = null;
    this.runtimeResetPromise = null;
    this.rootThreadId = null;
    this.desiredThreadId = null;

    // threadId → {threadId, parentThreadId, rootThreadId, state, relationVerified}
    this.threads = new Map();
    this.threadResumes = new Map();
    // Native plan items are independent from turn/plan/updated TODO snapshots.
    // Keeping the item identity here lets a later authoritative item replace a
    // streamed preview instead of appending a second plan card.
    this.planItems = new Map();
    // File-change approvals refer to an item id instead of carrying the patch
    // in the reverse request. Keep the latest native item so the UI can show
    // the exact proposed changes without reading the workspace itself.
    this.itemSnapshots = new Map();
    this.itemSnapshotOwners = new WeakMap();
    this.streamBuffers = new Map();
    // clientOperationId → operation
    this.operations = new Map();
    // Native reverse requests remain pending until a typed result is sent.
    // Keeping the method beside the opaque RPC id allows response validation
    // without trusting a browser supplied method name.
    this.pendingInteractions = new Map();
    this.interactionSequence = 0;
    this.seenAsyncQuestions = new Set();
    /** threadId:turnId → steers awaiting the native turn's terminal. */
    this.activeSteers = new Map();
    // Attempts whose turn ended before the turn/steer reply resolved; the
    // final receipt waits for the reply so a rejection cannot arrive after a
    // folded claim (reconcile by thread, turn and attempt).
    this.pendingSteerReceipts = new Map();
    // Session FIFO: at most one active send/compact/review operation.
    this.queue = [];
    this.activeOperationId = null;
    this.busy = false;

    // Settings revision gate (D8/D3): desired revision frozen per dispatch.
    this.settingsRevision = 0;
    this.desiredSettings = null;
    this.effectiveSettings = null;
    this.pendingSettingsApplication = null;

    // Launch-config rebuild (2.4/4.6): a fingerprint change rebuilds the child
    // at the next idle boundary, then cold-resumes the root thread.
    this.pendingRebuild = false;
    this.runtimeRestart = null;

    // Total stop/settings confirmation budget (D3). Production keeps the
    // 10s contract; tests may shorten it for deterministic coverage.
    this.stopBudgetMs = stopBudgetMs;
    this.compactAnnouncementBudgetMs = compactAnnouncementBudgetMs;
    this.asyncQuestionSteerTimeoutMs = asyncQuestionSteerTimeoutMs;

    // Bootstrap bookkeeping: resume/start in flight whose outcome is unknown.
    this.bootstrapInFlight = false;
    this.failureSettled = false;
    this.stopTimers = [];
    this.completedTurns = new Set();
    this.threadTokenTotals = new Map();
  }

  // ==========================================================================
  // Runtime lifecycle
  // ==========================================================================

  #setState(next) {
    if (this.state !== next) {
      this.state = next;
      this.emit('runtimeStateChanged', { state: next, runtimeGeneration: this.runtimeGeneration,
        runtimePid: this.client?.child?.pid > 0 ? this.client.child.pid : null });
    }
  }

  /** Lazily start the runtime and perform the handshake. Idempotent. */
  async ensureRuntime() {
    if (this.retired || this.idleReleaseInProgress) {
      throw new ClassifiedError('THREAD_RELEASING', 'Codex thread is being released for deletion');
    }
    if (this.state === 'ready' && this.client?.alive) {
      return;
    }
    if (this.state === 'starting' || this.state === 'initializing') {
      // Another caller is already bringing the runtime up; wait for READY.
      await this.#waitForState('ready');
      return;
    }
    if (this.state === 'draining') {
      await this.#waitForState('stopped');
      return this.ensureRuntime();
    }
    if ((this.client?.closeRequested || this.client?.processExited) && !this.client.exitSettled) {
      await this.client.waitForExit();
      // Read-only callers can share this wait. Re-enter the state gate so
      // exactly one of them owns the next initialize handshake.
      return this.ensureRuntime();
    }
    this.failureSettled = false;
    if (typeof this.clientFactory !== 'function') {
      throw new ClassifiedError('CONFIG', 'CodexAppServerService requires a clientFactory');
    }
    const attempts = Math.max(1, this.startupAttempts);
    this.startupFailures = [];
    // Transport events observed while this flag is set are owned by the loop
    // below, which either falls back to the next CLI or finalizes the failure.
    this.startupInFlight = true;
    try {
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        this.runtimeGeneration += 1;
        const generation = this.runtimeGeneration;
        this.#setState('starting');
        try {
          if (this.privacyIndex?.load) await this.privacyIndex.load();
          const candidate = await this.clientFactory({
            nativeConfig: this.launchOptions?.nativeConfig,
            modelProvider: this.launchOptions?.modelProvider,
          });
          if (this.runtimeGeneration !== generation || this.state !== 'starting') {
            candidate.close();
            throw new ClassifiedError('RUNTIME_RESET', 'Codex runtime was released during client preparation');
          }
          this.client = candidate;
          this.#attachClientHandlers(this.client);
          this.#setState('initializing');
          await this.client.ensureInitialized();
          const configuration = await this.client.request('config/read', {
            includeLayers: false, cwd: this.desiredSettings?.cwd ?? this.launchOptions?.cwd ?? undefined,
          });
          this.activeConfig = configuration?.config;
          const selectedProvider = this.launchOptions?.modelProvider;
          if (selectedProvider) {
            assertProviderHeaders(
              selectedProvider, this.launchOptions?.nativeConfig, this.activeConfig);
          }
          const fallbackNames = configuration?.config?.project_doc_fallback_filenames;
          this.launchOptions = { ...this.launchOptions, nativeConfig: buildProjectDocFallbackConfig({
            ...this.launchOptions?.nativeConfig,
            project_doc_fallback_filenames: Array.isArray(fallbackNames) ? fallbackNames : [],
          }, this.launchOptions?.nativeConfig?.project_doc_fallback_filenames) };
          this.#setState('ready');
          this.bootstrapInFlight = false;
          // Startup diagnostics belong to this attempt chain only: a later
          // mid-turn crash must not be explained by a CLI that already recovered.
          this.startupFailures = [];
          return;
        } catch (err) {
          if (this.runtimeGeneration !== generation || ['draining', 'stopped'].includes(this.state)) {
            // Superseded or released: never fail or retry a runtime this call
            // no longer owns.
            throw err;
          }
          this.startupFailures.push({
            label: (this.client?.command ?? []).join(' ') || 'codex',
            message: err?.message || String(err),
            stderr: err?.details?.stderr ?? null,
          });
          if (this.#advanceToFallbackCli(attempt, attempts, err)) {
            continue;
          }
          this.#failRuntime(err);
          throw err;
        }
      }
    } finally {
      this.startupInFlight = false;
    }
  }

  /**
   * An old CLI may still work for this conversation, so this informs instead of
   * blocking. It runs at dispatch because a catalog read can start the runtime
   * before the channel has a subscriber, and that event would never be delivered.
   */
  #noticeOutdatedCli() {
    if (this.outdatedCliNoticeGeneration === this.runtimeGeneration) return;
    this.outdatedCliNoticeGeneration = this.runtimeGeneration;
    const version = parseCodexCliVersion(this.client?.userAgent);
    if (!isCodexCliOutdated(version)) return;
    this.emit('codex_event', this.#envelope({
      kind: 'nativeWarning',
      payload: {
        method: 'cliVersionOutdated',
        version,
        minimumVersion: CODEX_CLI_RECOMMENDED_MIN_VERSION,
        message: `Codex CLI ${version} is outdated; some models and permission modes may not work.`
          + ` Update to ${CODEX_CLI_RECOMMENDED_MIN_VERSION} or newer.`,
      },
    }));
  }

  /**
   * Swaps in the next CLI candidate after a start that died before READY.
   * The dead generation is detached first so its exit/error handlers (which
   * guard on identity) cannot fail the runtime we are about to start.
   *
   * @returns {boolean} true when another candidate took over
   */
  #advanceToFallbackCli(attempt, attempts, err) {
    if (attempt >= attempts || typeof this.clientFactory?.advance !== 'function') {
      return false;
    }
    const from = (this.client?.command ?? []).join(' ') || 'codex';
    const failed = this.client;
    this.client = null;
    const next = this.clientFactory.advance();
    if (!next) {
      this.client = failed;
      return false;
    }
    try { failed?.close(); } catch { /* the candidate is already gone */ }
    this.emit('runtimeFallback', {
      attempt,
      from,
      to: next.label ?? (next.command ?? []).join(' ') ?? null,
      reason: err?.message || String(err),
    });
    return true;
  }

  #attachClientHandlers(client) {
    client.on('notification', ({ method, params }) => {
      if (this.client === client) this.#handleNotification(method, params);
    });
    client.on('exited', (err) => {
      if (this.client === client) this.#transportFailure(err);
    });
    client.on('processError', (err) => {
      if (this.client === client) this.#transportFailure(err);
    });
    client.on('stdinError', (err) => {
      if (this.client === client) this.#transportFailure(err);
    });
    client.on('stderrLine', (line) => this.emit('stderrLine', line));
    client.on('protocolError', (err) => this.emit('protocolError', err));
    client.on('lateResponse', (entry) => {
      if (this.client !== client) return;
      const operation = [...this.operations.values()].find((candidate) => !candidate.settled && candidate.rpcId === entry.id);
      if (operation) {
        if (entry.payload.error) {
          this.#onOperationRpcError(operation, new ClassifiedError('RPC_ERROR',
            client.sanitizeDiagnostic?.(entry.payload.error.message) ?? 'Native operation was rejected',
            { rpcCode: entry.payload.error.code }));
        } else {
          this.#onOperationAck(operation, entry.payload.result);
        }
      }
      this.emit('lateResponse', { id: entry.id, matchedOperation: operation?.clientOperationId ?? null });
    });
    client.onServerRequest = async (method, params, ctx) => {
      // Reverse requests are forwarded non-blocking; the service keeps its
      // own typed routing and never auto-accepts.
      return this.#handleServerRequest(method, params, { ...ctx, client });
    };
  }

  async #waitForState(target, timeoutMs = 30_000) {
    if (this.state === target) {
      return;
    }
    await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.removeListener('runtimeStateChanged', onChange);
        rejectPromise(new ClassifiedError('STATE_TIMEOUT', `runtime did not reach ${target}`));
      }, timeoutMs);
      const onChange = ({ state }) => {
        if (state === target) {
          clearTimeout(timer);
          this.removeListener('runtimeStateChanged', onChange);
          resolvePromise();
        } else if (state === 'failed') {
          clearTimeout(timer);
          this.removeListener('runtimeStateChanged', onChange);
          rejectPromise(new ClassifiedError('RUNTIME_FAILED', 'runtime failed before reaching ' + target));
        } else if (state === 'stopped' && target === 'ready') {
          clearTimeout(timer);
          this.removeListener('runtimeStateChanged', onChange);
          rejectPromise(new ClassifiedError('RUNTIME_RESET', 'runtime was released before reaching ready'));
        }
      };
      this.on('runtimeStateChanged', onChange);
    });
  }

  /**
   * Single runtime failure finalization: settle all operations once, mark
   * threads unloaded (ids preserved), and allow a restart on the next op.
   */
  #failRuntime(err) {
    if (this.failureSettled) {
      return;
    }
    this.failureSettled = true;
    this.#setState('failed');
    const message = this.#runtimeFailureMessage(err);
    for (const operation of this.operations.values()) {
      this.#settleOperation(operation, {
        outcome: 'failed',
        error: message,
      });
    }
    this.operations.clear();
    this.activeOperationId = null;
    this.busy = false;
    this.queue = [];
    this.bootstrapInFlight = false;
    this.pendingInteractions.clear();
    this.itemSnapshots.clear();
    this.#clearAllStreamBuffers();
    this.planItems.clear();
    // Thread ids survive; they are resumed after the next successful start.
    for (const thread of this.threads.values()) {
      thread.state = 'unloaded';
    }
    if (this.client) {
      try {
        this.client.close();
      } catch { /* already down */ }
    }
    this.emit('runtimeFailed', { message: err?.message || String(err) });
  }

  /**
   * Failure text shown in the chat error card. The client's canonical message
   * stays the prefix (history fallback and other consumers match on it); the
   * per-CLI diagnostics and an actionable hint are appended so a broken or
   * wrong CLI install is identifiable without reading idea.log.
   */
  #runtimeFailureMessage(err) {
    const base = `codex runtime failure: ${err?.message || err}`;
    const attempts = this.startupFailures ?? [];
    const details = attempts.map((attempt) => {
      const stderr = typeof attempt.stderr === 'string'
        ? attempt.stderr.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
      return `- ${attempt.label}: ${attempt.message}${stderr ? ` - ${stderr}` : ''}`;
    });
    if (details.length === 0 && Array.isArray(err?.details?.command)) {
      // The client attached its own launch facts (a start that died before the
      // handshake); report them even when no attempt bookkeeping was recorded.
      const stderr = typeof err.details.stderr === 'string'
        ? err.details.stderr.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
      details.push(`- ${err.details.command.join(' ')}: ${err?.message || err}${stderr ? ` - ${stderr}` : ''}`);
    }
    if (details.length === 0) {
      return base;
    }
    // Blank line + bullets so the markdown error card keeps the canonical exit
    // line as its own paragraph and lists which CLI failed and how.
    return [
      base,
      '',
      ...details,
      '- Codex CLI check: run "codex --version"; install or update the CLI using'
        + ' https://learn.chatgpt.com/docs/codex/cli#getting-started,'
        + ' or point CODEX_BIN at a working binary (Settings > Provider Management > CLI).',
    ].join('\n');
  }

  #handleClientExit(err) {
    if (this.state === 'draining' || this.state === 'stopped') {
      return;
    }
    this.#failRuntime(err || new Error('codex app-server exited'));
  }

  /**
   * Transport death reported by the client's own events.
   *
   * A start that died before READY is finalized by the startup loop, which may
   * still swap in another CLI candidate - the client's `exited`/`processError`
   * events fire synchronously, before the pending handshake promise rejects, so
   * failing here would pre-empt the fallback (and report a bare exit code).
   */
  #transportFailure(err) {
    if (this.startupInFlight) {
      return;
    }
    this.#handleClientExit(err);
  }

  // ==========================================================================
  // Thread registry
  // ==========================================================================

  #isThreadLoaded(threadId) {
    const thread = this.threads.get(threadId);
    return !!thread && thread.state !== 'unloaded' && thread.state !== 'loading';
  }

  #recordThreadRelation(threadId, parentThreadId = null) {
    if (!threadId) {
      return null;
    }
    let thread = this.threads.get(threadId);
    if (!thread) {
      thread = {
        threadId,
        parentThreadId: parentThreadId ?? null,
        rootThreadId: parentThreadId ? this.#rootOf(parentThreadId) : threadId,
        state: 'unloaded',
        relationVerified: false,
      };
      this.threads.set(threadId, thread);
    } else if (parentThreadId && !thread.parentThreadId) {
      thread.parentThreadId = parentThreadId;
      thread.rootThreadId = this.#rootOf(parentThreadId);
      thread.relationVerified = false;
    }
    return thread;
  }

  #rootOf(threadId) {
    const seen = new Set();
    let current = threadId;
    while (current) {
      if (seen.has(current) || seen.size >= 32) return null;
      seen.add(current);
      const parent = this.threads.get(current)?.parentThreadId;
      if (!parent) return current;
      current = parent;
    }
    return null;
  }

  /**
   * Start a new thread (single flight per registry entry). `params` carries
   * cwd/model/approval/sandbox/developerInstructions for the native request.
   */
  async #startThread(params) {
    const response = await this.client.request('thread/start', params);
    const threadId = response?.thread?.id;
    if (!threadId) {
      throw new ClassifiedError('PROTOCOL', 'thread/start response did not include a thread id');
    }
    this.#recordThreadRelation(threadId);
    const thread = this.threads.get(threadId);
    thread.state = 'idle';
    thread.relationVerified = true;
    if (!this.rootThreadId) {
      this.rootThreadId = threadId;
    }
    this.threadTokenTotals.set(threadId, { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 });
    this.emit('codex_event', this.#envelope({
      kind: 'threadStarted',
      threadId,
      payload: this.#redactNativeProjection({ thread: response.thread }, { threadId }),
    }));
    this.#rememberThreadSettings(threadId, response);
    return response;
  }

  /** Resume an existing thread, briefly waiting for an explicitly closing writer. */
  async #resumeThread(threadId, { bootstrap = false, operation = null } = {}) {
    if (this.#isThreadLoaded(threadId)) {
      return;
    }
    let client = this.client;
    const pending = this.threadResumes.get(threadId);
    if (pending?.client === client) {
      pending.consumers.add(operation);
      return await pending.promise;
    }
    const thread = this.#recordThreadRelation(threadId);
    thread.state = 'loading';
    if (bootstrap) {
      this.bootstrapInFlight = true;
    }
    // Preconnect and FIFO operations can arrive together while history loads.
    // Sharing the resume prevents two native requests from claiming one writer.
    const entry = { client, consumers: new Set([operation]), promise: null };
    const launchOptions = this.launchOptions;
    const clientFactory = this.clientFactory;
    // Launch changes belong to the idle rebuild, not to an in-flight recovery.
    const params = {
      threadId,
      excludeTurns: true,
      config: this.launchOptions?.nativeConfig ?? undefined,
      modelProvider: this.launchOptions?.modelProvider ?? undefined,
      developerInstructions: this.launchOptions?.developerInstructions ?? undefined,
    };
    const promise = (async () => {
      let response;
      let providerRecovered = false;
      let providerChecked = false;
      for (let attempt = 0; ; attempt += 1) {
        if (this.client !== client || !client.alive) {
          throw new ClassifiedError('RUNTIME_RESET', 'Codex runtime changed while resuming the thread');
        }
        // An independent preconnect can still need recovery after a joined send is cancelled.
        if (![...entry.consumers].some(consumer => !consumer || (!consumer.cancelRequested && !consumer.settled))) {
          throw new ClassifiedError('CANCELLED', 'cancelled while waiting to resume the thread');
        }
        if (!providerChecked) {
          providerChecked = true;
          // Start under the thread's recorded provider instead of waiting for the CLI to
          // reject the change; the wording and shape of that rejection vary by version.
          const recovered = await this.#aliasRecordedProvider(client, params, entry, launchOptions, clientFactory);
          if (recovered) {
            providerRecovered = true;
            bootstrap = true;
            client = recovered.client;
            params.modelProvider = recovered.modelProvider;
            params.config = recovered.nativeConfig;
            continue;
          }
        }
        try {
          response = await client.request('thread/resume', params);
          break;
        } catch (error) {
          // A native mismatch is a definitive rejection before any turn starts.
          // Retain the historical provider id while routing it through this
          // conversation's captured supplier, without rewriting its history.
          const recovered = !providerRecovered && await this.#recoverResumeProvider(
            error, client, params, entry, launchOptions, clientFactory);
          if (recovered) {
            providerRecovered = true;
            bootstrap = true;
            client = recovered.client;
            params.modelProvider = recovered.modelProvider;
            params.config = recovered.nativeConfig;
            continue;
          }
          const delay = THREAD_RESUME_RETRY_DELAYS_MS[attempt];
          if (delay === undefined || error?.code !== 'RPC_ERROR' || error?.rpcCode !== -32600
              || error?.method !== 'thread/resume'
              || !/\bis closing;\s*retry thread\/resume after the thread is closed\b/i.test(error.message)) {
            throw error;
          }
          await pause(delay);
        }
      }
      if (this.client !== client || !client.alive) {
        throw new ClassifiedError('RUNTIME_RESET', 'Codex runtime changed while resuming the thread');
      }
      thread.state = 'idle';
      thread.relationVerified = true;
      // A restored control can be the first write, without a preconnect binding the root.
      if (!this.rootThreadId) this.rootThreadId = threadId;
      if (!this.desiredThreadId) this.desiredThreadId = threadId;
      this.emit('codex_event', this.#envelope({
        kind: 'threadResumed',
        threadId,
        payload: this.#redactNativeProjection({ thread: response?.thread ?? null }, { threadId }),
      }));
      this.#rememberThreadSettings(threadId, response);
    })().catch(error => {
      // Shared callers must receive the RPC origin even when the native text omits it.
      throw new ClassifiedError(error?.code || 'THREAD_RESUME_FAILED', `thread/resume: ${error?.message || String(error)}`, {
        method: 'thread/resume', rpcCode: error?.rpcCode, phase: error?.phase, cause: error,
      });
    });
    entry.promise = promise;
    this.threadResumes.set(threadId, entry);
    try {
      await promise;
    } catch (error) {
      if (this.client === client) thread.state = 'unloaded';
      throw error;
    } finally {
      if (this.threadResumes.get(threadId) === entry) this.threadResumes.delete(threadId);
      if (bootstrap && this.client === client) {
        this.bootstrapInFlight = false;
      }
    }
  }

  /** Fallback when the recorded provider could not be read: parse the CLI's rejection instead. */
  async #recoverResumeProvider(error, client, params, entry, launchOptions, clientFactory) {
    const mismatch = resumeProviderMismatch(error);
    if (error?.code !== 'RPC_ERROR' || error?.rpcCode !== -32600 || error?.method !== 'thread/resume'
        || mismatch?.type !== 'modelProviderMismatch'
        || mismatch.currentModelProvider !== (params.modelProvider ?? this.activeConfig?.model_provider ?? 'openai')) {
      return null;
    }
    if (RESERVED_PROVIDER_IDS.has(mismatch.modelProvider)) {
      throw new ClassifiedError('CODEX_PROVIDER_SWITCH_UNSUPPORTED', UNSUPPORTED_PROVIDER_SWITCH);
    }
    return this.#replaceProviderRuntime(mismatch.modelProvider, client, params, entry, launchOptions, clientFactory);
  }

  /** Reads the provider id the thread was recorded with, without loading it. */
  async #aliasRecordedProvider(client, params, entry, launchOptions, clientFactory) {
    let recorded;
    try {
      const response = await client.request('thread/read',
        { threadId: params.threadId, includeTurns: false, excludeTurns: true });
      recorded = response?.thread?.modelProvider;
    } catch {
      return null; // The resume rejection path still recovers when this read is unavailable.
    }
    return this.#replaceProviderRuntime(recorded, client, params, entry, launchOptions, clientFactory);
  }

  /** Check the same provider mapping used by resume, without opening a second writer. */
  async checkResumeProvider(threadId) {
    await this.ensureRuntime();
    const { thread } = await this.client.request('thread/read',
      { threadId, includeTurns: false, excludeTurns: true }, { timeoutMs: 10_000 });
    const recorded = thread?.modelProvider;
    if (thread?.id !== threadId || typeof recorded !== 'string' || !recorded.trim()) {
      throw new ClassifiedError('CODEX_PROVIDER_CHECK_FAILED', 'Could not read the conversation provider.');
    }
    const { modelProvider, nativeConfig: config } = this.launchOptions;
    if (recorded === (modelProvider ?? this.activeConfig?.model_provider ?? 'openai')) return;
    if (this.#providerAlias(recorded, { modelProvider, config })) return;
    // Before 0.166 the native CLI accepted a direct provider change on resume.
    // Unknown builds must not confirm an unverified change to a reserved id.
    const version = parseCodexCliVersion(this.client.userAgent)?.split('.').map(Number);
    if (version?.[0] === 0 && version[1] < 166) return;
    throw new ClassifiedError('CODEX_PROVIDER_SWITCH_UNSUPPORTED', UNSUPPORTED_PROVIDER_SWITCH);
  }

  #providerAlias(modelProvider, params) {
    if (typeof modelProvider !== 'string' || !modelProvider.trim() || modelProvider === params.modelProvider
        || RESERVED_PROVIDER_IDS.has(modelProvider)) return null;
    let provider = params.config?.model_providers?.[params.modelProvider];
    if (!provider) {
      // Only restore plugin aliases from the current native profile. Never copy
      // the recorded provider's auth, or redefine a reserved built-in provider.
      if (modelProvider !== 'ccgui_session' && modelProvider !== 'codemoss_session') return null;
      const id = this.activeConfig?.model_provider ?? 'openai';
      const native = this.activeConfig?.model_providers?.[id] ?? (id === 'openai'
        ? { name: 'OpenAI', wire_api: 'responses', requires_openai_auth: true,
          base_url: this.activeConfig?.openai_base_url } : null);
      // A local native Responses server can run without an authentication key.
      if (!native || (!native.env_key && !native.requires_openai_auth && !native.base_url)) return null;
      provider = Object.fromEntries(Object.entries(native).filter(([, value]) => value != null));
    }
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return null;
    const nativeConfig = { ...params.config, model_provider: modelProvider,
      model_providers: { ...params.config?.model_providers, [modelProvider]: structuredClone(provider) } };
    // Codex merges provider tables with the user-config layer. Reject an alias
    // that would give the selected supplier another provider's headers.
    assertProviderHeaders(modelProvider, nativeConfig, this.activeConfig);
    return nativeConfig;
  }

  #canReplaceProvider(threadId) {
    return !this.#hasPendingInteraction()
      && ![...this.threadResumes.keys()].some(id => id !== threadId)
      && ![...this.operations.values()].some(op => !op.settled && op.dispatchPhase !== 'notWritten')
      && ![...this.threads.values()].some(thread => !['unloaded', 'loading'].includes(thread.state));
  }

  /** Start under the historical id without rewriting the thread or changing its selected supplier. */
  async #replaceProviderRuntime(modelProvider, client, params, entry, launchOptions, clientFactory) {
    if (!clientFactory || !this.#canReplaceProvider(params.threadId)) return null;
    const nativeConfig = this.#providerAlias(modelProvider, params);
    if (!nativeConfig) return null;
    const replacement = await clientFactory({ nativeConfig, modelProvider });
    if (this.client !== client || !client.alive || !this.#canReplaceProvider(params.threadId)
        || ![...entry.consumers].some(consumer => !consumer || (!consumer.cancelRequested && !consumer.settled))) {
      replacement.close();
      await replacement.waitForExit();
      throw new ClassifiedError('RUNTIME_RESET', 'Codex runtime changed during provider recovery');
    }
    // Detach the old generation before closing it; its exit must not settle the
    // pending send. The shared resume still owns the same native thread id.
    this.client = replacement;
    entry.client = replacement;
    this.runtimeGeneration += 1;
    this.bootstrapInFlight = true;
    this.#attachClientHandlers(replacement);
    if (this.launchOptions === launchOptions) {
      this.launchOptions = { ...launchOptions, nativeConfig, modelProvider };
    }
    this.#setState('initializing');
    try {
      client.close();
      await client.waitForExit();
      if (this.client !== replacement) throw new ClassifiedError('RUNTIME_RESET', 'Codex runtime changed during provider recovery');
      await replacement.ensureInitialized();
      const configuration = await replacement.request('config/read', {
        includeLayers: false, cwd: this.desiredSettings?.cwd ?? launchOptions?.cwd ?? undefined,
      });
      assertProviderHeaders(modelProvider, nativeConfig, configuration?.config);
      if (this.client !== replacement || !replacement.alive) {
        throw new ClassifiedError('RUNTIME_RESET', 'Codex runtime changed during provider recovery');
      }
      this.#setState('ready');
      return { client: replacement, nativeConfig, modelProvider };
    } catch (failure) {
      if (this.client === replacement) this.#failRuntime(failure);
      throw failure;
    }
  }

  /**
   * Bind a thread to the service root (used by preconnect with a saved id).
   */
  async bindThread(threadId) {
    this.desiredThreadId = threadId;
    this.#recordThreadRelation(threadId);
  }

  #rememberThreadSettings(threadId, response) {
    const thread = response?.thread ?? {};
    const settings = {
      model: response?.model ?? thread.model,
      modelProvider: response?.modelProvider ?? thread.modelProvider,
      cwd: response?.cwd ?? thread.cwd,
      effort: response?.reasoningEffort ?? thread.reasoningEffort,
      approvalPolicy: response?.approvalPolicy ?? thread.approvalPolicy,
      approvalsReviewer: response?.approvalsReviewer ?? thread.approvalsReviewer,
      sandboxPolicy: response?.sandbox ?? thread.sandbox,
      collaborationMode: response?.collaborationMode ?? thread.collaborationMode,
      serviceTier: response?.serviceTier !== undefined ? response.serviceTier : thread.serviceTier,
    };
    this.#handleEffectiveSettings({ threadId, threadSettings: Object.fromEntries(
      Object.entries(settings).filter(([, value]) => value !== undefined)),
    });
  }

  // ==========================================================================
  // Operations: registration, FIFO, phases
  // ==========================================================================

  #createOperation({ kind, threadId, clientMessageId = null, markerPayload = null }) {
    const clientOperationId = `op-${this.runtimeGeneration}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const operation = {
      clientOperationId,
      kind,
      threadId: threadId ?? null,
      rootThreadId: threadId ? this.#rootOf(threadId) : (this.rootThreadId ?? null),
      clientMessageId,
      dispatchPhase: 'notWritten',
      cancelRequested: false,
      nativeTurnId: null,
      settled: false,
      outcome: null,
      markerPayload,
      frozenSettings: null,
      cancelTimer: null,
      emitter: null,
      completedItems: new Set(),
    };
    this.operations.set(clientOperationId, operation);
    return operation;
  }

  /** Emit the legacy marker through the operation-captured emitter (D4). */
  #emitOperationMarker(operation, event) {
    if (operation.emitter && typeof operation.emitter === 'function') {
      operation.emitter(event);
    } else if (this.emitMarker) {
      this.emitMarker(operation, event);
    }
  }

  #envelope({ kind, threadId = null, turnId = null, itemId = null, clientOperationId = null, sessionId = null, payload = {} }) {
    const thread = threadId ? this.threads.get(threadId) : null;
    return {
      type: 'daemon',
      event: 'codex_event',
      provider: 'codex',
      runtimeGeneration: this.runtimeGeneration,
      channelId: this.channelId,
      sessionEpoch: this.sessionEpoch,
      clientOperationId: clientOperationId ?? null,
      rootThreadId: thread?.rootThreadId ?? this.rootThreadId,
      threadId: threadId ?? null,
      turnId: turnId ?? null,
      itemId: itemId ?? null,
      kind,
      ...(sessionId ? { sessionId } : {}),
      payload,
    };
  }

  /**
   * Queue a send/compact/review operation. Returns the operation id; the
   * promise (optionally awaited by the daemon) settles with the operation
   * outcome exactly once at the native terminal.
   */
  enqueueOperation({ kind, threadId, clientMessageId = null, settings = undefined, markerPayload = null, confirmOnResume = false }) {
    if (this.retired || this.idleReleaseInProgress) {
      throw new ClassifiedError('THREAD_RELEASING', 'Codex thread is being released for deletion');
    }
    if (!OPERATION_KINDS.includes(kind)) {
      throw new Error(`unknown operation kind: ${kind}`);
    }
    // Repeated manual controls must share one native operation instead of
    // queueing duplicate compaction/review requests for the same thread.
    if (kind === 'compact' || kind === 'review') {
      const existing = [...this.operations.values(), ...this.queue].find((candidate) =>
        !candidate.settled
        && candidate.kind === kind
        && (candidate.threadId ?? this.rootThreadId) === (threadId ?? this.rootThreadId));
      if (existing) {
        return existing;
      }
    }
    // Snapshot the payload at enqueue time so later caller mutations cannot
    // leak into a queued turn (additionalContext holds changing editor state).
    const operation = this.#createOperation({ kind, threadId, clientMessageId, markerPayload: structuredClone(markerPayload) });
    // A queued send owns its desired settings immediately. An older compact
    // may still be running, but must not replace that newer selection.
    if (settings !== undefined && kind === 'send') this.settingsRevision += 1;
    operation.settingsRevision = this.settingsRevision;
    operation.confirmOnResume = confirmOnResume;
    operation.frozenSettings = settings !== undefined
      ? structuredClone({ ...(this.desiredSettings || {}), ...settings })
      : this.#freezeDesiredSettings();
    const modeSettings = operation.frozenSettings?.collaborationMode?.settings;
    if (modeSettings) {
      if (!operation.frozenSettings.model && modeSettings.model) {
        operation.frozenSettings.model = modeSettings.model;
      }
      if (operation.frozenSettings.model) modeSettings.model = operation.frozenSettings.model;
      if (operation.frozenSettings.effort === undefined && modeSettings.reasoning_effort != null) {
        operation.frozenSettings.effort = modeSettings.reasoning_effort;
      }
      if (operation.frozenSettings.effort !== undefined) {
        modeSettings.reasoning_effort = operation.frozenSettings.effort;
      }
    }
    if (settings !== undefined && kind === 'send') {
      this.desiredSettings = { ...structuredClone(operation.frozenSettings), revision: this.settingsRevision };
    }
    const promise = new Promise((resolvePromise) => {
      operation.settlePromise = resolvePromise;
    });
    operation.promise = promise;
    this.queue.push(operation);
    this.emit('codex_event', this.#envelope({
      kind: 'operationQueued',
      clientOperationId: operation.clientOperationId,
      payload: { kind, queueLength: this.queue.length },
    }));
    this.#drainQueue();
    return operation;
  }

  /** Session FIFO: one active operation; messages sent during a turn queue. */
  #drainQueue() {
    if (this.retired || this.busy || this.queue.length === 0 || this.state === 'draining') {
      // A launch-config change recorded while draining is applied when the
      // settled operation's idle boundary runs #maybeRebuildAtIdleBoundary().
      return;
    }
    if (this.state !== 'ready') {
      // Bring the runtime up first (first send or recovery); draining
      // continues once READY. A failed start fails the queued set once.
      this.ensureRuntime()
        .then(() => this.#drainQueue())
        .catch((err) => {
          for (const operation of this.queue.splice(0)) {
            this.#settleOperation(operation, {
              outcome: 'failed',
              error: `runtime unavailable: ${err?.message || err}`,
            });
          }
        });
      return;
    }
    const operation = this.queue.shift();
    this.activeOperationId = operation.clientOperationId;
    this.busy = true;
    this.#dispatchOperation(operation).catch((err) => {
      this.#settleOperation(operation, { outcome: 'failed', error: err?.message || String(err) });
    });
  }

  async #dispatchOperation(operation) {
    try {
      await this.ensureRuntime();
      if (operation.settled) return;
      this.#noticeOutdatedCli();
      // Stop may have requested cancellation while the runtime was starting.
      if (operation.cancelRequested && operation.dispatchPhase === 'notWritten') {
        this.#settleOperation(operation, { outcome: 'cancelled', error: 'cancelled before dispatch' });
        return;
      }
      if (operation.kind === 'send' && Object.keys(operation.markerPayload?.additionalContext ?? {}).length > 0) {
        const client = this.client;
        const supported = await client.supportsAdditionalContext();
        if (operation.settled) return;
        if (this.client !== client || !client.alive) throw new ClassifiedError('RUNTIME_RESET', 'Codex runtime changed during context discovery');
        operation.turnInput = dressContextForTurn(operation.markerPayload.input ?? [], operation.markerPayload.additionalContext, supported);
      }
      // Thread bootstrap: start or resume BEFORE the operation RPC.
      const bootstrapClient = this.client;
      this.bootstrapInFlight = true;
      let threadId = operation.threadId || this.rootThreadId || this.desiredThreadId;
      operation.threadId = threadId;
      try {
        if (!threadId || !this.#isThreadLoaded(threadId)) {
          if (threadId) {
            await this.#resumeThread(threadId, { operation });
            if (operation.frozenSettings && !operation.frozenSettings.cwdExplicit && this.effectiveSettings?.cwd) {
              operation.frozenSettings.cwd = this.effectiveSettings.cwd;
            }
          } else {
            const response = await this.#startThread(this.#threadStartParams(operation));
            threadId = response.thread.id;
            operation.threadId = threadId;
            operation.rootThreadId = threadId;
          }
        }
      } finally {
        // A retired retry can finish after the replacement has begun its own bootstrap.
        if (this.client === bootstrapClient) this.bootstrapInFlight = false;
      }

      if (operation.settled || operation.cancelRequested) {
        // Cancelled during bootstrap: no operation RPC was written.
        this.#settleOperation(operation, { outcome: 'cancelled', error: 'cancelled during bootstrap' });
        return;
      }

      if (operation.confirmOnResume) {
        const model = this.effectiveSettings?.model;
        if (threadId !== this.rootThreadId || typeof model !== 'string' || !model.trim()) {
          throw new ClassifiedError('CODEX_COMPACT_MODEL_REQUIRED', 'Select a model before compacting this conversation.');
        }
      }
      const mode = operation.frozenSettings?.collaborationMode;
      if (operation.frozenSettings && !operation.frozenSettings.cwdExplicit && this.effectiveSettings?.cwd) {
        operation.frozenSettings.cwd = this.effectiveSettings.cwd;
        if (this.desiredSettings && !this.desiredSettings.cwdExplicit) this.desiredSettings.cwd = this.effectiveSettings.cwd;
      }
      if (mode?.settings) {
        // A cold, mode-only selection can learn the active settings on resume.
        if (!mode.settings.model && this.effectiveSettings?.model) {
          mode.settings.model = this.effectiveSettings.model;
        }
        if (operation.frozenSettings.effort === undefined && mode.settings.reasoning_effort == null) {
          mode.settings.reasoning_effort = this.effectiveSettings?.effort ?? null;
          if (mode.settings.reasoning_effort != null) {
            operation.frozenSettings.effort = mode.settings.reasoning_effort;
          }
        }
      }

      // Settings revision gate (D8): compact/review carry no settings param;
      // wait until the effective settings match the frozen revision.
      if (operation.kind !== 'send' && operation.frozenSettings) {
        const applied = await this.#applyDesiredSettings(operation.frozenSettings, operation.threadId);
        // Stop can release this control while its settings RPC is still pending.
        if (operation.settled) return;
        if (!applied) {
          await this.resetRuntime({ reason: 'unconfirmed-settings',
            failure: 'settings did not take effect before dispatch' });
          return;
        }
      }
      if (operation.settled || operation.cancelRequested) {
        this.#settleOperation(operation, { outcome: 'cancelled', error: 'cancelled before dispatch' });
        return;
      }
      this.#writeOperationRpc(operation);
    } catch (err) {
      if (operation.settled) return;
      // Native explicit rejections fail the operation directly; uncertainty
      // (written-but-unconfirmed) never lands here because request() threw
      // only after the write was refused.
      const phase = operation.dispatchPhase;
      if (phase === 'notWritten' && err?.code === 'CANCELLED' && operation.cancelRequested) {
        this.#settleOperation(operation, { outcome: 'cancelled', error: err.message });
        return;
      }
      if (phase === 'notWritten' && err?.phase === 'writtenUnconfirmed') {
        // The child state is unconfirmed, so no queued operation may write
        // before the reset: block settle's queue dispatch via the draining
        // gate, then settle "failed" — resetRuntime would mark it cancelled.
        this.#setState('draining');
        this.#settleOperation(operation, { outcome: 'failed', error: err.message });
        await this.resetRuntime({ reason: 'uncertain-bootstrap' });
        return;
      }
      if (phase === 'notWritten') {
        this.#settleOperation(operation, { outcome: 'failed', error: err?.message || String(err) });
      } else {
        // Written: treat as uncertain — the cancel/confirm budget handles it.
        operation.dispatchPhase = 'writtenUnconfirmed';
        this.#armUncertaintyWatch(operation);
      }
    }
  }

  #threadStartParams(operation) {
    const settings = operation.frozenSettings || {};
    return {
      cwd: settings.cwd ?? undefined,
      model: settings.model ?? undefined,
      modelProvider: settings.modelProvider ?? this.launchOptions?.modelProvider ?? undefined,
      approvalPolicy: settings.approvalPolicy ?? undefined,
      approvalsReviewer: settings.approvalsReviewer ?? undefined,
      sandbox: settings.sandbox ?? undefined,
      ephemeral: settings.ephemeral ?? undefined,
      developerInstructions: settings.developerInstructions ?? undefined,
      baseInstructions: undefined, // never override the model's base instructions (D6)
      config: settings.config ?? this.launchOptions?.nativeConfig ?? undefined,
    };
  }

  #writeOperationRpc(operation) {
    const threadId = operation.threadId;
    operation.serviceTier = usageTier(operation.frozenSettings,
      threadId === this.rootThreadId ? this.effectiveSettings : null);
    if (operation.kind === 'send') {
      const params = {
        threadId,
        ...(operation.turnInput ?? { input: operation.markerPayload?.input ?? [] }),
        ...(operation.clientMessageId ? { clientUserMessageId: operation.clientMessageId } : {}),
        ...this.#turnSettingsParams(operation.frozenSettings),
      };
      operation.dispatchPhase = 'writtenUnconfirmed';
      this.client.request('turn/start', params, { timeoutMs: 30_000, onDispatch: (id) => { operation.rpcId = id; } })
        .then((result) => this.#onOperationAck(operation, result))
        .catch((err) => this.#onOperationRpcError(operation, err));
      return;
    }
    if (operation.kind === 'compact') {
      operation.dispatchPhase = 'writtenUnconfirmed';
      this.client.request('thread/compact/start', { threadId }, { timeoutMs: 30_000, onDispatch: (id) => { operation.rpcId = id; } })
        .then(() => this.#onOperationAck(operation))
        .catch((err) => this.#onOperationRpcError(operation, err));
      return;
    }
    // review
    operation.dispatchPhase = 'writtenUnconfirmed';
    this.client.request('review/start', { threadId, target: { type: 'uncommittedChanges' } },
      { timeoutMs: 30_000, onDispatch: (id) => { operation.rpcId = id; } })
      .then((result) => this.#onOperationAck(operation, result))
      .catch((err) => this.#onOperationRpcError(operation, err));
  }

  #turnSettingsParams(settings) {
    if (!settings) {
      return {};
    }
    const params = {};
    if (settings.model) {
      params.model = settings.model;
    }
    if (settings.effort) {
      params.effort = settings.effort;
    }
    if (settings.collaborationMode) {
      params.collaborationMode = settings.collaborationMode;
    }
    if (settings.approvalPolicy) {
      params.approvalPolicy = settings.approvalPolicy;
    }
    if (settings.approvalsReviewer) {
      params.approvalsReviewer = settings.approvalsReviewer;
    }
    if (settings.sandbox) {
      params.sandboxPolicy = nativeSandboxPolicy(settings.sandbox);
    }
    if (settings.serviceTier !== undefined) {
      params.serviceTier = settings.serviceTier;
    }
    if (settings.cwd) {
      params.cwd = settings.cwd;
    }
    return params;
  }

  /**
   * RPC ack: acceptance only. The operation still waits for the native turn
   * identity or terminal — an ack never ends a turn (D3).
   */
  #onOperationAck(operation, result = {}) {
    if (operation.settled) {
      return;
    }
    if (result?.turn?.id && this.#bindOperationByTurn(operation.threadId, result.turn.id) === operation) {
      operation.serviceTier = usageTier(result.turn, result, operation);
    }
    this.emit('codex_event', this.#envelope({
      kind: 'operationAcked',
      clientOperationId: operation.clientOperationId,
      threadId: operation.threadId,
      payload: { kind: operation.kind },
    }));
    // Compact acknowledges submission before capture_step_context announces its
    // turn; that announcement gets its own longer budget instead of none at all.
    if (operation.kind === 'compact' && !operation.cancelRequested) {
      if (operation.cancelTimer) clearTimeout(operation.cancelTimer);
      operation.cancelTimer = null;
      this.#armUncertaintyWatch(operation, this.compactAnnouncementBudgetMs);
      return;
    }
    this.#armUncertaintyWatch(operation);
  }

  /** RPC error: only a definitive native rejection may fail the operation. */
  #onOperationRpcError(operation, err) {
    if (operation.settled) {
      return;
    }
    if (err?.code === 'RPC_TIMEOUT') {
      // Written-but-unconfirmed: keep FIFO/lease occupancy; the watch handles
      // reconciliation or child termination.
      if (operation.nativeTurnId) return;
      this.#armUncertaintyWatch(operation);
      return;
    }
    if (operation.dispatchPhase === 'notWritten') {
      this.#settleOperation(operation, { outcome: 'failed', error: err?.message || String(err) });
      return;
    }
    // A native explicit rejection arrives as RPC_ERROR; anything else stays
    // uncertain. Errors during a retrying turn are never terminals (D3).
    if (err?.code === 'RPC_ERROR' && !operation.nativeTurnId) {
      this.#settleOperation(operation, { outcome: 'failed', error: err?.message || String(err) });
      return;
    }
    this.#armUncertaintyWatch(operation);
  }

  /**
   * Uncertainty watch: if a written operation produces neither a native turn
   * identity nor a terminal within the stop budget, close the child and settle
   * from its exit (D3). No status probe exists for these methods, so an
   * unconfirmable dispatch is indistinguishable from a wedged child.
   */
  #armUncertaintyWatch(operation, budgetMs = this.stopBudgetMs) {
    if (operation.cancelTimer || operation.settled
        || (operation.nativeTurnId && !operation.cancelRequested)) {
      return;
    }
    operation.cancelTimer = setTimeout(() => {
      if (operation.settled) {
        return;
      }
      // Budget exceeded with either no native identity (dispatch unproven) or
      // an un-terminated known turn: the child is the only remaining source
      // of truth, so close it and settle from its exit.
      this.#terminateUncertainRuntime(operation);
    }, Math.max(0, budgetMs - (operation.cancelRequestedAt ? Date.now() - operation.cancelRequestedAt : 0)));
    operation.cancelTimer.unref?.();
  }

  async #terminateUncertainRuntime(operation) {
    this.emit('codex_event', this.#envelope({
      kind: 'runtimeUnhealthy',
      clientOperationId: operation.clientOperationId,
      payload: { reason: 'uncertain dispatch could not be reconciled' },
    }));
    const child = this.client;
    if (!child || operation.settled) return;
    try {
      child.close();
    } catch { /* already down */ }
    // Wait for the child exit confirmation before the single failure settle.
    await child.waitForExit();
    if (!operation.settled) {
      this.#settleOperation(operation, {
        outcome: 'failed',
        error: 'operation could not be confirmed; runtime was closed after child exit',
      });
    }
  }

  /**
   * Single finalization gate. Terminal states, operation done, EOF — all
   * converge here; the second caller is a no-op.
   */
  #settleOperation(operation, { outcome, error = null }) {
    if (error && this.client?.sanitizeDiagnostic) error = this.client.sanitizeDiagnostic(error);
    if (operation.settled) {
      return;
    }
    this.#finalizeOperationMessages(operation, outcome);
    operation.settled = true;
    if (outcome !== 'completed') this.#closeAsyncQuestions(operation.threadId, operation.nativeTurnId);
    if (operation.threadId && operation.nativeTurnId) {
      const key = `${operation.threadId}:${operation.nativeTurnId}`;
      const steers = this.activeSteers.get(key) ?? [];
      this.activeSteers.delete(key);
      for (const steer of steers) {
        if (steer.settled) continue;
        steer.turnEnded = true;
        if (steer.replyPending) {
          // A late refusal still owns the result until the RPC resolves.
          const pending = this.pendingSteerReceipts.get(key) ?? [];
          pending.push(steer);
          this.pendingSteerReceipts.set(key, pending);
        } else {
          this.#finalizeSteerReceipt(steer);
        }
      }
    }
    operation.outcome = outcome;
    operation.dispatchPhase = 'terminal';
    if (outcome === 'completed' && operation.frozenSettings?.model && operation.kind === 'compact'
        && this.settingsRevision === operation.settingsRevision) {
      const { model, effort, collaborationMode } = operation.frozenSettings;
      this.desiredSettings = { ...this.desiredSettings, model, ...(effort ? { effort } : {}) };
      if (collaborationMode) this.desiredSettings.collaborationMode = structuredClone(collaborationMode);
    }
    for (const [key, item] of this.itemSnapshots) {
      if (item.threadId !== operation.threadId) continue;
      const sameTurn = operation.nativeTurnId != null
        ? item.turnId === operation.nativeTurnId
        : item.turnId == null && operation.itemDisplayIdentities?.has(item.id);
      const ownedNullTurn = operation.nativeTurnId != null
        && item.turnId == null && operation.itemDisplayIdentities?.has(item.id);
      if (sameTurn || ownedNullTurn) this.itemSnapshots.delete(key);
    }
    for (const [key, buffer] of this.streamBuffers) {
      if (this.#streamBufferBelongsToOperation(buffer, operation)) this.#clearStreamBuffer(key);
    }
    if (operation.cancelTimer) {
      clearTimeout(operation.cancelTimer);
      operation.cancelTimer = null;
    }
    this.operations.delete(operation.clientOperationId);
    this.emit('codex_event', this.#envelope({
      kind: 'operationDone',
      clientOperationId: operation.clientOperationId,
      threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      payload: { outcome, error, kind: operation.kind },
    }));
    this.#emitOperationMarker(operation, {
      marker: 'OPERATION_DONE',
      clientOperationId: operation.clientOperationId,
      outcome,
      error,
    });
    if (this.activeOperationId === operation.clientOperationId) {
      this.activeOperationId = null;
      this.busy = false;
    }
    operation.completedItems?.clear();
    if (this.state === 'ready' && !this.failureSettled) {
      this.#drainQueue();
      this.#maybeRebuildAtIdleBoundary();
    }
    operation.settlePromise?.({ outcome, error });
  }

  // ==========================================================================
  // Launch-config rebuild at idle boundaries (2.4 / 4.6)
  // ==========================================================================

  #hasPendingInteraction() {
    // The transport owns a request while ancestry and file previews are still being read.
    return this.pendingInteractions.size > 0 || this.client?.serverRequests?.size > 0;
  }

  // The child captures its environment before the initialization handshake.
  // Never replace its factory or publish another route until it can be retired.
  canChangeRoute() {
    // Child turns and approvals can outlive the parent's FIFO operation.
    return !this.retired && !this.idleReleaseInProgress && !this.busy && !this.queue.length && !this.startupInFlight
      && !this.#hasPendingInteraction()
      && ![...this.threads.values()].some(thread => thread.state === 'running' || thread.state === 'loading')
      && !this.bootstrapInFlight && !this.threadResumes.size
      && !['starting', 'initializing', 'draining'].includes(this.state);
  }

  /**
   * Record new launch inputs. A fingerprint change rebuilds the child at the
   * next idle boundary (queue empty, no active turn, no bootstrap), then
   * cold-resumes the root thread. Ordinary model/effort changes never reach
   * here — they travel through turn settings.
   */
  notifyLaunchConfigChange(launchOptions, fingerprint, { routeChanged = false } = {}) {
    if (routeChanged && !this.canChangeRoute()) {
      throw new ClassifiedError('CODEX_ROUTE_BUSY', 'Wait for the current Codex operation before changing the supplier.');
    }
    if (!routeChanged && this.runtimeFingerprint && this.runtimeFingerprint === fingerprint) {
      return { rebuild: 'none' };
    }
    this.runtimeFingerprint = fingerprint;
    this.launchOptions = launchOptions ?? this.launchOptions;
    if (routeChanged && this.desiredSettings) {
      delete this.desiredSettings.model;
      if (this.desiredSettings.collaborationMode?.settings) {
        delete this.desiredSettings.collaborationMode.settings.model;
      }
      this.settingsRevision += 1;
    }
    this.pendingRebuild = true;
    const idle = this.canChangeRoute() && this.state === 'ready';
    this.#maybeRebuildAtIdleBoundary();
    return { rebuild: idle ? 'immediate' : 'deferred' };
  }

  #maybeRebuildAtIdleBoundary() {
    if (!this.pendingRebuild) {
      return;
    }
    if (!this.canChangeRoute() || this.state !== 'ready') {
      // Busy or non-empty queue: the rebuild happens at the next empty-queue
      // boundary (D3); queued operations keep their dispatch order.
      return;
    }
    this.pendingRebuild = false;
    const restart = this.runtimeRestart = this.#rebuildRuntime();
    restart.then(() => this.#drainQueue())
      .catch(() => { /* surfaced via runtimeFailed */ })
      .finally(() => {
        if (this.runtimeRestart === restart) this.runtimeRestart = null;
      });
  }

  async #rebuildRuntime() {
    const rebuild = {};
    await this.resetRuntime({ reason: 'launch-config-change', rebuild });
    if (this.pendingRuntimeRestart !== rebuild) return;
    await this.ensureRuntime();
    if (this.pendingRuntimeRestart !== rebuild) return;
    this.pendingRuntimeRestart = null;
    // Cold resume applies new developer instructions and clears temporary
    // acceptForSession/session grants (upper layer listens for threadResumed).
    const resumeTarget = this.desiredThreadId ?? this.rootThreadId;
    if (resumeTarget && !this.#isThreadLoaded(resumeTarget)) {
      await this.#resumeThread(resumeTarget, { bootstrap: true });
    }
    return this.client;
  }

  // ==========================================================================
  // Native notification handling
  // ==========================================================================

  #handleNotification(method, params) {
    if (typeof method === 'string' && (method === 'serverRequest/resolved' || /\/resolved$/.test(method))) {
      const rpcId = params?.requestId ?? params?.rpcId;
      const interaction = this.pendingInteractions.get(rpcId) ?? null;
      this.pendingInteractions.delete(rpcId);
      this.client?.serverRequests?.delete(rpcId);
      const event = this.#envelope({
        kind: 'interactionResolved',
        threadId: params?.threadId ?? null,
        turnId: params?.turnId ?? null,
        itemId: params?.itemId ?? null,
        payload: { method, ...(params ?? {}) },
      });
      interactionEventMeta.set(event, {
        interaction: null,
        generation: interaction?.generation ?? this.runtimeGeneration,
        watermark: this.interactionSequence,
      });
      this.emit('codex_event', event);
      this.#maybeRebuildAtIdleBoundary();
      return;
    }
    switch (method) {
      case 'thread/name/updated': {
        const threadId = params?.threadId;
        const name = params?.threadName;
        const thread = this.threads.get(threadId);
        if (thread) thread.name = name ?? null;
        this.emit('codex_event', this.#envelope({ kind: 'threadNameUpdated', threadId,
          payload: { threadName: name ?? null } }));
        break;
      }
      case 'error': {
        const reason = params?.error?.message ?? 'Codex reported an error';
        this.emit('codex_event', this.#envelope({
          kind: 'nativeWarning',
          threadId: params?.threadId ?? null,
          turnId: params?.turnId ?? null,
          payload: { message: this.client?.sanitizeDiagnostic?.(reason) ?? reason, willRetry: params?.willRetry === true },
        }));
        // The native turn terminal, rather than a retry notice, releases its writer.
        break;
      }
      case 'warning':
      case 'configWarning':
      case 'guardianWarning':
      case 'deprecationNotice': {
        const message = [params?.message ?? params?.summary, params?.details]
          .filter(value => typeof value === 'string' && value.trim()).join('\n');
        if (message) this.emit('codex_event', this.#envelope({ kind: 'nativeWarning',
          threadId: params?.threadId ?? null, turnId: params?.turnId ?? null,
          payload: { method, message: this.client?.sanitizeDiagnostic?.(message) ?? message } }));
        break;
      }
      case 'turn/started':
        this.#handleTurnStarted(params);
        break;
      case 'turn/completed':
        this.#handleTurnCompleted(params);
        break;
      case 'turn/aborted':
        this.#handleTurnAborted(params);
        break;
      case 'item/started':
      case 'item/completed':
      case 'item/updated':
        this.#handleItemEvent(method, params);
        break;
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/summaryPartAdded':
      case 'item/reasoning/textDelta':
      case 'item/plan/delta':
      case 'item/commandExecution/outputDelta':
      case 'command/exec/outputDelta':
      case 'item/fileChange/outputDelta':
      case 'item/fileChange/patchUpdated':
      case 'item/mcpToolCall/progress':
        this.#handleItemDelta(method, params);
        break;
      case 'thread/tokenUsage/updated':
        this.#handleThreadScopedEvent(method, params);
        break;
      case 'thread/settings/updated':
        this.#handleEffectiveSettings(params);
        break;
      case 'turn/plan/updated':
        this.#handleThreadScopedEvent(method, params);
        break;
      case 'turn/diff/updated':
        this.#handleThreadScopedEvent(method, params);
        break;
      case 'thread/compacted':
        this.#handleThreadCompacted(params);
        break;
      default:
        // Unknown notifications are surfaced, never fatal (D2).
        this.emit('codex_event', this.#envelope({
          kind: 'nativeNotification',
          threadId: params?.threadId ?? null,
          turnId: params?.turnId ?? null,
          payload: { method, summary: summarizeNotification(this.privacyIndex?.redact(params ?? {}, {
            threadId: params?.threadId, turnId: params?.turnId,
          }) ?? params) },
        }));
    }
  }

  #bindOperationByTurn(threadId, turnId) {
    if (this.completedTurns.has(`${threadId}:${turnId}`)) return null;
    // Find an operation on this thread whose native turn matches, or bind a
    // written-unconfirmed operation to its first native identity.
    for (const operation of this.operations.values()) {
      if (operation.threadId === threadId && operation.nativeTurnId === turnId) {
        return operation;
      }
    }
    for (const operation of this.operations.values()) {
      if (operation.threadId === threadId && !operation.nativeTurnId
          && operation.dispatchPhase === 'writtenUnconfirmed') {
        this.#migrateUnboundOperationState(operation, turnId);
        operation.nativeTurnId = turnId;
        operation.dispatchPhase = 'nativeTurnKnown';
        if (operation.cancelTimer && !operation.cancelRequested) {
          clearTimeout(operation.cancelTimer);
          operation.cancelTimer = null;
        }
        // Stop intent applies immediately once the identity is known (D3).
        if (operation.cancelRequested) {
          this.#interruptNativeTurn(operation);
        }
        return operation;
      }
    }
    return null;
  }

  #migrateUnboundOperationState(operation, turnId) {
    if (!operation || !operation.threadId || !turnId) return;
    const threadId = operation.threadId;
    const now = Date.now();
    for (const [key, buffer] of [...this.streamBuffers.entries()]) {
      if (buffer.operation !== operation || buffer.threadId !== threadId || buffer.turnId != null) continue;
      const targetKey = this.#itemSnapshotKey(threadId, turnId, buffer.itemId);
      if (targetKey === key) continue;
      const hadTimer = buffer.flushTimer != null;
      if (buffer.flushTimer) {
        clearTimeout(buffer.flushTimer);
        buffer.flushTimer = null;
      }
      this.streamBuffers.delete(key);
      if (this.streamBuffers.has(targetKey)) continue;
      buffer.turnId = turnId;
      this.streamBuffers.set(targetKey, buffer);
      if (hadTimer && buffer.version > buffer.sentVersion) {
        this.#scheduleStreamFlush(targetKey, buffer, now);
      }
    }
    for (const [key, item] of [...this.itemSnapshots.entries()]) {
      if (item.threadId !== threadId || item.turnId != null) continue;
      const owned = this.itemSnapshotOwners.get(item) === operation
        || operation.itemDisplayIdentities?.has(item.id);
      if (!owned) continue;
      const targetKey = this.#itemSnapshotKey(threadId, turnId, item.id);
      if (targetKey === key) continue;
      this.itemSnapshots.delete(key);
      if (this.itemSnapshots.has(targetKey)) continue;
      const migrated = { ...item, turnId };
      this.itemSnapshots.set(targetKey, migrated);
      this.itemSnapshotOwners.set(migrated, operation);
    }
    if (operation.completedItems?.size) {
      const unboundPrefix = `${threadId}::`;
      for (const key of [...operation.completedItems]) {
        if (!key.startsWith(unboundPrefix)) continue;
        operation.completedItems.delete(key);
        operation.completedItems.add(`${threadId}:${turnId}:${key.slice(unboundPrefix.length)}`);
      }
    }
  }

  #handleTurnStarted(params) {
    const threadId = params?.threadId;
    const turnId = params?.turn?.id;
    if (!threadId || !turnId) {
      return;
    }
    // Native started is the explicit boundary for a new turn. Test peers may
    // recycle ids; a terminal alone can never establish that boundary.
    this.completedTurns.delete(`${threadId}:${turnId}`);
    // A new user turn supersedes unanswered questions from the preceding turn.
    for (const [id, interaction] of this.pendingInteractions) {
      if (interaction.method === ASYNC_QUESTION_METHOD && interaction.threadId === threadId
          && interaction.turnId !== turnId) this.#resolveAsyncQuestion(id, interaction);
    }
    for (const [key, item] of this.planItems) {
      if (item.threadId === threadId && item.turnId !== turnId) this.planItems.delete(key);
    }
    this.#recordThreadRelation(threadId);
    const thread = this.threads.get(threadId);
    if (thread) {
      thread.state = 'running';
    }
    const operation = this.#bindOperationByTurn(threadId, turnId);
    if (operation) {
      operation.serviceTier = usageTier(params.turn, params, operation);
      this.#emitOperationMarker(operation, `[THREAD_ID] ${threadId}`);
      this.#emitOperationMarker(operation, '[STREAM_START]');
    }
    this.emit('codex_event', this.#envelope({
      kind: 'turnStarted',
      threadId,
      turnId,
      clientOperationId: operation?.clientOperationId ?? null,
      payload: {},
    }));
    // Child turns never bind to a parent operation (D1/D3): the envelope
    // carries the real thread identity and no fabricated parent id.
  }

  #handleTurnCompleted(params) {
    const threadId = params?.threadId;
    const turnId = params?.turn?.id;
    const status = params?.turn?.status;
    if (!threadId || !turnId || !TERMINAL_TURN_STATUSES.has(status)) {
      return;
    }
    const operation = this.#bindOperationByTurn(threadId, turnId);
    const thread = this.threads.get(threadId);
    const hasOtherActive = [...this.operations.values()].some((candidate) =>
      candidate !== operation && !candidate.settled && candidate.threadId === threadId);
    if (thread && !hasOtherActive) thread.state = 'idle';
    this.completedTurns.add(`${threadId}:${turnId}`);
    if (this.completedTurns.size > 2048) this.completedTurns.delete(this.completedTurns.values().next().value);
    const outcome = status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed';
    if (operation) {
      if (!operation.settled) this.#finalizeOperationMessages(operation, outcome);
      this.#emitOperationMarker(operation, '[STREAM_END]');
      const usage = params.turn.usage ?? params.usage;
      const served = usageTier(usage, params.turn, params);
      if (usage || (served && operation.turnUsage)) {
        const terminal = usage ? normalizeUsage(usage, operation.turnUsage) : operation.turnUsage;
        // A turn total can only advance a known thread baseline.
        const baseline = operation.usageBaseline ?? this.threadTokenTotals.get(threadId);
        if (baseline) this.threadTokenTotals.set(threadId, addUsage(baseline, terminal));
        this.#emitOperationMarker(operation, `[MESSAGE] ${JSON.stringify({
          type: 'result',
          usage: terminal,
          service_tier: served,
          requested_service_tier: operation.serviceTier,
          session_id: threadId,
        })}`);
      }
    }
    if (operation && !operation.settled) {
      this.#settleOperation(operation, { outcome, error: status === 'failed' ? (params?.turn?.error?.message ?? 'turn failed') : null });
    } else if (!operation) {
      // Late terminal for an unknown operation (e.g. after rebuild): surface
      // for diagnostics, never resurrect settled work.
      this.emit('codex_event', this.#envelope({
        kind: 'orphanTurnTerminal',
        threadId,
        turnId,
        payload: { status },
      }));
    }
    this.#maybeRebuildAtIdleBoundary();
    // The browser and native rollout own the transcript. Keeping completed
    // output here would make a persistent chat retain every past tool result.
    for (const [key, item] of this.itemSnapshots) {
      if (item.threadId === threadId
          && (item.turnId === turnId || item.turnId == null && operation?.itemDisplayIdentities?.has(item.id))) {
        this.itemSnapshots.delete(key);
      }
    }
    for (const [key, buffer] of this.streamBuffers) {
      if (buffer.threadId === threadId && buffer.turnId === turnId) this.#clearStreamBuffer(key);
    }
    for (const [key, item] of this.planItems) {
      // The completed plan still backs the user's next-turn decision.
      if (item.threadId === threadId && item.turnId === turnId
          && (status !== 'completed' || !item.authoritative)) this.planItems.delete(key);
    }
  }

  #handleTurnAborted(params) {
    const threadId = params?.threadId;
    const turnId = params?.turn?.id ?? params?.turnId ?? null;
    if (!threadId) {
      return;
    }
    const operation = turnId
      ? this.#bindOperationByTurn(threadId, turnId)
      : [...this.operations.values()].find((candidate) =>
        !candidate.settled && candidate.threadId === threadId);
    if (operation) {
      if (!operation.settled) this.#finalizeOperationMessages(operation, 'interrupted');
      this.#emitOperationMarker(operation, '[STREAM_END]');
    }
    this.emit('codex_event', this.#envelope({
      kind: 'turnAborted',
      threadId,
      turnId,
      clientOperationId: operation?.clientOperationId ?? null,
      payload: {},
    }));
    // turn/aborted is a native terminal. A bound operation whose server never
    // follows up with turn/completed would otherwise wait forever (the
    // uncertainty watch stays disarmed once a turn identity is known),
    // stalling the FIFO queue and pinning the thread in 'running'. Settlement
    // is idempotent: a turn that also reports turn/completed simply settles on
    // whichever terminal arrives first.
    const thread = this.threads.get(threadId);
    const hasOtherActive = [...this.operations.values()].some((candidate) =>
      candidate !== operation && !candidate.settled && candidate.threadId === threadId);
    if (thread && !hasOtherActive) thread.state = 'idle';
    if (turnId) {
      this.completedTurns.add(`${threadId}:${turnId}`);
      if (this.completedTurns.size > 2048) this.completedTurns.delete(this.completedTurns.values().next().value);
    }
    if (operation && !operation.settled) {
      this.#settleOperation(operation, { outcome: 'interrupted' });
    }
    this.#maybeRebuildAtIdleBoundary();
  }

  #handleItemEvent(method, params) {
    const threadId = params?.threadId;
    if (!threadId) {
      return;
    }
    this.#recordThreadRelation(threadId);
    const itemId = params?.item?.id ?? null;
    const itemType = params?.item?.type ?? params?.item?.itemType ?? null;
    const nativeTurnId = params?.turnId ?? null;
    const context = this.#resolveItemContext(threadId, nativeTurnId, itemId);
    if (context.ambiguous) {
      return;
    }
    const turnId = context.effectiveTurnId;
    const operation = context.operation;
    const completedTurn = !!turnId && this.completedTurns.has(`${threadId}:${turnId}`);
    // Only an explicit native turn ID proves steer delivery. Stream items may use an inferred turn.
    const steerClientId = codexUserClientId(params?.item);
    if (nativeTurnId && steerClientId && method === 'item/completed' && isUserMessageItemType(itemType)) {
      const key = `${threadId}:${nativeTurnId}`;
      const steers = this.activeSteers.get(key) ?? this.pendingSteerReceipts.get(key);
      const attempt = steers?.find(steer => steer.steerUuid === steerClientId
        && steer.threadId === threadId && steer.turnId === nativeTurnId);
      if (attempt && !attempt.settled) this.#finalizeSteerReceipt(attempt, true);
    }
    const completedItemKey = itemId && operation
      ? this.#itemSnapshotKey(threadId, turnId ?? operation.nativeTurnId, itemId)
      : null;
    const unboundItemKey = itemId ? this.#itemSnapshotKey(threadId, null, itemId) : null;
    const alreadyCompleted = !!(operation && itemId && (
      operation.completedItems?.has(completedItemKey)
      || (turnId != null && operation.completedItems?.has(unboundItemKey))
    ));
    if (alreadyCompleted && method !== 'item/completed') {
      return;
    }
    const placeholder = method !== 'item/completed'
      && isAgentMessageItemType(itemType)
      && isEmptyAgentBodyPlaceholder(params?.item);
    let safeItem = this.privacyIndex?.redact(params?.item, { threadId, turnId, itemId }) ?? params?.item;
    if (['contextCompaction', 'reasoning'].includes(itemType) && safeItem && !safeItem.status) {
      safeItem = { ...safeItem, status: method === 'item/completed' ? 'completed' : 'inProgress' };
    }
    const snapshotKey = itemId ? this.#itemSnapshotKey(threadId, turnId, itemId) : null;
    if (itemId && !completedTurn && !placeholder && (method === 'item/completed' || method === 'item/updated')) {
      this.#flushStreamBuffer(threadId, turnId, itemId);
    }
    if (!completedTurn) {
      this.#rememberItemSnapshot(threadId, turnId,
        placeholder ? withoutAgentBodyFields(safeItem) : safeItem, operation);
    }
    if (method === 'item/completed' && operation && itemId) {
      const completedTurnId = turnId ?? operation.nativeTurnId;
      operation.completedItems?.add(this.#itemSnapshotKey(threadId, completedTurnId, itemId));
    }
    if (operation && !operation.settled && !operation.cancelRequested
        && ['item/completed', 'item/updated'].includes(method)) {
      this.#publishAsyncQuestions(threadId, turnId, safeItem);
    }
    if (!completedTurn && !placeholder && operation && (method === 'item/completed' || method === 'item/updated'
        || method === 'item/started' && ['reasoning', 'commandExecution', 'mcpToolCall', 'fileChange', 'contextCompaction',
          'dynamicToolCall', 'collabAgentToolCall', 'subAgentActivity', 'imageView', 'imageGeneration', 'webSearch'].includes(itemType))) {
      this.#emitItemMarkers(operation, (snapshotKey ? this.itemSnapshots.get(snapshotKey) : null) ?? safeItem, {
        authoritative: method === 'item/completed',
      });
    }
    if (itemType === 'plan' && itemId && !completedTurn) {
      const plan = this.#upsertPlanItem(threadId, turnId, params.item, method === 'item/completed');
      this.emit('codex_event', this.#envelope({
        kind: 'planUpdated',
        threadId,
        turnId,
        itemId,
        clientOperationId: operation?.clientOperationId ?? null,
        payload: { item: plan, authoritative: method === 'item/completed' },
      }));
    }
    if (itemType === 'fileChange' || itemType === 'file_change') {
      this.emit('codex_event', this.#envelope({
        kind: 'fileChangeUpdated',
        threadId,
        turnId,
        itemId,
        clientOperationId: operation?.clientOperationId ?? null,
        payload: { item: safeItem ?? null, authoritative: method === 'item/completed' },
      }));
    }
    this.emit('codex_event', this.#envelope({
      kind: method === 'item/started' ? 'itemStarted' : method === 'item/completed' ? 'itemCompleted' : 'itemUpdated',
      threadId,
      turnId,
      itemId,
      clientOperationId: operation?.clientOperationId ?? null,
      payload: { item: safeItem ?? null },
    }));
  }

  #handleThreadScopedEvent(method, params) {
    const threadId = params?.threadId ?? params?.thread_id ?? null;
    const turnId = params?.turnId ?? params?.turn_id ?? null;
    // Cold resume replays the previous turn's usage after turn/start has been written.
    // Statistics and plan/diff snapshots cannot establish a new operation's native identity.
    const operation = threadId && turnId ? [...this.operations.values()].find(candidate =>
      candidate.threadId === threadId && candidate.nativeTurnId === turnId) : null;
    if (operation && method === 'turn/plan/updated') {
      this.#emitPlanMarker(operation, params?.plan ?? []);
    }
    if (operation && method === 'thread/tokenUsage/updated') {
      const usage = params?.tokenUsage ?? params?.token_usage ?? params?.usage;
      if (usage) this.#emitTokenUsage(operation, usage, params);
    }
    this.emit('codex_event', this.#envelope({
      kind: method,
      threadId,
      turnId,
      payload: params ?? {},
    }));
  }

  #emitTokenUsage(operation, usage, params) {
    const { threadId } = operation;
    const last = usage.last ? normalizeUsage(usage.last) : undefined;
    const previous = this.threadTokenTotals.get(threadId);
    const served = usageTier(usage.last, usage, params);
    let tierCorrection = false;
    if (usage.total) {
      const total = normalizeUsage(usage.total);
      // Only the bound turn can advance the baseline. Ignore delayed snapshots
      // after a newer call, including a replay of the same cumulative figures.
      if (operation.usageBaseline && previous && Object.keys(total).every(key => total[key] <= previous[key])) {
        // A replay may be the first confirmation of the last request's actual tier.
        if (!last || !served || served === operation.lastServedTier
            || Object.keys(total).some(key => total[key] !== previous[key])) return;
        tierCorrection = true;
      }
      if (!previous && !last) return;
      operation.usageBaseline ??= previous ?? subtractUsage(total, addUsage(operation.turnUsage, last));
      operation.turnUsage = subtractUsage(total, operation.usageBaseline);
      this.threadTokenTotals.set(threadId, total);
    } else if (last) {
      // Without cumulative counters, equally sized requests are still separate calls.
      operation.turnUsage = addUsage(operation.turnUsage, last);
      if (previous) {
        operation.usageBaseline ??= previous;
        this.threadTokenTotals.set(threadId, addUsage(previous, last));
      }
    } else {
      operation.turnUsage = normalizeUsage(usage);
    }
    operation.lastServedTier = served;
    if (!tierCorrection && (last || !usage.total)) {
      this.#emitOperationMarker(operation, `[MESSAGE] ${JSON.stringify({
        type: 'event_msg', payload: { type: 'token_count', info: {
          last_token_usage: last ?? operation.turnUsage,
          model_context_window: usage.modelContextWindow ?? usage.model_context_window,
        } },
      })}`);
    }
    this.#emitOperationMarker(operation, `[MESSAGE] ${JSON.stringify({
      type: 'result',
      usage: operation.turnUsage,
      last_token_usage: last,
      service_tier: served,
      requested_service_tier: operation.serviceTier,
      session_id: threadId,
    })}`);
  }

  #handleThreadCompacted(params) {
    const threadId = params?.threadId ?? null;
    const turnId = params?.turnId ?? null;
    const operation = threadId && turnId
      ? this.#bindOperationByTurn(threadId, turnId)
      : [...this.operations.values()].find((candidate) =>
        !candidate.settled && candidate.threadId === threadId);
    // The deprecated notification carries no summary on some native versions.
    // Its boundary is still visible; the enclosing turn keeps its own terminal.
    const summary = params?.summary ?? params?.text ?? params?.message ?? '';
    const canonical = [...(operation?.itemDisplayIdentities?.keys() ?? [])]
      .map(itemId => this.#findItemSnapshot(threadId, itemId, {
        turnId: operation?.nativeTurnId ?? turnId,
        type: 'contextCompaction',
      }))
      .find(Boolean);
    if (operation && canonical?.status !== 'completed') {
      const item = { ...canonical, id: canonical?.id ?? params?.itemId ?? `codex-compaction-${operation.clientOperationId}:${turnId ?? ''}`,
        type: 'contextCompaction', status: 'completed',
        text: summary || canonical?.text || '', trigger: operation.kind === 'compact' ? 'manual' : 'auto' };
      this.#rememberItemSnapshot(threadId, turnId, item, operation);
      this.#emitItemMarkers(operation, item, { authoritative: true });
    }
    this.emit('codex_event', this.#envelope({
      kind: 'contextCompaction',
      threadId,
      turnId,
      clientOperationId: operation?.clientOperationId ?? null,
      payload: {
        trigger: operation?.kind === 'compact' ? 'manual' : 'auto',
        ...params,
      },
    }));
  }

  #handleItemDelta(method, params) {
    const threadId = params?.threadId ?? params?.thread_id ?? null;
    const rawTurnId = params?.turnId ?? params?.turn_id ?? null;
    const itemId = params?.itemId ?? null;
    const context = threadId && rawTurnId == null && itemId
      ? this.#resolveItemContext(threadId, null, itemId)
      : {
        effectiveTurnId: rawTurnId,
        operation: threadId && rawTurnId ? this.#bindOperationByTurn(threadId, rawTurnId) : null,
        ambiguous: false,
      };
    if (context.ambiguous) return;
    const turnId = context.effectiveTurnId;
    if (turnId && this.completedTurns.has(`${threadId}:${turnId}`)) return;
    const operation = context.operation;
    if (operation && itemId) {
      const completedKey = this.#itemSnapshotKey(threadId, turnId ?? operation.nativeTurnId, itemId);
      const unboundKey = this.#itemSnapshotKey(threadId, null, itemId);
      if (operation.completedItems?.has(completedKey)
          || (turnId != null && operation.completedItems?.has(unboundKey))) {
        return;
      }
    }
    const delta = params?.delta ?? params?.text ?? params?.content ?? '';
    if (method === 'item/fileChange/patchUpdated' && params?.itemId) {
      this.#rememberItemSnapshot(threadId, turnId, {
        id: params.itemId,
        type: 'fileChange',
        changes: params.changes ?? [],
      }, operation);
    }
    if (method.includes('plan') && params?.itemId) {
      const key = `${threadId ?? ''}:${params.itemId}`;
      const previous = this.planItems.get(key) ?? {
        id: params.itemId,
        threadId,
        turnId,
        type: 'plan',
        text: '',
        status: 'streaming',
      };
      const next = {
        ...previous,
        threadId,
        turnId,
        text: `${previous.text ?? ''}${typeof delta === 'string' ? delta : ''}`,
        authoritative: false,
      };
      this.planItems.set(key, next);
      this.emit('codex_event', this.#envelope({
        kind: 'planUpdated',
        threadId,
        turnId,
        itemId: params.itemId,
        clientOperationId: operation?.clientOperationId ?? null,
        payload: { item: next, delta, authoritative: false },
      }));
    }
    if (operation && typeof delta === 'string' && delta.length > 0
        && STREAM_TEXT_DELTA_METHODS.has(method)) {
      if (itemId) {
        const key = this.#itemSnapshotKey(threadId, turnId, itemId);
        const reasoning = method.includes('reasoning');
        const field = reasoning ? (method.includes('summary') ? 'summary' : 'content') : 'text';
        let buffer = this.streamBuffers.get(key);
        if (buffer && (buffer.threadId !== threadId || (buffer.turnId ?? null) !== (turnId ?? null)
            || buffer.itemId !== itemId || buffer.operation !== operation)) {
          return;
        }
        if (!buffer) {
          buffer = this.#createStreamBuffer(key, threadId, turnId, itemId, reasoning, operation);
          this.streamBuffers.set(key, buffer);
        }
        if (!Array.isArray(buffer.fields[field])) buffer.fields[field] = [];
        buffer.fields[field].push(delta);
        buffer.version += 1;
        const now = Date.now();
        if (buffer.lastEmitAt === 0 || now - buffer.lastEmitAt >= STREAM_SNAPSHOT_INTERVAL_MS) {
          this.#emitStreamBuffer(key, now);
        } else {
          this.#scheduleStreamFlush(key, buffer, now);
        }
      } else {
        const marker = method.includes('reasoning') ? '[THINKING_DELTA]' : '[CONTENT_DELTA]';
        this.#emitOperationMarker(operation, `${marker} ${JSON.stringify(delta)}`);
      }
    }
    // Text/reasoning snapshots already carry the UI update. Forwarding a second
    // per-delta event floods the JCEF event queue without adding any information.
    if (!STREAM_TEXT_DELTA_METHODS.has(method) || !operation) {
      this.emit('codex_event', this.#envelope({
        kind: method,
        threadId,
        turnId,
        clientOperationId: operation?.clientOperationId ?? null,
        payload: this.privacyIndex?.redact(params ?? {}, { threadId, turnId }) ?? params ?? {},
      }));
    }
  }

  #createStreamBuffer(key, threadId, turnId, itemId, reasoning, operation) {
    const previous = this.itemSnapshots.get(key) ?? { id: itemId };
    const fields = {};
    if (reasoning) {
      for (const field of ['summary', 'content']) {
        const initial = this.#streamTextFromItem(previous, true, field);
        fields[field] = initial ? [initial] : [];
      }
    } else {
      const initial = this.#streamTextFromItem(previous, false, 'text');
      fields.text = initial ? [initial] : [];
    }
    return {
      threadId,
      turnId: turnId ?? null,
      itemId,
      operation,
      reasoning,
      fields,
      version: 0,
      sentVersion: 0,
      lastEmitAt: 0,
      flushTimer: null,
    };
  }

  #streamTextFromItem(item, reasoning, field) {
    const prefix = item[field] ?? (!reasoning
      ? (Array.isArray(item.content)
        ? item.content.filter(block => ['text', 'input_text', 'output_text'].includes(block?.type))
          .map(block => block.text ?? '').join('')
        : typeof item.content === 'string' ? item.content : '')
      : '');
    if (Array.isArray(prefix)) {
      return prefix.map(entry => typeof entry === 'string' ? entry : entry?.text ?? '').join('');
    }
    return typeof prefix === 'string' ? prefix : '';
  }

  #scheduleStreamFlush(key, buffer, now) {
    if (buffer.flushTimer) return;
    const delay = Math.max(1, STREAM_SNAPSHOT_INTERVAL_MS - (now - buffer.lastEmitAt));
    buffer.flushTimer = setTimeout(() => {
      buffer.flushTimer = null;
      if (this.streamBuffers.get(key) !== buffer || buffer.operation?.settled) return;
      if (buffer.turnId && this.completedTurns.has(`${buffer.threadId}:${buffer.turnId}`)) {
        this.#clearStreamBuffer(key);
        return;
      }
      this.#emitStreamBuffer(key, Date.now());
    }, delay);
    buffer.flushTimer.unref?.();
  }

  #emitStreamBuffer(key, now = Date.now()) {
    const buffer = this.streamBuffers.get(key);
    if (!buffer || buffer.operation?.settled) return false;
    if (buffer.flushTimer) {
      clearTimeout(buffer.flushTimer);
      buffer.flushTimer = null;
    }
    const item = this.#materializeStreamBuffer(buffer);
    buffer.lastEmitAt = now;
    buffer.sentVersion = buffer.version;
    this.#rememberItemSnapshot(buffer.threadId, buffer.turnId, item, buffer.operation);
    this.#emitItemMarkers(buffer.operation, item);
    return true;
  }

  #materializeStreamBuffer(buffer, outcome = null) {
    const key = this.#itemSnapshotKey(buffer.threadId, buffer.turnId, buffer.itemId);
    const previous = this.itemSnapshots.get(key) ?? { id: buffer.itemId };
    const item = { ...previous };
    if (buffer.reasoning) {
      item.type = 'reasoning';
      for (const field of ['summary', 'content']) {
        const chunks = buffer.fields[field];
        if (!Array.isArray(chunks) || chunks.length === 0) continue;
        const text = chunks.join('');
        chunks.length = 0;
        chunks.push(text);
        item[field] = [text];
      }
      if (outcome) item.status = outcome === 'cancelled' ? 'interrupted' : outcome;
    } else {
      item.type = 'agentMessage';
      const chunks = buffer.fields.text ?? [];
      const text = chunks.join('');
      chunks.length = 0;
      chunks.push(text);
      item.text = text;
      delete item.content;
    }
    return item;
  }

  #clearStreamBuffer(key) {
    const buffer = this.streamBuffers.get(key);
    if (!buffer) return;
    if (buffer.flushTimer) clearTimeout(buffer.flushTimer);
    this.streamBuffers.delete(key);
  }

  #clearAllStreamBuffers() {
    for (const buffer of this.streamBuffers.values()) {
      if (buffer.flushTimer) clearTimeout(buffer.flushTimer);
    }
    this.streamBuffers.clear();
  }

  #flushStreamBuffer(threadId, turnId, itemId) {
    const key = this.#itemSnapshotKey(threadId, turnId, itemId);
    const buffer = this.streamBuffers.get(key);
    if (!buffer) return null;
    if (buffer.threadId !== threadId || (buffer.turnId ?? null) !== (turnId ?? null)
        || buffer.itemId !== itemId) return null;
    this.#clearStreamBuffer(key);
    const item = this.#materializeStreamBuffer(buffer);
    this.#rememberItemSnapshot(buffer.threadId, buffer.turnId, item, buffer.operation);
    return item;
  }

  #flushPendingStreamText(threadId, turnId = null) {
    if (!threadId) return;
    const now = Date.now();
    for (const [key, buffer] of [...this.streamBuffers.entries()]) {
      if (buffer.threadId !== threadId) continue;
      if (turnId != null && buffer.turnId != null && buffer.turnId !== turnId) continue;
      if (buffer.version <= buffer.sentVersion) continue;
      this.#emitStreamBuffer(key, now);
    }
  }

  #takeStreamBuffer(key, { outcome = null } = {}) {
    const buffer = this.streamBuffers.get(key);
    if (!buffer) return null;
    this.#clearStreamBuffer(key);
    return this.#materializeStreamBuffer(buffer, outcome);
  }

  #streamBufferBelongsToOperation(buffer, operation) {
    if (!buffer || !operation) return false;
    if (buffer.operation) return buffer.operation === operation;
    return buffer.threadId === operation.threadId
      && operation.nativeTurnId != null
      && buffer.turnId === operation.nativeTurnId;
  }

  #flushOperationStreamText(operation, outcome) {
    if (!operation) return;
    for (const [key, buffer] of [...this.streamBuffers.entries()]) {
      if (!this.#streamBufferBelongsToOperation(buffer, operation)) continue;
      if (buffer.version <= buffer.sentVersion) {
        this.#clearStreamBuffer(key);
        continue;
      }
      const item = this.#takeStreamBuffer(key, { outcome });
      if (!item) continue;
      this.#rememberItemSnapshot(buffer.threadId, buffer.turnId, item, operation);
      this.#emitItemMarkers(operation, item, { authoritative: true });
      this.itemSnapshots.delete(this.#itemSnapshotKey(buffer.threadId, buffer.turnId, buffer.itemId));
    }
  }

  #finalizeOperationMessages(operation, outcome) {
    if (!operation || operation.settled) return;
    this.#flushOperationStreamText(operation, outcome);
    for (const item of [...this.itemSnapshots.values()]) {
      if (!['reasoning', 'contextCompaction', 'commandExecution', 'mcpToolCall', 'fileChange', 'imageView',
        'imageGeneration', 'webSearch', 'dynamicToolCall', 'collabAgentToolCall'].includes(item.type)) continue;
      if (!operation.itemDisplayIdentities?.has(item.id) || item.threadId !== operation.threadId) continue;
      const sameTurn = operation.nativeTurnId != null
        ? item.turnId === operation.nativeTurnId
          || item.turnId == null && operation.kind === 'compact'
        : item.turnId == null;
      if (!sameTurn || ['completed', 'failed', 'declined', 'interrupted'].includes(item.status)) continue;
      if (outcome === 'completed' && item.type !== 'reasoning') continue;
      const terminal = { ...item, status: outcome === 'cancelled' ? 'interrupted' : outcome };
      this.#rememberItemSnapshot(item.threadId, item.turnId, terminal, operation);
      this.#emitItemMarkers(operation, terminal, { authoritative: true });
    }
  }

  #emitItemMarkers(operation, item, { authoritative = false } = {}) {
    let steerIds = null;
    if (isUserMessageItemType(item?.type ?? item?.itemType)) {
      const id = codexUserClientId(item);
      const attempts = this.activeSteers.get(`${operation.threadId}:${operation.nativeTurnId}`);
      const attempt = id && attempts?.find(steer => steer.steerUuid === id);
      // The local bubble owns provisional updates. Only scoped completion can replace it.
      if (attempt && !attempt.recorded) return;
      if (attempt) steerIds = new Set([id]);
    }
    const protectedItem = this.privacyIndex?.redact(item, {
      threadId: operation.threadId, turnId: operation.nativeTurnId,
      itemId: item?.id ?? null, callId: item?.callId ?? item?.call_id ?? null,
    }) ?? item;
    for (const message of projectCodexItemMessages(protectedItem, {
      threadId: operation.threadId, turnId: operation.nativeTurnId,
      authoritative, kind: operation.kind,
      steerIds,
    })) {
      const identities = operation.itemDisplayIdentities ??= new Map();
      const key = message.codexItemId;
      if (key && identities.has(key)) message.uuid = identities.get(key);
      else if (key) identities.set(key, message.uuid);
      if (message.isCompactSummary) {
        message.summarizeMetadata = { ...message.summarizeMetadata,
          timestamp: Date.now(), timestampSource: 'received' };
      }
      this.#emitOperationMarker(operation, '[MESSAGE] ' + JSON.stringify(message));
    }
  }

  #emitPlanMarker(operation, plan) {
    this.#emitOperationMarker(operation, `[MESSAGE] ${JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: `codex-plan-${operation.clientOperationId}`,
          name: 'todowrite',
          input: { plan: Array.isArray(plan) ? plan : [] },
        }],
      },
    })}`);
  }

  #upsertPlanItem(threadId, turnId, item, authoritative) {
    const itemId = item?.id ?? `plan-${Date.now()}`;
    const key = `${threadId ?? ''}:${itemId}`;
    const current = this.planItems.get(key) ?? {};
    const next = {
      ...current,
      ...(item ?? {}),
      id: itemId,
      threadId,
      turnId,
      type: 'plan',
      authoritative: authoritative || current.authoritative === true,
    };
    this.planItems.set(key, next);
    return next;
  }

  #handleEffectiveSettings(params) {
    const threadId = params?.threadId ?? null;
    const pending = this.pendingSettingsApplication;
    if (threadId && threadId !== (pending?.threadId ?? this.rootThreadId ?? this.desiredThreadId)) return;
    this.effectiveSettings = params?.threadSettings ?? params ?? {};
    const active = this.operations.get(this.activeOperationId);
    if (active?.nativeTurnId && active.threadId === threadId && (!params.turnId || params.turnId === active.nativeTurnId)) {
      active.serviceTier = usageTier(this.effectiveSettings, active);
    }
    if (this.pendingSettingsApplication) {
      if (this.settingsMatchesEffective(pending.settings)) {
        this.pendingSettingsApplication = null;
        pending.resolve(true);
      }
    }
    this.emit('codex_event', this.#envelope({
      kind: 'thread/settings/updated',
      threadId,
      payload: this.effectiveSettings,
    }));
  }

  // ==========================================================================
  // Stop semantics (D3)
  // ==========================================================================

  /**
   * Stop an operation in any dispatch phase. The confirmation budget is 10s
   * from cancelRequested and is never reset by late acks.
   */
  stopOperation(clientOperationId) {
    const operation = this.operations.get(clientOperationId);
    if (!operation) {
      // Already settled or unknown: nothing to stop.
      return { stopped: false, reason: 'unknown-or-settled' };
    }
    if (operation.cancelRequested) {
      return { stopped: true, reason: 'already-requested' };
    }
    operation.cancelRequested = true;
    operation.cancelRequestedAt = Date.now();
    if (operation.cancelTimer) {
      clearTimeout(operation.cancelTimer);
      operation.cancelTimer = null;
    }

    // Still queued (never dispatched): cancel locally with zero RPC, even if
    // another operation's bootstrap is in flight — this operation cannot have
    // written anything yet.
    const queuedIndex = this.queue.indexOf(operation);
    if (queuedIndex >= 0) {
      this.queue.splice(queuedIndex, 1);
      this.#settleOperation(operation, { outcome: 'cancelled', error: 'cancelled before write' });
      return { stopped: true, reason: 'cancelled-locally' };
    }

    // Active but not yet written, with an uncertain bootstrap in flight (its
    // own resume/start): keep the cancel intent for the dispatch gate.
    if (operation.dispatchPhase === 'notWritten' && this.bootstrapInFlight) {
      // Keep registered; dispatch will observe cancelRequested after bootstrap.
      this.#armUncertaintyWatch(operation);
      return { stopped: true, reason: 'waiting-for-bootstrap' };
    }

    // Active, not written, bootstrap settled: cancel locally, zero RPC.
    if (operation.dispatchPhase === 'notWritten') {
      if (this.activeOperationId === operation.clientOperationId) {
        this.activeOperationId = null;
        this.busy = false;
      }
      this.#settleOperation(operation, { outcome: 'cancelled', error: 'cancelled before write' });
      return { stopped: true, reason: 'cancelled-locally' };
    }

    // Native identity known: interrupt immediately.
    if (operation.nativeTurnId) {
      this.#interruptNativeTurn(operation);
      this.#armUncertaintyWatch(operation);
      return { stopped: true, reason: 'interrupted' };
    }

    // Written but identity unknown: keep the cancel intent; the identity
    // lookup binds and interrupts, or the budget terminates the runtime.
    this.#armUncertaintyWatch(operation);
    return { stopped: true, reason: 'cancel-intent-armed' };
  }

  /** Cancel a queued control operation before it writes any native RPC. */
  cancelPendingOperation(kind, threadId = null) {
    const index = this.queue.findIndex((operation) =>
      !operation.settled
      && operation.kind === kind
      && (threadId == null || operation.threadId === threadId));
    if (index < 0) {
      return { stopped: false, reason: 'no-pending-operation' };
    }
    const [operation] = this.queue.splice(index, 1);
    this.#settleOperation(operation, {
      outcome: 'cancelled',
      error: 'cancelled before dispatch',
    });
    this.#drainQueue();
    return { stopped: true, reason: 'cancelled-locally', clientOperationId: operation.clientOperationId };
  }

  #interruptNativeTurn(operation) {
    if (!operation.nativeTurnId || !this.client?.alive) {
      return;
    }
    this.client.request('turn/interrupt', {
      threadId: operation.threadId,
      turnId: operation.nativeTurnId,
    }, { timeoutMs: Math.max(1000, this.stopBudgetMs / 2) }).catch(() => {
      // Interrupt failures are reconciled by the uncertainty watch/terminal.
    });
  }

  // ==========================================================================
  // Settings revision gate (D8)
  // ==========================================================================

  /**
   * Record a desired-settings update. The response only queues the change;
   * effectiveness is confirmed by thread/settings/updated.
   */
  updateSettings(desired) {
    this.settingsRevision += 1;
    const next = { ...(this.desiredSettings || {}), ...desired, revision: this.settingsRevision };
    if (desired && Object.hasOwn(desired, 'sandbox') && !Object.hasOwn(desired, 'sandboxPolicy')) {
      delete next.sandboxPolicy;
    }
    this.desiredSettings = next;
    return { revision: this.settingsRevision, applied: false };
  }

  #freezeDesiredSettings() {
    return this.desiredSettings ? structuredClone(this.desiredSettings) : null;
  }

  /**
   * Serial settings application gate: one in-flight application at a time;
   * resolves true only when a matching effective notification arrived.
   */
  async #applyDesiredSettings(settings, threadId = this.rootThreadId ?? this.desiredThreadId) {
    if (!settings) {
      return true;
    }
    if (this.settingsMatchesEffective(settings)) {
      return true;
    }
    // Register the gate BEFORE writing so a thread/settings/updated
    // notification that races ahead of the ack still resolves it.
    let application;
    const effectiveGate = new Promise((resolvePromise) => {
      application = { resolve: resolvePromise, settings, threadId };
      this.pendingSettingsApplication = application;
    });
    const nativeSettings = toNativeThreadSettings(settings, threadId);
    try {
      await this.client.request('thread/settings/update', nativeSettings, { timeoutMs: 30_000 });
    } catch (err) {
      if (this.pendingSettingsApplication === application) this.pendingSettingsApplication = null;
      if (err?.code === 'RPC_TIMEOUT' && this.settingsMatchesEffective(settings)) return true;
      throw err;
    }
    let timer;
    const effective = await Promise.race([
      effectiveGate,
      new Promise((resolvePromise) => { timer = setTimeout(() => resolvePromise(false), this.stopBudgetMs); }),
    ]);
    clearTimeout(timer);
    // A cancelled control's late reply must not clear its successor's confirmation gate.
    if (this.pendingSettingsApplication === application) this.pendingSettingsApplication = null;
    const confirmed = effective === true && this.settingsMatchesEffective(settings);
    return confirmed;
  }

  settingsMatchesEffective(settings) {
    return matchesEffectiveThreadSettings(this.effectiveSettings, settings);
  }

  // ==========================================================================
  // Reverse requests (interactions) — typed pass-through
  // ==========================================================================

  #nextInteractionToken() {
    this.interactionSequence += 1;
    return this.interactionSequence;
  }

  async #handleServerRequest(method, params, ctx) {
    if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
      'item/permissions/requestApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request'].includes(method)) {
      throw Object.assign(new Error(`unsupported server request: ${method}`), { code: -32601 });
    }
    // Verify the thread relation before surfacing: unknown threads are stored
    // as bounded metadata and verified with a short read-only query (D1).
    const threadId = params?.threadId;
    if (threadId && threadId !== this.rootThreadId && threadId !== this.desiredThreadId) {
      this.#recordThreadRelation(threadId);
      const verified = await this.#verifyThreadRelation(threadId);
      if (!verified) {
        // Cannot verify: refuse; never guess ownership or auto-accept (D1/D7).
        const err = new Error(`unverified thread relation for interaction: ${threadId}`);
        err.code = -32002;
        throw err;
      }
    }
    const requestParams = await this.#hydrateFileApprovalPreview(method, params);
    if (this.privacyIndex && (method.includes('requestUserInput') || method.includes('elicitation'))) {
      await this.privacyIndex.record({
        threadId,
        turnId: requestParams?.turnId ?? null,
        callId: requestParams?.callId ?? ctx.id,
        itemId: requestParams?.itemId ?? null,
        method,
        params: requestParams,
      });
    }
    if (this.client !== ctx.client || !ctx.client.alive || this.state === 'draining'
        || ctx.isPending && !ctx.isPending()) {
      return undefined;
    }
    if (method === 'item/commandExecution/requestApproval' && requestParams?.itemId
        && typeof requestParams.reason === 'string' && requestParams.reason.trim()) {
      const requestTurnId = requestParams.turnId ?? null;
      const item = this.#findItemSnapshot(threadId, requestParams.itemId, { turnId: requestTurnId });
      // The approval reason belongs to this native item, never to the preceding
      // commentary or an unrelated command in the same turn.
      if (!item || item.type === 'commandExecution' && (requestTurnId == null || item.turnId === requestTurnId)) {
        const operation = this.#bindOperationByTurn(threadId, requestParams.turnId);
        this.#rememberItemSnapshot(threadId, requestTurnId, { ...item,
          id: requestParams.itemId, type: 'commandExecution', approvalReason: requestParams.reason }, operation);
        if (operation && item?.command) {
          this.#emitItemMarkers(operation, this.#findItemSnapshot(threadId, requestParams.itemId, { turnId: requestTurnId }));
        }
      }
    }
    // Surface accumulated answer/reasoning text before a blocking interaction.
    // This is a non-terminal flush: the buffer stays open for further deltas.
    this.#flushPendingStreamText(threadId, requestParams?.turnId ?? null);
    const thread = threadId ? this.threads.get(threadId) : null;
    const interaction = {
      method,
      threadId,
      turnId: requestParams?.turnId ?? null,
      generation: this.runtimeGeneration,
      token: this.#nextInteractionToken(),
    };
    this.pendingInteractions.set(ctx.id, interaction);
    const event = this.#envelope({
      kind: 'interactionRequested',
      threadId: threadId ?? null,
      turnId: requestParams?.turnId ?? null,
      itemId: requestParams?.itemId ?? null,
      rootThreadId: thread?.rootThreadId ?? this.rootThreadId,
      payload: { method, params: requestParams, rpcId: ctx.id },
    });
    interactionEventMeta.set(event, {
      interaction,
      generation: interaction.generation,
      watermark: interaction.token,
    });
    this.emit('codex_event', event);
    // The reply is owned by the interaction registry (group 6/9); returning
    // undefined hands reply ownership to whoever consumes the event.
    return undefined;
  }

  #itemSnapshotKey(threadId, turnId, itemId) {
    return `${threadId ?? ''}:${turnId ?? ''}:${itemId ?? ''}`;
  }

  #resolveItemContext(threadId, turnId, itemId) {
    if (turnId != null) {
      return {
        effectiveTurnId: turnId,
        operation: this.#bindOperationByTurn(threadId, turnId),
        ambiguous: false,
      };
    }
    if (!itemId) {
      const active = [...this.operations.values()].filter((candidate) =>
        !candidate.settled && candidate.threadId === threadId);
      if (active.length > 1) {
        return { effectiveTurnId: null, operation: null, ambiguous: true };
      }
      return { effectiveTurnId: null, operation: active[0] ?? null, ambiguous: false };
    }
    const turns = new Map();
    for (const buffer of this.streamBuffers.values()) {
      if (buffer.threadId === threadId && buffer.itemId === itemId && buffer.turnId != null) {
        turns.set(buffer.turnId, buffer.operation ?? null);
      }
    }
    for (const item of this.itemSnapshots.values()) {
      if (item.threadId === threadId && item.id === itemId && item.turnId != null
          && !turns.has(item.turnId)) {
        turns.set(item.turnId, null);
      }
    }
    if (turns.size > 1) {
      return { effectiveTurnId: null, operation: null, ambiguous: true };
    }
    if (turns.size === 1) {
      const [effectiveTurnId, owner] = turns.entries().next().value;
      const operation = owner && !owner.settled
        ? owner
        : this.#bindOperationByTurn(threadId, effectiveTurnId);
      return { effectiveTurnId, operation, ambiguous: false };
    }
    const confirmed = [...this.operations.values()].filter((candidate) =>
      !candidate.settled && candidate.threadId === threadId && candidate.nativeTurnId != null);
    if (confirmed.length > 1) {
      return { effectiveTurnId: null, operation: null, ambiguous: true };
    }
    if (confirmed.length === 1) {
      return {
        effectiveTurnId: confirmed[0].nativeTurnId,
        operation: confirmed[0],
        ambiguous: false,
      };
    }
    const active = [...this.operations.values()].filter((candidate) =>
      !candidate.settled && candidate.threadId === threadId);
    if (active.length > 1) {
      return { effectiveTurnId: null, operation: null, ambiguous: true };
    }
    return { effectiveTurnId: null, operation: active[0] ?? null, ambiguous: false };
  }

  #findItemSnapshot(threadId, itemId, { turnId = null, type = null } = {}) {
    const exact = this.itemSnapshots.get(this.#itemSnapshotKey(threadId, turnId, itemId));
    if (exact && (!type || exact.type === type)) return exact;
    if (turnId != null) return null;
    const matches = [...this.itemSnapshots.values()].filter((item) =>
      item.threadId === threadId && item.id === itemId && (!type || item.type === type));
    const unbound = matches.find((item) => item.turnId == null);
    if (unbound) return unbound;
    return matches.length === 1 ? matches[0] : null;
  }

  #rememberItemSnapshot(threadId, turnId, item, owner = null) {
    if (!threadId || !item || typeof item !== 'object' || !item.id) {
      return;
    }
    const key = this.#itemSnapshotKey(threadId, turnId, item.id);
    item = this.privacyIndex?.redact(item, { threadId, turnId, itemId: item.id }) ?? item;
    const stored = this.itemSnapshots.get(key);
    const previousOwner = stored ? this.itemSnapshotOwners.get(stored) : null;
    const previous = stored ?? {};
    const snapshot = {
      ...previous,
      ...item,
      type: item.type ?? item.itemType ?? previous.type ?? previous.itemType,
      threadId,
      turnId: turnId ?? item.turnId ?? previous.turnId ?? null,
    };
    if (snapshot.type === 'reasoning') {
      // Native summary deltas can carry plaintext that is absent from the completed item.
      for (const field of ['summary', 'content']) {
        if (Array.isArray(item[field]) && item[field].length === 0 && Array.isArray(previous[field])
            && previous[field].some(entry => typeof entry === 'string' ? entry.length > 0
              : typeof entry?.text === 'string' && entry.text.length > 0)) {
          snapshot[field] = previous[field];
        }
      }
    }
    if (['agentMessage', 'agent_message'].includes(item.type ?? item.itemType ?? previous.type ?? previous.itemType)) {
      // Native versions use either text or content. A stale empty representation
      // must not shadow the newly received body, including authoritative empties.
      if (typeof item.text === 'string' && !Object.hasOwn(item, 'content')) delete snapshot.content;
      if ((Array.isArray(item.content) || typeof item.content === 'string')
          && !Object.hasOwn(item, 'text')) delete snapshot.text;
    }
    this.itemSnapshots.set(key, snapshot);
    const snapshotOwner = owner ?? previousOwner;
    if (snapshotOwner) this.itemSnapshotOwners.set(snapshot, snapshotOwner);
  }

  #fileChangePreview(item) {
    if (!item || typeof item !== 'object') {
      return null;
    }
    const changes = item.proposedChanges ?? item.proposed_changes
      ?? item.changes ?? item.fileChanges ?? item.files;
    if (Array.isArray(changes) && changes.length > 0) {
      return normalizeFileChanges(changes);
    }
    if (changes && typeof changes === 'object' && Object.keys(changes).length > 0) {
      return normalizeFileChanges(changes);
    }
    return null;
  }

  async #hydrateFileApprovalPreview(method, params) {
    if (method !== 'item/fileChange/requestApproval' || !params?.threadId || !params?.itemId) {
      return params;
    }
    const requestTurnId = params.turnId ?? null;
    let item = this.#findItemSnapshot(params.threadId, params.itemId, { turnId: requestTurnId });
    let preview = this.#fileChangePreview(item);
    if (!preview) {
      try {
        let cursor = null;
        const seen = new Set();
        const deadline = Date.now() + 2_000;
        do {
          const response = await this.client.request('thread/items/list', {
            threadId: params.threadId, turnId: params.turnId ?? null,
            cursor, limit: 100, sortDirection: 'desc',
          }, { timeoutMs: Math.max(1, deadline - Date.now()) });
          const entries = Array.isArray(response?.data) ? response.data : response?.items ?? [];
          item = entries.filter((entry) => !entry.turnId || !params.turnId || entry.turnId === params.turnId)
            .map((entry) => entry.item ?? entry).find((candidate) => candidate?.id === params.itemId) ?? null;
          cursor = response.nextCursor ?? null;
          if (cursor != null && seen.has(cursor)) break;
          seen.add(cursor);
        } while (!item && cursor != null && seen.size < 5 && Date.now() < deadline);
        this.#rememberItemSnapshot(params.threadId, requestTurnId, item,
          this.#bindOperationByTurn(params.threadId, requestTurnId));
        preview = this.#fileChangePreview(item);
      } catch {
        // A missing or unavailable preview must keep the approval deny-only.
        preview = null;
      }
    }
    return preview ? { ...params, proposedChanges: preview } : params;
  }

  async #verifyThreadRelation(threadId) {
    try {
      const client = this.client;
      const root = this.rootThreadId ?? this.desiredThreadId;
      if (!root || !client?.alive) return false;
      const deadline = Date.now() + 5000;
      const seen = new Set();
      const ancestry = [];
      let current = threadId;
      // A leaf read proves only its immediate parent, not the whole relation.
      while (current !== root) {
        if (!current || seen.has(current) || seen.size >= 32 || Date.now() >= deadline) return false;
        seen.add(current);
        const response = await client.request('thread/read', { threadId: current, includeTurns: false, excludeTurns: true },
          { timeoutMs: Math.max(1, deadline - Date.now()) });
        if (this.client !== client || !client.alive || this.state === 'draining') return false;
        const nativeThread = response?.thread;
        if (nativeThread?.id !== current || !nativeThread.parentThreadId) return false;
        ancestry.push(nativeThread);
        current = nativeThread.parentThreadId;
      }
      if (root !== (this.rootThreadId ?? this.desiredThreadId)) return false;
      for (const nativeThread of ancestry.reverse()) {
        const thread = this.#recordThreadRelation(nativeThread.id, nativeThread.parentThreadId);
        if (this.#rootOf(nativeThread.id) !== root) return false;
        thread.relationVerified = true;
        if (thread.state === 'unloaded') {
          thread.state = 'idle';
        }
        this.emit('codex_event', this.#envelope({ kind: 'threadRelationVerified', threadId: nativeThread.id,
          payload: { parentThreadId: thread.parentThreadId } }));
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Whether the native runtime is still waiting for an answer to {@code rpcId}. */
  hasPendingInteraction(rpcId) {
    return this.pendingInteractions.has(rpcId) && !!this.client?.alive;
  }

  /** Reply to a verified interaction (bypasses the FIFO entirely, D4). */
  respondInteraction(rpcId, result) {
    const interaction = this.pendingInteractions.get(rpcId);
    if (!interaction || !this.client?.alive) return false;
    if (interaction.method === ASYNC_QUESTION_METHOD) return this.#answerAsyncQuestion(rpcId, interaction, result);
    const validation = validateInteractionResult(interaction?.method, result);
    if (!validation.valid) {
      // Local validation leaves the native request pending for one corrected answer.
      return false;
    }
    this.client.replyServerRequest(rpcId, validation.result);
    this.pendingInteractions.delete(rpcId);
    this.#maybeRebuildAtIdleBoundary();
    return true;
  }

  /** Typed error reply for a verified interaction. */
  respondInteractionError(rpcId, code, message) {
    if (!this.pendingInteractions.has(rpcId) || !this.client?.alive) return false;
    const interaction = this.pendingInteractions.get(rpcId);
    if (interaction.method === ASYNC_QUESTION_METHOD) {
      this.#cancelAsyncQuestion(rpcId, interaction);
      return true;
    }
    this.client?.replyServerError(rpcId, code, message);
    this.pendingInteractions.delete(rpcId);
    this.#maybeRebuildAtIdleBoundary();
    return true;
  }

  #publishAsyncQuestions(threadId, turnId, item) {
    const questions = normalizeAsyncQuestions(item);
    if (!item?.id || questions.length === 0) return;
    const id = `async-question:${this.runtimeGeneration}:${threadId}:${turnId}:${item.id}`;
    if (this.seenAsyncQuestions.has(id)) return;
    this.seenAsyncQuestions.add(id);
    if (this.seenAsyncQuestions.size > 512) this.seenAsyncQuestions.delete(this.seenAsyncQuestions.values().next().value);
    // Keep unanswered question state bounded independently of transcript size.
    const pending = [...this.pendingInteractions].filter(([, value]) => value.method === ASYNC_QUESTION_METHOD);
    if (pending.length >= 32) this.#resolveAsyncQuestion(...pending[0]);
    const operation = [...this.operations.values()].find(candidate => !candidate.settled
      && candidate.threadId === threadId && candidate.nativeTurnId === turnId);
    const interaction = { method: ASYNC_QUESTION_METHOD, threadId, turnId, itemId: item.id,
      questions, generation: this.runtimeGeneration, clientOperationId: operation?.clientOperationId ?? null,
      token: this.#nextInteractionToken() };
    this.pendingInteractions.set(id, interaction);
    const event = this.#envelope({ kind: 'interactionRequested', threadId, turnId, itemId: item.id,
      payload: { rpcId: id, method: ASYNC_QUESTION_METHOD,
        params: { threadId, turnId, itemId: item.id, questions, isBlocking: false } } });
    interactionEventMeta.set(event, {
      interaction,
      generation: interaction.generation,
      watermark: interaction.token,
    });
    this.emit('codex_event', event);
  }

  #resolveAsyncQuestion(id, interaction) {
    if (this.pendingInteractions.get(id) !== interaction) return;
    this.pendingInteractions.delete(id);
    const event = this.#envelope({ kind: 'interactionResolved', threadId: interaction.threadId,
      turnId: interaction.turnId, itemId: interaction.itemId, payload: { rpcId: id, method: interaction.method } });
    interactionEventMeta.set(event, {
      interaction: null,
      generation: interaction.generation ?? this.runtimeGeneration,
      watermark: this.interactionSequence,
    });
    this.emit('codex_event', event);
  }

  #cancelAsyncQuestion(id, interaction) {
    if (this.pendingInteractions.get(id) !== interaction) return;
    this.#resolveAsyncQuestion(id, interaction);
    // A typed error (thread release, expiry) retires the question for good, so the agent
    // must not keep waiting for it. Cancel only that tracked turn; an older completed
    // question must never stop a newer send.
    const operation = this.operations.get(interaction.clientOperationId);
    if (operation && !operation.settled && !operation.cancelRequested
        && operation.threadId === interaction.threadId && operation.nativeTurnId === interaction.turnId) {
      this.stopOperation(operation.clientOperationId);
    }
  }

  #closeAsyncQuestions(threadId, turnId) {
    for (const [id, interaction] of this.pendingInteractions) {
      if (interaction.method === ASYNC_QUESTION_METHOD && interaction.threadId === threadId
          && interaction.turnId === turnId) this.#resolveAsyncQuestion(id, interaction);
    }
  }

  /**
   * Whether a queued message can be injected into the active native turn.
   * Shared by the capability probe and the dispatch gate so the webview never
   * renders a steer button that the daemon would immediately refuse.
   */
  canSteerActiveTurn({ threadId, turnId } = {}) {
    const operation = this.activeOperationId ? this.operations.get(this.activeOperationId) : null;
    if (!operation || operation.settled || operation.cancelRequested || !this.client?.alive) return false;
    // A compaction or review turn binds a native turn id too, but the runtime
    // refuses a steer into it; reporting support for one would only render a
    // button the daemon immediately rejects.
    if (operation.kind !== 'send') return false;
    if (threadId && operation.threadId !== threadId) return false;
    if (turnId && operation.nativeTurnId !== turnId) return false;
    return !!operation.nativeTurnId;
  }

  /**
   * Inject a queued message into the active native turn. Unlike the session
   * FIFO, a steer must reach the app-server while the current operation is
   * still running; a stale expectedTurnId must be refused so a late click
   * cannot rewrite a later turn.
   *
   * The webview attempt id is the receipt key, so it is stored verbatim as
   * `steerUuid`; this provider has no CLI UUID to substitute.
   *
   * @returns {{steerUuid: string, threadId: string, turnId: string}|null}
   */
  async steerActiveTurn({ threadId, turnId, text, attachments = [], steerUuid, sessionId, skills = [] }) {
    if (!threadId || !turnId || !steerUuid || (sessionId && sessionId !== threadId)
        || !this.canSteerActiveTurn({ threadId, turnId })) return null;
    const operation = this.operations.get(this.activeOperationId);
    const input = [];
    const content = typeof text === 'string' ? text.trim() : '';
    if (content) input.push({ type: 'text', text: content });
    // Skills only load their instructions on turn/start. Never silently send a subset.
    if (!Array.isArray(skills) || skills.length || !Array.isArray(attachments)) return null;
    for (const attachment of attachments) {
      if (typeof attachment?.path !== 'string' || !attachment.path.trim()) return null;
      input.push({ type: 'localImage', path: attachment.path });
    }
    if (!input.length) return null;
    // Codex echoes clientUserMessageId on the native user item.
    const key = `${threadId}:${turnId}`;
    const steers = this.activeSteers.get(key) ?? [];
    const accepted = { steerUuid, threadId, turnId };
    if (steers.some(steer => steer.steerUuid === steerUuid)) return accepted;
    const attempt = {
      ...accepted, key, clientOperationId: operation.clientOperationId,
      replyPending: true, turnEnded: false, settled: false,
    };
    steers.push(attempt);
    this.activeSteers.set(key, steers);
    try {
      const response = await this.client.request('turn/steer', {
        threadId, expectedTurnId: turnId, input, clientUserMessageId: steerUuid,
      }, { timeoutMs: this.asyncQuestionSteerTimeoutMs });
      // A scoped native item wins even if the reply later contradicts it.
      if (!attempt.settled && response?.turnId && response.turnId !== turnId) {
        throw new ClassifiedError('DELIVERY_UNCONFIRMED', 'Codex acknowledged a different turn');
      }
    } catch (error) {
      if (attempt.settled) return accepted;
      if (error?.code === 'RPC_ERROR' || error?.phase === 'notWritten') {
        this.#removeSteerAttempt(attempt);
      }
      throw error;
    } finally {
      attempt.replyPending = false;
      if (attempt.turnEnded && !attempt.settled) this.#finalizeSteerReceipt(attempt);
      if (attempt.recorded) await attempt.recorded;
    }
    return accepted;
  }

  // Only a native user item proves insertion. An acknowledgement merely
  // means Codex accepted the request and may still discard it on interrupt.
  #finalizeSteerReceipt(steer, delivered = false) {
    if (steer.settled) return;
    steer.settled = true;
    if (steer.turnEnded) this.#removeSteerAttempt(steer);
    if (delivered) steer.recorded = recordCodexSteer(steer);
    const payload = Object.freeze(delivered
      ? { steerId: steer.steerUuid, status: 'folded', atResult: false }
      : { steerId: steer.steerUuid, status: 'undelivered', atResult: false, reason: 'delivery_unknown' });
    steer.terminalReceipt = payload;
    this.emit('codex_event', this.#envelope({
      kind: 'steerResult',
      threadId: steer.threadId,
      turnId: steer.turnId,
      clientOperationId: steer.clientOperationId,
      sessionId: steer.threadId,
      payload,
    }));
  }

  #removeSteerAttempt(attempt) {
    attempt.settled = true;
    const map = attempt.turnEnded ? this.pendingSteerReceipts : this.activeSteers;
    const steers = map.get(attempt.key);
    if (!steers) return;
    const index = steers.indexOf(attempt);
    if (index !== -1) steers.splice(index, 1);
    if (!steers.length) map.delete(attempt.key);
  }

  async #answerAsyncQuestion(id, interaction, result) {
    const answer = asyncQuestionAnswer(interaction.questions, result, interaction.itemId);
    if (answer === null || interaction.answering) return false;
    // An empty answer set closes the dialog. The agent is told so it stops waiting;
    // its turn may still be doing other work, so it is never interrupted.
    const dismissed = answer === '';
    const text = dismissed ? asyncQuestionDismissal(interaction.questions, interaction.itemId) : answer;
    interaction.answering = true;
    try {
      // Steer only the operation that published the question; a later turn may reuse its native id.
      const owner = this.operations.get(interaction.clientOperationId);
      const active = owner && !owner.settled && !owner.cancelRequested
        && owner.threadId === interaction.threadId && owner.nativeTurnId === interaction.turnId;
      if (active) {
        try {
          await this.client.request('turn/steer', { threadId: interaction.threadId,
            expectedTurnId: interaction.turnId, input: [{ type: 'text', text }] },
          { timeoutMs: this.asyncQuestionSteerTimeoutMs });
          // Codex accepted the answer, even if the turn ended while it was in flight.
          this.#resolveAsyncQuestion(id, interaction);
          return { replied: true };
        } catch (error) {
          if (dismissed) {
            // Closing the question is what the user asked for. A turn that definitively refused
            // the notice may still wait for an answer, so it is stopped instead (a notice that
            // timed out may still land and leaves the turn running).
            if (error?.code === 'RPC_ERROR') this.#cancelAsyncQuestion(id, interaction);
            else this.#resolveAsyncQuestion(id, interaction);
            return { replied: true };
          }
          if (error?.code === 'RPC_TIMEOUT' && error.phase !== 'notWritten') {
            // A written steer may still be accepted. Retire the question so the page
            // cannot ask again and steer a second, possibly different, answer.
            this.#resolveAsyncQuestion(id, interaction);
            throw new ClassifiedError('DELIVERY_UNCONFIRMED',
              'Codex did not confirm the answer in time; it may still take effect');
          }
          // Only a definitive rejection after a terminal can start a new turn.
          if (error?.code !== 'RPC_ERROR' || !this.completedTurns.has(`${interaction.threadId}:${interaction.turnId}`)) throw error;
        }
      }
      const current = this.pendingInteractions.get(id) === interaction
        && this.runtimeGeneration === interaction.generation && this.client?.alive;
      if (!current && !dismissed) return false;
      this.#resolveAsyncQuestion(id, interaction);
      return dismissed ? { replied: true } : { replied: true, followUp: { threadId: interaction.threadId, text } };
    } finally {
      interaction.answering = false;
    }
  }

  // ==========================================================================
  // Public entry points
  // ==========================================================================

  /**
   * Connect (or reuse) the runtime and ensure the given thread is loaded.
   * Never starts a turn.
   */
  async preconnect({ threadId = null, launchOptions = null } = {}) {
    if (launchOptions && this.launchOptions !== launchOptions) {
      this.launchOptions = launchOptions;
    }
    await this.ensureRuntime();
    if (threadId) {
      this.desiredThreadId = threadId;
      this.#recordThreadRelation(threadId);
      if (!this.rootThreadId) {
        this.rootThreadId = threadId;
      }
      if (!this.#isThreadLoaded(threadId)) {
        await this.#resumeThread(threadId);
      }
    }
    return { runtimeGeneration: this.runtimeGeneration, state: this.state };
  }

  /**
   * Execute a read-only native app-server request without occupying the
   * send/compact/review FIFO. The caller chooses a protocol method from the
   * app-server read-only surface and receives the unmodified response.
   */
  async readOnly(method, params = {}) {
    const allowed = new Set([
      'thread/list', 'thread/read', 'thread/turns/list', 'thread/items/list',
      'model/list', 'skills/list', 'mcpServerStatus/list', 'config/mcpServer/reload',
    ]);
    if (!allowed.has(method)) {
      throw new ClassifiedError('UNSUPPORTED', `unsupported Codex read-only method: ${method}`);
    }
    if (method === 'thread/read' && params.includeTurns !== true && params.excludeTurns === undefined) {
      // New paginated CLIs require an explicit metadata-only read. Older CLIs
      // still use includeTurns; retain it until full native reads are retired.
      params = { ...params, includeTurns: false, excludeTurns: true };
    }
    await this.ensureRuntime();
    const response = await this.client.request(method, params, { timeoutMs: 30_000 });
    if (this.privacyIndex?.load) await this.privacyIndex.load();
    return method.startsWith('thread/') ? this.#redactNativeProjection(response, params) : response;
  }

  /** Save a name on the owned native root without opening or resuming another writer. */
  async setThreadName(threadId, name) {
    if (!this.client?.alive || !threadId || threadId !== this.rootThreadId) {
      throw new ClassifiedError('STALE_THREAD', 'The Codex thread is no longer active');
    }
    const client = this.client;
    await client.request('thread/name/set', { threadId, name }, { timeoutMs: 15_000 });
    if (this.client === client && this.rootThreadId === threadId) {
      const thread = this.threads.get(threadId);
      if (thread) thread.name = name;
      this.emit('codex_event', this.#envelope({ kind: 'threadNameUpdated', threadId,
        payload: { threadName: name } }));
    }
    return true;
  }

  #redactNativeProjection(value, inheritedIdentity = {}) {
    if (!this.privacyIndex || !value || typeof value !== 'object') {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((entry) => this.#redactNativeProjection(entry, inheritedIdentity));
    }
    const identity = {
      ...inheritedIdentity,
      threadId: value.threadId ?? value.thread_id ?? inheritedIdentity.threadId ?? null,
      turnId: value.turnId ?? value.turn_id ?? inheritedIdentity.turnId ?? null,
      itemId: value.itemId ?? value.item_id ?? value.id ?? inheritedIdentity.itemId ?? null,
      callId: value.callId ?? value.call_id ?? inheritedIdentity.callId ?? null,
    };
    return this.privacyIndex.redact(value, identity);
  }

  /**
   * Send a user message. `input` uses native UserInput items; settings and
   * `additionalContext` are frozen at enqueue time (D8). Resolves at the
   * native terminal exactly once.
   */
  async send({ threadId = null, input = [], additionalContext = undefined, clientMessageId = null, settings = undefined }) {
    const operation = this.enqueueOperation({
      kind: 'send',
      threadId,
      clientMessageId,
      settings,
      markerPayload: { input, additionalContext },
    });
    return await operation.promise;
  }

  /** Manual compact (D9): FIFO-queued, native operation, no model prompt. */
  async compact({ threadId = null, settings = undefined } = {}) {
    const targetThreadId = threadId ?? this.rootThreadId;
    if (!targetThreadId) {
      throw new ClassifiedError('NO_THREAD', 'Start a Codex conversation before compacting it');
    }
    const operation = this.enqueueOperation({ kind: 'compact', threadId: targetThreadId, settings });
    return await operation.promise;
  }

  /** Native inline review of uncommitted changes (D9). */
  async review({ threadId = null, settings = undefined } = {}) {
    const targetThreadId = threadId ?? this.rootThreadId;
    if (!targetThreadId) {
      throw new ClassifiedError('NO_THREAD', 'Start a Codex conversation before reviewing it');
    }
    const operation = this.enqueueOperation({ kind: 'review', threadId: targetThreadId, settings });
    return await operation.promise;
  }

  /** Refuse deletion while any work still belongs to this channel runtime. */
  assertIdleForRelease() {
    if (!this.canChangeRoute() || [...this.operations.values()].some(operation => !operation.settled)) {
      throw new ClassifiedError('SESSION_RUNNING', 'Codex session has pending work and cannot be deleted');
    }
  }

  /** Release the relation set after native exit; deletion may require an idle owner. */
  async releaseThread(threadId = null, { onlyIfIdle = false } = {}) {
    if (onlyIfIdle) {
      this.assertIdleForRelease();
      // Set before yielding: a concurrent send must never revive this retiring owner.
      this.idleReleaseInProgress = true;
    }
    const target = threadId ?? this.rootThreadId;
    this.#setState('draining');
    try {
      for (const [rpcId, interaction] of [...this.pendingInteractions.entries()]) {
        const root = interaction.threadId ? this.#rootOf(interaction.threadId) : null;
        if (!target || interaction.threadId === target || root === target) {
          this.respondInteractionError(rpcId, -32001, 'Codex thread was released');
        }
      }
      for (const operation of [...this.operations.values()]) {
        const root = operation.threadId ? this.#rootOf(operation.threadId) : null;
        if (!target || root === target || operation.threadId === target) {
          if (!operation.settled) {
            this.stopOperation(operation.clientOperationId);
          }
        }
      }
      const draining = [...this.operations.values()].filter((operation) => !target
        || operation.threadId === target || this.#rootOf(operation.threadId) === target);
      await Promise.all(draining.map((operation) => operation.promise));
      for (const thread of [...this.threads.values()]) {
        if (!target || thread.threadId === target || this.#rootOf(thread.threadId) === target) {
          thread.state = 'unloaded';
        }
      }
      if (this.rootThreadId === target) {
        this.rootThreadId = null;
      }
      if (this.desiredThreadId === target) {
        this.desiredThreadId = null;
      }
      this.planItems.clear();
      this.itemSnapshots.clear();
      this.#clearAllStreamBuffers();
    } finally {
      await this.resetRuntime({ reason: 'thread-released' });
      // resetRuntime always ends with the client detached, so the runtime is
      // stopped here; the next operation cold-starts it on demand.
      this.#setState('stopped');
    }
    return { released: target };
  }

  /**
   * Tear the runtime down: drain operations, close the child, confirm exit.
   */
  async resetRuntime({ reason = 'reset', failure = null, rebuild = null, dispose = false } = {}) {
    if (dispose) {
      // A shared reset only captured operations present when it began. Retire
      // before cancelling late arrivals so settlement cannot dispatch a sibling.
      this.retired = true;
      this.pendingRebuild = false;
      for (const operation of [...this.queue]) this.stopOperation(operation.clientOperationId);
    }
    // A release can join a route change while the previous child is exiting.
    // Share the shutdown, but cancel the scheduled restart in that case.
    this.pendingRuntimeRestart = rebuild;
    if (this.runtimeResetPromise) return this.runtimeResetPromise;
    // Bypassing controls can share one retiring writer; only its owner may detach it.
    const resetting = this.#retireRuntime({ reason, failure });
    this.runtimeResetPromise = resetting;
    try {
      await resetting;
    } finally {
      if (this.runtimeResetPromise === resetting) this.runtimeResetPromise = null;
      this.#drainQueue();
    }
  }

  async #retireRuntime({ reason, failure }) {
    this.#setState('draining');
    const retiringOperations = [...this.operations.values()];
    for (const operation of retiringOperations) {
      if (!operation.settled && !failure) {
        this.stopOperation(operation.clientOperationId);
      }
    }
    const client = this.client;
    if (client) {
      client.close();
      await client.waitForExit();
    }
    for (const operation of retiringOperations) {
      this.#settleOperation(operation, { outcome: operation.cancelRequested ? 'cancelled' : 'failed',
        error: failure ?? `runtime reset: ${reason}` });
    }
    this.queue = this.queue.filter((operation) => !operation.settled);
    this.pendingInteractions.clear();
    this.activeSteers.clear();
    this.pendingSteerReceipts.clear();
    this.pendingSettingsApplication?.resolve(false);
    this.pendingSettingsApplication = null;
    this.effectiveSettings = null;
    this.client = null;
    this.threadTokenTotals.clear();
    this.threadResumes.clear();
    // The new child owns no loaded threads; ids survive for cold resume.
    for (const thread of this.threads.values()) {
      thread.state = 'unloaded';
    }
    this.itemSnapshots.clear();
    this.#clearAllStreamBuffers();
    this.planItems.clear();
    this.busy = false;
    this.activeOperationId = null;
    this.bootstrapInFlight = false;
    this.#setState('stopped');
    this.emit('codex_event', this.#envelope({ kind: 'runtimeReset', payload: { reason } }));
  }

  /** Snapshot for daemon runtime status. */
  snapshot() {
    return {
      state: this.state,
      runtimeGeneration: this.runtimeGeneration,
      runtimePid: this.client?.child?.pid > 0 ? this.client.child.pid : null,
      rootThreadId: this.rootThreadId,
      busy: this.busy,
      activeOperationId: this.activeOperationId,
      queueLength: this.queue.length,
      threads: [...this.threads.values()].map((thread) => ({
        threadId: thread.threadId,
        parentThreadId: thread.parentThreadId,
        rootThreadId: thread.rootThreadId,
        state: thread.state,
        relationVerified: thread.relationVerified,
      })),
      settingsRevision: this.settingsRevision,
      effectiveSettings: this.effectiveSettings,
      planItems: [...this.planItems.values()].map((item) => ({ ...item })),
    };
  }
}

function summarizeNotification(params) {
  try {
    const json = JSON.stringify(params ?? {});
    return json.length > 200 ? `${json.slice(0, 200)}…` : json;
  } catch {
    return '(unserializable)';
  }
}

function usageTier(...sources) {
  for (const source of sources) {
    const tier = source?.serviceTier !== undefined ? source.serviceTier : source?.service_tier;
    if (tier === null) return 'default';
    if (tier === 'priority') return 'fast';
    if (typeof tier === 'string' && tier) return tier;
  }
}

function normalizeUsage(usage, previous) {
  if (!usage || typeof usage !== 'object') {
    return {};
  }
  const input = usage.input_tokens ?? usage.inputTokens ?? previous?.input_tokens ?? 0;
  // A completion may only correct the output. Keep the known cache split for the same prompt.
  const prior = input === previous?.input_tokens ? previous : null;
  const read = usage.cache_read_input_tokens ?? usage.cacheReadInputTokens
    ?? usage.cached_input_tokens ?? usage.cachedInputTokens ?? prior?.cache_read_input_tokens ?? 0;
  return {
    input_tokens: input,
    output_tokens: usage.output_tokens ?? usage.outputTokens ?? previous?.output_tokens ?? 0,
    cached_input_tokens: read,
    cache_write_input_tokens: usage.cache_write_input_tokens ?? usage.cacheWriteInputTokens
      ?? usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens ?? prior?.cache_write_input_tokens ?? 0,
    cache_read_input_tokens: read,
  };
}

function addUsage(previous, last) {
  return Object.fromEntries(Object.entries(last).map(([key, value]) => [key,
    (previous?.[key] ?? 0) + value,
  ]));
}

function subtractUsage(total, baseline) {
  return Object.fromEntries(Object.entries(total).map(([key, value]) => [key,
    Math.max(0, value - (baseline?.[key] ?? 0)),
  ]));
}

/** Normalize native file changes while preserving add/delete/rename semantics. */
function normalizeFileChanges(changes) {
  if (Array.isArray(changes)) {
    return changes.map((change) => ({ ...change }));
  }
  if (!changes || typeof changes !== 'object') {
    return [];
  }
  return Object.entries(changes).map(([path, change]) => ({
    ...(change && typeof change === 'object' ? change : { diff: change }),
    path: change?.path ?? path,
  }));
}

function validateInteractionResult(method, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { valid: false, error: 'interaction result must be an object' };
  }
  if (!method) {
    return { valid: true, result };
  }
  if (method === 'item/tool/requestUserInput') {
    const answers = result.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      return { valid: false, error: 'user input response requires an answers object' };
    }
    if (!Object.values(answers).every((answer) => answer && typeof answer === 'object'
        && Array.isArray(answer.answers) && answer.answers.every((value) => typeof value === 'string'))) {
      return { valid: false, error: 'each user input answer requires a string array' };
    }
    return { valid: true, result: { answers } };
  }
  if (method === 'mcpServer/elicitation/request') {
    if (!['accept', 'decline', 'cancel'].includes(result.action)) {
      return { valid: false, error: 'elicitation action must be accept, decline, or cancel' };
    }
    if (result.action !== 'accept' && result.content !== undefined && result.content !== null) {
      return { valid: false, error: 'declined elicitation cannot include content' };
    }
    if (result.action === 'accept' && result.content !== undefined && result.content !== null
        && (typeof result.content !== 'object' || Array.isArray(result.content))) {
      return { valid: false, error: 'accepted elicitation content must be an object or null' };
    }
    if (result._meta !== undefined && result._meta !== null
        && (typeof result._meta !== 'object' || Array.isArray(result._meta))) {
      return { valid: false, error: 'elicitation _meta must be an object or null' };
    }
    const response = { action: result.action };
    if (result.content !== undefined) response.content = result.content;
    if (result._meta !== undefined) response._meta = result._meta;
    return { valid: true, result: response };
  }
  if (method === 'item/commandExecution/requestApproval'
      || method === 'item/fileChange/requestApproval') {
    const decision = result.decision;
    const allowed = ['accept', 'acceptForSession', 'decline', 'cancel'];
    if (allowed.includes(decision)) {
      return { valid: true, result: { decision } };
    }
    if (method.includes('commandExecution') && decision && typeof decision === 'object'
        && !Array.isArray(decision)) {
      const amendment = decision.acceptWithExecpolicyAmendment;
      if (amendment && typeof amendment === 'object' && !Array.isArray(amendment)
          && Array.isArray(amendment.execpolicy_amendment)
          && amendment.execpolicy_amendment.every((entry) => typeof entry === 'string')) {
        return { valid: true, result: { decision: {
          acceptWithExecpolicyAmendment: {
            execpolicy_amendment: [...amendment.execpolicy_amendment],
          },
        } } };
      }
      const network = decision.applyNetworkPolicyAmendment;
      const rule = network?.network_policy_amendment;
      if (network && typeof network === 'object' && rule && typeof rule === 'object'
          && !Array.isArray(rule) && typeof rule.host === 'string'
          && (rule.action === 'allow' || rule.action === 'deny')) {
        return { valid: true, result: { decision: {
          applyNetworkPolicyAmendment: {
            network_policy_amendment: {
              host: rule.host,
              action: rule.action,
            },
          },
        } } };
      }
    }
    if (!allowed.includes(decision)) {
      return { valid: false, error: 'approval decision is unsupported' };
    }
  }
  if (method === 'item/permissions/requestApproval') {
    if (!result.permissions || typeof result.permissions !== 'object'
        || Array.isArray(result.permissions)) {
      return { valid: false, error: 'permission approval requires a permissions profile' };
    }
    if (result.scope !== undefined && result.scope !== 'turn' && result.scope !== 'session') {
      return { valid: false, error: 'permission approval scope must be turn or session' };
    }
    return {
      valid: true,
      result: {
        permissions: result.permissions,
        ...(result.scope ? { scope: result.scope } : {}),
      },
    };
  }
  return { valid: true, result };
}
