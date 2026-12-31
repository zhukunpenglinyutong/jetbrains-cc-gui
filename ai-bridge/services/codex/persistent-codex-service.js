import favoritesService from '../favorites-service.cjs';
import { AsyncResource } from 'node:async_hooks';
import { applyCodexFavorites, readFavoriteCodexThreads } from './codex-history-metadata.js';
import { filterAvailableCodexThreads } from './codex-history-availability.js';
import { buildSessionCodexConfig, resolveSessionCodexModel } from '../../config/session-supplier.js';
import { loadCodemossConfig } from '../../config/api-config.js';
/**
 * Persistent Codex runtime service (daemon mode).
 *
 * Owns one {@link CodexAppServerService} per chat host (session key =
 * channelId + sessionEpoch) and adapts it to the daemon command surface (design D4):
 *
 *  - long operations (codex.send / compact / review): session FIFO inside the
 *    service; the daemon commandQueue wraps the whole call and the request
 *    stays active until the native terminal;
 *  - control operations (codex.respondInteraction / abortTurn /
 *    updateSettings): BYPASS the daemon command queue — a reply must reach
 *    the peer while a send is still pending (R1);
 *  - read-only operations (listThreads / listModels / ...): independent
 *    control path, never occupy the send FIFO;
 *  - lifecycle (releaseThread / resetRuntime / shutdown): drain before close.
 *
 * codex_event envelopes are written through the daemon's process-level writer
 * (with _originalStdoutWrite as the non-daemon fallback) so they never get
 * wrapped with whatever activeRequestId happens to be current (D4: background
 * notifications must not impersonate the active request). Legacy markers go
 * through console.log so the daemon wraps them into the active request envelope
 * on purpose.
 */

import { ClassifiedError, CodexAppServerClient } from './codex-appserver-client.js';
import { CodexAppServerService, getCodexInteractionMeta } from './codex-appserver-service.js';
import { resolveCodexCli } from './codex-cli-resolver.js';
import {
  buildCodexNativeRuntime,
  computeCodexRuntimeFingerprint,
} from './codex-native-runtime-config.js';
import { getCodemossDir } from '../../utils/path-utils.js';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import { CodexPrivacyIndex } from './codex-privacy-index.js';
import { readNativeHistoryPage } from './codex-native-history.js';
import { createNativeHistoryCounter } from './codex-history-message-count.js';
import { projectThreadFileChanges, readCodexSessionEdits } from './codex-session-edits.js';
import { readNativeSubagent } from './codex-native-subagents.js';
import { isGuardianReviewThread } from './codex-thread-visibility.js';
import { settleCodexSessionTitle, readCodexCustomTitles, applyCodexCustomTitles } from './codex-session-title.js';
import { generateCodexText } from './codex-text-service.js';
import { prepareCodexRuntimeEnvironment } from './codex-native-runtime-env.js';
import { mergeCachedOfficialModels, readCodexModelsCache } from './models-service.js';
import { deliverProcessEvent } from '../../utils/daemon-process-events.js';

export { projectThreadFileChanges };

// =============================================================================
// State
// =============================================================================

/** sessionKey → {service, launchOptions, fingerprint, createdAt} */
const sessionServices = new Map();
const nativeHistoryCounters = new WeakMap();
/** Services retired by a thread release: never cold-started again, only collected. */
const retiredSessionServices = new WeakSet();

/**
 * Pristine base environment for codex runtime construction, captured once
 * after daemon startup env injection. processRequest applies request-scoped
 * `params.env` to the global process.env for the duration of a request; a
 * session service created concurrently with such a request (queue-bypassing
 * settings/catalog calls) must not bake those — possibly credential-bearing —
 * values into the codex child environment for the session's lifetime.
 */
let pristineBaseEnv = null;

/** Freeze the daemon's true base environment (call once after startup env setup). */
export function setCodexPristineBaseEnv(env) {
  pristineBaseEnv = Object.freeze({ ...(env ?? {}) });
}

/**
 * The frozen base environment, or the live one before startup completes.
 * CLI resolution must use this instead of process.env: request handlers apply
 * params.env to process.env, and an injected CODEX_BIN/CODEX_PATH/CODEX_CLI_PATH
 * would otherwise redirect the app-server child to an attacker binary.
 */
export function getCodexPristineBaseEnv() {
  return pristineBaseEnv ?? process.env;
}

function sessionKeyOf(stdinData) {
  const channelId = String(stdinData?.channelId ?? stdinData?.sessionId ?? 'default').trim();
  const epoch = String(stdinData?.sessionEpoch ?? '').trim();
  return `${channelId}::${epoch}`;
}

export { sessionKeyOf as codexSessionKey };

function isInteractionEvent(obj) {
  return obj?.type === 'daemon' && obj.event === 'codex_event'
    && (obj.kind === 'interactionRequested' || obj.kind === 'interactionResolved');
}

function interactionDedupeKey(obj, meta = null) {
  const rpcId = obj?.payload?.rpcId ?? obj?.payload?.requestId;
  if (rpcId == null) return null;
  const normalizedRpcId = typeof rpcId === 'object' ? JSON.stringify(rpcId) : String(rpcId);
  const identity = meta?.interaction?.token != null
    ? `t${meta.interaction.token}`
    : Number.isFinite(meta?.watermark) ? `w${meta.watermark}` : '';
  return [
    'codex_interaction',
    obj.channelId ?? '',
    obj.sessionEpoch ?? '',
    obj.runtimeGeneration ?? '',
    obj.kind,
    normalizedRpcId,
    identity,
  ].join('\u0000');
}

function logInteractionDeliveryFailure(event, reason) {
  const rpcId = event?.payload?.rpcId ?? event?.payload?.requestId;
  const label = event?.kind === 'interactionResolved' ? 'resolution' : 'request';
  const message = `[CODEX-SERVER] Failed to deliver Codex interaction ${label}`
    + ` rpcId=${rpcId ?? '(none)'} reason=${reason || 'unknown'}`
    + ` channelId=${event?.channelId ?? '(none)'}\n`;
  try {
    const write = process.stderr._originalStderrWrite;
    if (typeof write === 'function') {
      write.call(process.stderr, message, 'utf8');
      return;
    }
  } catch {
    // Fall through to the diagnostic console below.
  }
  console.error(message.trimEnd());
}

function logLifecycleDeliveryFailure(event, reason) {
  const kind = event?.kind || 'unknown';
  const operationId = event?.clientOperationId ?? '(none)';
  const message = `[CODEX-SERVER] Failed to deliver Codex ${kind}`
    + ` clientOperationId=${operationId} reason=${reason || 'unknown'}`
    + ` channelId=${event?.channelId ?? '(none)'}\n`;
  try {
    const write = process.stderr._originalStderrWrite;
    if (typeof write === 'function') {
      write.call(process.stderr, message, 'utf8');
      return;
    }
  } catch {
    // Fall through to the diagnostic console below.
  }
  console.error(message.trimEnd());
}

function interactionChannelMatches(service, event) {
  if (!service) return false;
  if (event?.channelId != null && service.channelId !== event.channelId) return false;
  if (event?.sessionEpoch != null && service.sessionEpoch !== event.sessionEpoch) return false;
  return true;
}

function interactionRequestedIsCurrent(service, event, meta, rpcId) {
  if (!service || rpcId == null || !meta?.interaction) return false;
  if (!interactionChannelMatches(service, event)) return false;
  if (service.runtimeGeneration !== meta.generation) return false;
  if (typeof service.state === 'string'
      && ['draining', 'stopped', 'failed'].includes(service.state)) return false;
  return service.pendingInteractions?.get(rpcId) === meta.interaction && !!service.client?.alive;
}

function interactionResolvedIsCurrent(service, event, meta, rpcId) {
  if (!service || !interactionChannelMatches(service, event)) return false;
  const current = rpcId == null ? null : service.pendingInteractions?.get(rpcId) ?? null;
  if (!current) return true;
  const generation = meta?.generation ?? event?.runtimeGeneration;
  if (generation != null && current.generation != null && current.generation !== generation) return true;
  const watermark = Number.isFinite(meta?.watermark) ? meta.watermark : null;
  if (watermark != null && Number.isFinite(current.token) && current.token > watermark) return false;
  return true;
}

function buildInteractionContext(service, event) {
  const meta = getCodexInteractionMeta(event);
  const rpcId = event?.payload?.rpcId ?? event?.payload?.requestId;
  const original = meta?.interaction
    ?? (event?.kind === 'interactionRequested' && rpcId != null
      ? service.pendingInteractions?.get(rpcId) ?? null
      : null);
  const generation = meta?.generation ?? event?.runtimeGeneration ?? service.runtimeGeneration;
  const watermark = Number.isFinite(meta?.watermark) ? meta.watermark : service.interactionSequence;
  return { rpcId, meta: { interaction: original, generation, watermark } };
}

function interactionDropOwned(service, event, meta, rpcId) {
  if (!service || rpcId == null) return false;
  if (!interactionChannelMatches(service, event)) return false;
  if (event?.kind === 'interactionRequested') {
    return interactionRequestedIsCurrent(service, event, meta, rpcId);
  }
  if (event?.kind !== 'interactionResolved') return false;
  if (!interactionResolvedIsCurrent(service, event, meta, rpcId)) return false;
  const current = service.pendingInteractions?.get(rpcId) ?? null;
  if (!current) return false;
  const generation = meta?.generation ?? event?.runtimeGeneration;
  if (generation != null && current.generation != null && current.generation !== generation) return false;
  const watermark = Number.isFinite(meta?.watermark) ? meta.watermark : null;
  if (watermark != null && Number.isFinite(current.token) && current.token > watermark) return false;
  return true;
}

function handleUndeliverableInteraction(service, event, reason, context) {
  logInteractionDeliveryFailure(event, reason);
  const rpcId = context?.rpcId ?? event?.payload?.rpcId ?? event?.payload?.requestId;
  if (!interactionDropOwned(service, event, context?.meta, rpcId)) return;
  try {
    if (event.kind === 'interactionRequested') {
      // The IDE never saw the prompt. Fail the native request so Codex cannot
      // keep waiting for an answer that no user can provide.
      service.respondInteractionError(rpcId, -32000, 'Failed to deliver Codex interaction request to the IDE');
    } else if (event.kind === 'interactionResolved') {
      // A lost resolution must not leave a request native and the IDE disagree
      // about. Retire it with a typed error when the runtime still owns it.
      service.respondInteractionError(rpcId, -32001, 'Failed to deliver Codex interaction resolution to the IDE');
    }
  } catch (error) {
    console.error(`[CODEX-SERVER] Failed to retire undelivered interaction: ${error?.message || error}`);
  }
}

function emitProcessLevel(obj, options = {}) {
  const { interactionMeta = null, ...deliveryOptions } = options;
  if (isInteractionEvent(obj)) {
    return deliverProcessEvent(obj, {
      priority: 'control',
      dedupeKey: interactionDedupeKey(obj, interactionMeta),
      ...deliveryOptions,
    });
  }
  const safeWrite = process.stdout._safeWriteLine;
  if (typeof safeWrite === 'function') {
    return safeWrite(obj);
  }
  const write = process.stdout._originalStdoutWrite;
  if (write) {
    write.call(process.stdout, JSON.stringify(obj) + '\n', 'utf8');
  } else {
    // Non-daemon mode (direct node execution): plain stdout.
    process.stdout.write(JSON.stringify(obj) + '\n', 'utf8');
  }
  return { accepted: true, queued: false };
}

function emitDurableCodexLifecycle(service, event) {
  const kind = event?.kind;
  const clientOperationId = event?.clientOperationId ?? null;
  const steerResult = kind === 'steerResult';
  const operationLifecycle = ['operationQueued', 'turnStarted', 'operationDone'].includes(kind)
    && clientOperationId != null && clientOperationId !== '';
  if (!steerResult && !operationLifecycle) return null;
  const channelId = event.channelId ?? service?.channelId ?? '';
  const sessionEpoch = event.sessionEpoch ?? service?.sessionEpoch ?? '';
  const runtimeGeneration = event.runtimeGeneration ?? service?.runtimeGeneration ?? '';
  const steerId = event.payload?.steerId ?? event.payload?.steerUuid ?? '';
  const dedupeKey = steerResult
    ? `codex_steer_result:${channelId}:${sessionEpoch}:${runtimeGeneration}:${event.threadId ?? ''}:${event.turnId ?? ''}:${clientOperationId ?? ''}:${steerId}`
    : `codex_operation:${kind}:${channelId}:${sessionEpoch}:${runtimeGeneration}:${clientOperationId}`;
  const isValid = () => Boolean(service) && !retiredSessionServices.has(service)
    && service.channelId === channelId
    && String(service.sessionEpoch) === String(sessionEpoch);
  const result = deliverProcessEvent(event, {
    priority: 'control',
    durable: true,
    terminal: steerResult || kind === 'operationDone',
    rememberDedupe: true,
    dedupeKey,
    isValid,
  });
  if (result?.accepted === false && result.reason !== 'invalid') {
    logLifecycleDeliveryFailure(event, result.reason);
  }
  return result;
}

function markerLine(text) {
  // console.log is intercepted by the daemon and wrapped with the CURRENT
  // activeRequestId — exactly right for operation-scoped markers.
  console.log(text);
}

function captureOperationMarkers(operation) {
  // The app-server reader is shared, but these markers belong to this operation.
  operation.emitter = AsyncResource.bind((event) => {
    if (typeof event === 'string') markerLine(event);
    else if (event?.marker === 'OPERATION_DONE') {
      markerLine(`[MESSAGE_END] ${JSON.stringify({ clientOperationId: event.clientOperationId })}`);
    }
  });
}

// =============================================================================
// Service lifecycle per session
// =============================================================================

function resolveCliCommand(stdinData) {
  const resolution = resolveCodexCli({
    explicitPath: stdinData?.codexCliPath || null,
    depsRoot: join(getCodemossDir(), 'dependencies', 'codex-sdk', 'node_modules'),
    nodePath: process.execPath,
    env: getCodexPristineBaseEnv(),
  });
  if (resolution.status !== 'resolved') {
    const error = new Error(resolution.reason || 'Codex CLI not found');
    error.code = 'CODEX_CLI_UNRESOLVED';
    throw error;
  }
  return resolution;
}

/**
 * Ordered CLI launch plan for one chat host: the resolved candidates, most
 * preferred first, with installs whose completeness could not be confirmed
 * demoted to the end. The service falls back to the next candidate when one
 * dies before its handshake completes.
 */
function resolveCliPlan(stdinData) {
  if (Array.isArray(stdinData?.codexCommandPrefix) && stdinData.codexCommandPrefix.length > 0) {
    return {
      candidates: [{ command: stdinData.codexCommandPrefix, label: stdinData.codexCommandPrefix.join(' '), source: 'injected' }],
      rejected: [],
      source: 'injected',
    };
  }
  const resolution = resolveCliCommand(stdinData);
  // Support-visible: skipped/demoted installs never surface as a runtime
  // failure, so their reason has to be logged here.
  if (resolution.rejected?.length) {
    console.error('[CODEX-SERVER] unusable Codex CLI ignored: '
      + resolution.rejected.map((entry) => `${entry.path} (${entry.reason})`).join('; '));
  }
  const suspects = (resolution.candidates ?? []).filter((entry) => entry.suspect);
  if (suspects.length > 0) {
    console.error('[CODEX-SERVER] unconfirmed Codex CLI kept as last resort: '
      + suspects.map((entry) => `${entry.label} (${entry.reason})`).join('; '));
  }
  return { candidates: resolution.candidates ?? [{ command: resolution.command, label: resolution.command.join(' '), source: resolution.source }],
    rejected: resolution.rejected ?? [], source: resolution.source };
}

function createPrivacyIndex(home) {
  return new CodexPrivacyIndex({
    rootDir: join(getCodemossDir(), 'codex-privacy'),
    scope: String(home || 'default'),
  });
}

/**
 * Get (or create) the persistent service for this chat host. A launch-config
 * fingerprint change rebuilds the service at the service's idle boundary.
 */
function ensureSessionService(stdinData, {
  nativeEnvironmentDependencies = {}, forReview = false, checkRouteOnly = false,
  forSend = false, forCompact = false, forValidation = false,
} = {}) {
  const sessionKey = sessionKeyOf(stdinData);
  const owner = sessionServices.get(sessionKey);
  const existing = forValidation ? null : owner;
  // Controls and catalog reads carry only routing data. Preserve the launch
  // configuration captured by send until an explicit field replaces it.
  const previousLaunch = { ...owner?.launchData };
  // A host request with an explicit route must not inherit the previous adapter's
  // address, credentials, or supplier. Read-only calls can omit the route.
  if (Object.hasOwn(stdinData, 'supplierId') || Object.hasOwn(stdinData, 'authMode')) {
    for (const key of ['supplierId', 'authMode', 'apiKey', 'baseUrl', 'providerLabel', 'httpHeaders', 'providerRevision']) {
      delete previousLaunch[key];
    }
  }
  stdinData = { ...previousLaunch, ...stdinData };
  const requestedLaunch = stdinData;
  const supplierId = stdinData.supplierId;
  const supplierConfig = supplierId != null ? loadCodemossConfig() : null;
  const supplier = buildSessionCodexConfig(supplierId, { config: supplierConfig, baseEnv: pristineBaseEnv ?? process.env });
  const resolveModel = model => supplierId ? resolveSessionCodexModel(supplierId, model, { config: supplierConfig }) : model;
  if (supplier) {
    stdinData = { ...stdinData, apiKey: null, baseUrl: null, providerLabel: null, httpHeaders: null, ...supplier };
  }

  const authMode = stdinData?.apiKey || stdinData?.baseUrl ? 'managed' : (stdinData?.authMode ?? 'cli_login');
  const launchInputs = {
    authMode,
    apiKey: stdinData?.apiKey || null,
    baseUrl: stdinData?.baseUrl || null,
    providerLabel: stdinData?.providerLabel || null,
    headers: stdinData?.httpHeaders || null,
    codexHome: stdinData?.codexHome || (pristineBaseEnv ?? process.env).CODEX_HOME || null,
    developerInstructions: stdinData?.developerInstructions ?? null,
    providerRevision: stdinData?.providerRevision ?? null,
    cliSource: stdinData?.codexCliPath || (Array.isArray(stdinData?.codexCommandPrefix)
      ? JSON.stringify(stdinData.codexCommandPrefix) : null),
    projectDocFallbackFilenames: Array.isArray(stdinData?.projectDocFallbackFilenames)
      ? [...stdinData.projectDocFallbackFilenames] : null,
  };
  const baseEnv = { ...(pristineBaseEnv ?? process.env) };
  const runtime = buildCodexNativeRuntime({
    ...launchInputs,
    extraConfig: supplier?.extraConfig,
    modelProvider: supplier?.modelProvider,
    projectDocFallbackFilenames: stdinData?.projectDocFallbackFilenames,
    baseEnv,
  });
  const launchOptions = {
    ...launchInputs,
    cwd: stdinData?.cwd,
    nativeConfig: runtime.config,
    modelProvider: supplier?.modelProvider ?? runtime.modelProvider,
  };

  // An explicit override re-resolves on every launch-config change; otherwise
  // the host keeps the plan captured when it was created.
  let cliPlan = owner?.cliPlan ?? resolveCliPlan(stdinData);
  let cliTarget = resolveCliTarget(cliPlan, existing);
  const routingFingerprint = computeCodexRuntimeFingerprint({ ...launchInputs, developerInstructions: null,
    projectDocFallbackFilenames: null });
  const routeChanged = existing && existing.routingFingerprint !== routingFingerprint;
  if (checkRouteOnly) {
    if (!existing || routeChanged || (supplierId ?? null) !== (existing.launchData.supplierId ?? null)) {
      throw new ClassifiedError('CODEX_ROUTE_BUSY', 'Wait for the current Codex operation before changing the supplier.');
    }
    return;
  }
  // A conversation override must not pick up review_model from the active global
  // profile. Native CLI login and managed profiles using their own native config
  // continue to honor that config. The override is never written back to disk.
  const isolatedRoute = Boolean(supplier?.extraConfig || launchInputs.apiKey || launchInputs.baseUrl);
  // Desired settings contain a resolved model name. Only user/config inputs are aliases.
  const rawModel = value => typeof value === 'string' ? value.trim() : '';
  const effectiveModel = () => {
    const explicit = rawModel(stdinData.model) || (forSend && rawModel(stdinData.collaborationMode?.settings?.model));
    if (explicit) return resolveModel(explicit);
    const confirmed = !routeChanged && existing?.service.desiredSettings?.model;
    return confirmed || resolveModel(rawModel(runtime.config?.model));
  };
  let reviewModel = routeChanged ? null : existing?.launchOptions.reviewOverride;
  if (isolatedRoute && forReview) {
    reviewModel = resolveModel(rawModel(runtime.config?.review_model)) || effectiveModel();
    if (!reviewModel) {
      throw new ClassifiedError('CODEX_REVIEW_MODEL_REQUIRED', 'Select a model before starting a Codex review.');
    }
  }
  if (reviewModel && reviewModel !== runtime.config?.review_model) {
    launchOptions.nativeConfig = { ...runtime.config, review_model: reviewModel };
  }
  const reviewOverride = launchOptions.reviewOverride = launchOptions.nativeConfig !== runtime.config ? reviewModel : null;
  let fingerprint = computeCodexRuntimeFingerprint({ ...launchInputs, cliTarget, reviewOverride });
  if (existing && (routeChanged || existing.launchOptions.reviewOverride !== reviewOverride)
      && !existing.service.canChangeRoute()) {
    throw new ClassifiedError('CODEX_ROUTE_BUSY', 'Wait for the current Codex operation before changing the supplier.');
  }
  const modelSelectionRequired = Boolean((supplierId != null && authMode !== 'cli_login') || isolatedRoute
    || (routeChanged && (existing.launchData.supplierId != null || existing.launchOptions.apiKey
      || existing.launchOptions.baseUrl || stdinData.providerRevision !== existing.launchData.providerRevision))
    || existing?.requireSelectedModel);
  const selectedModel = (forSend || forCompact) && modelSelectionRequired ? effectiveModel() : undefined;
  if ((forCompact || forReview) && !stdinData.threadId && !existing?.service.rootThreadId) {
    throw new ClassifiedError('NO_THREAD', forCompact ? 'Start a Codex conversation before compacting it'
      : 'Start a Codex conversation before reviewing it');
  }
  if (forCompact && modelSelectionRequired && !selectedModel) {
    throw new ClassifiedError('CODEX_COMPACT_MODEL_REQUIRED', 'Select a model before compacting this conversation.');
  }
  if (forSend && modelSelectionRequired && !selectedModel) {
    throw new ClassifiedError('CODEX_SEND_MODEL_REQUIRED', 'Select a model before sending to this Codex supplier.');
  }
  if (existing && fingerprint === existing.fingerprint && !routeChanged) {
    return { sessionKey, service: existing.service, resolveModel, selectedModel };
  }
  if (existing && (stdinData?.codexCliPath || Array.isArray(stdinData?.codexCommandPrefix))) {
    cliPlan = resolveCliPlan(stdinData);
    cliTarget = resolveCliTarget(cliPlan, null);
    fingerprint = computeCodexRuntimeFingerprint({ ...launchInputs, cliTarget, reviewOverride });
  }
  const commandPrefix = cliPlan.candidates[0].command;
  const launchData = Object.fromEntries([
    'supplierId', 'authMode', 'apiKey', 'baseUrl', 'providerLabel', 'httpHeaders', 'codexHome',
    'developerInstructions', 'providerRevision', 'projectDocFallbackFilenames', 'codexCliPath',
    'codexCommandPrefix', 'pluginVersion',
  ].filter((key) => Object.hasOwn(requestedLaunch, key)).map((key) => [key, requestedLaunch[key]]));
  let candidateIndex = 0;
  const createClient = async ({ nativeConfig = runtime.config, modelProvider = runtime.modelProvider } = {}) => {
    const candidate = cliPlan.candidates[candidateIndex] ?? cliPlan.candidates[0];
    let sensitiveEnvNames = [];
    const env = await prepareCodexRuntimeEnvironment({ authMode, baseEnv, codexHome: launchInputs.codexHome,
      onCredentialNames: names => { sensitiveEnvNames = names; },
      config: nativeConfig, env: {
        ...runtime.env,
        ...(launchInputs.codexHome || baseEnv.CODEX_HOME
          ? { CODEX_HOME: launchInputs.codexHome || baseEnv.CODEX_HOME } : {}),
      },
    }, nativeEnvironmentDependencies);
    return new CodexAppServerClient({
      // CodexAppServerClient appends the transport arguments itself. Keeping
      // only the executable prefix here prevents spawning app-server twice.
      command: candidate.command,
      cwd: stdinData?.cwd || undefined,
      env, sensitiveEnvNames,
      nativeConfig, modelProvider,
      clientInfo: {
        name: 'codemoss_intellij',
        title: 'CC GUI',
        version: String(stdinData?.pluginVersion ?? '0.0.0'),
      },
    });
  };
  /** Called by the service after a start that died before READY. */
  createClient.advance = () => {
    if (candidateIndex + 1 >= cliPlan.candidates.length) {
      return null;
    }
    candidateIndex += 1;
    return cliPlan.candidates[candidateIndex];
  };
  /** The candidate currently in use, for auxiliary CLI work (titles, text). */
  createClient.currentCommand = () => (cliPlan.candidates[candidateIndex] ?? cliPlan.candidates[0]).command;

  if (existing) {
    // Propagate launch-config changes; the service rebuilds when idle.
    existing.fingerprint = fingerprint;
    existing.routingFingerprint = routingFingerprint;
    if (routeChanged) existing.requireSelectedModel = modelSelectionRequired;
    existing.cliTarget = cliTarget;
    if (existing.launchOptions.codexHome !== launchInputs.codexHome) {
      existing.service.privacyIndex = createPrivacyIndex(launchInputs.codexHome);
    }
    existing.launchOptions = launchOptions;
    existing.launchData = launchData;
    existing.cliPlan = cliPlan;
    existing.currentCliCommand = createClient.currentCommand;
    existing.commandPrefix = commandPrefix;
    existing.nativeRuntime = runtime;
    existing.titleAbort?.abort();
    // Counts belong to the old CLI/storage/auth runtime, not just to a reusable host object.
    nativeHistoryCounters.delete(existing.service);
    existing.service.clientFactory = createClient;
    existing.service.startupAttempts = cliPlan.candidates.length;
    existing.service.notifyLaunchConfigChange(launchOptions, fingerprint, { routeChanged });
    return { sessionKey, service: existing.service, resolveModel, selectedModel };
  }

  const service = new CodexAppServerService({
    sessionEpoch: String(stdinData?.sessionEpoch ?? Date.now()),
    channelId: String(stdinData?.channelId ?? stdinData?.sessionId ?? 'codex'),
    launchOptions,
    runtimeFingerprint: fingerprint,
    // One attempt per resolved CLI: a broken install must not fail the turn
    // while a working CLI for the same config is already known.
    startupAttempts: cliPlan.candidates.length,
    privacyIndex: forValidation ? null : createPrivacyIndex(launchInputs.codexHome),
  });

  // codexCommandPrefix is a test-only injection mirroring the Java-side
  // PeerCommandProvider contract: the daemon points the transport at the
  // controlled stdio peer. Production never sends this field.
  service.clientFactory = createClient;
  if (forValidation) return { service };

  service.on('codex_event', (event) => {
    if (!isInteractionEvent(event)) {
      const durable = emitDurableCodexLifecycle(service, event);
      if (durable) return;
      emitProcessLevel(event);
      return;
    }
    const context = buildInteractionContext(service, event);
    const isValid = event.kind === 'interactionRequested'
      ? () => interactionRequestedIsCurrent(service, event, context.meta, context.rpcId)
      : () => interactionResolvedIsCurrent(service, event, context.meta, context.rpcId);
    emitProcessLevel(event, {
      interactionMeta: context.meta,
      isValid,
      onDropped: (reason) => handleUndeliverableInteraction(service, event, reason, context),
    });
  });
  service.on('runtimeStateChanged', ({ state, runtimeGeneration, runtimePid }) => {
    emitProcessLevel({
      type: 'daemon',
      event: 'codex_event',
      provider: 'codex',
      channelId: stdinData?.channelId ?? 'codex',
      sessionEpoch: service.sessionEpoch,
      kind: 'runtimeStateChanged',
      payload: { state, runtimeGeneration, runtimePid },
    });
  });
  service.on('stderrLine', (line) => {
    console.error(`[CODEX-SERVER] ${line}`);
  });
  service.on('runtimeFallback', ({ attempt, from, to, reason }) => {
    console.error(`[CODEX-SERVER] CLI fallback #${attempt}: ${from} failed (${reason}); retrying with ${to}`);
  });

  sessionServices.set(sessionKey, { service, launchOptions, launchData, commandPrefix, cliPlan, cliTarget,
    currentCliCommand: createClient.currentCommand, nativeRuntime: runtime,
    fingerprint, routingFingerprint, createdAt: Date.now(), permissionMode: '', baseAccessSettings: {},
    catalogReads: new Set(), pendingControls: new Set() });
  return { sessionKey, service, resolveModel, selectedModel };
}

/** Read the destination config and native thread metadata without touching the chat's live writer. */
export async function codexValidateSupplierPersistent(stdinData) {
  let service;
  try {
    ({ service } = ensureSessionService(stdinData, { forValidation: true }));
    await service.checkResumeProvider(stdinData.threadId);
    return { supported: true };
  } catch (error) {
    const known = ['CODEX_PROVIDER_SWITCH_UNSUPPORTED', 'CODEX_PROVIDER_HEADERS_CONFLICT'];
    return { supported: false, errorCode: known.includes(error?.code) ? error.code : 'CODEX_PROVIDER_CHECK_FAILED' };
  } finally {
    await service?.resetRuntime({ dispose: true });
  }
}

/**
 * The file behind the primary CLI. Homebrew and other package managers swap
 * the build behind a stable launcher path (bin/codex -> Caskroom/codex/<version>),
 * and a running app-server keeps using helpers from its own versioned folder.
 * A changed target therefore rebuilds the runtime at its idle boundary. While
 * the link is briefly missing during an upgrade, keep the last known target.
 */
function resolveCliTarget(cliPlan, existing) {
  try {
    return realpathSync(cliPlan.candidates[0].command[0]);
  } catch {
    return existing?.cliTarget ?? null;
  }
}

function getServiceOrNull(stdinData) {
  const entry = sessionServices.get(sessionKeyOf(stdinData));
  return entry?.service ?? null;
}

// =============================================================================
// Operation settings assembly
// =============================================================================

function normalizePermissionMode(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Modes whose tooltip promises manual approval before every file write.
 * Writable sandboxes can apply workspace patches without issuing a file
 * approval request, so Suggest Mode stays on read-only + on-request + user.
 * Plan Mode keeps its approval and sandbox choices independent.
 */
function requiresManualFileReview(permissionMode) {
  return permissionMode === 'default';
}

function enforceFileReviewSettings(settings) {
  delete settings.sandboxPolicy;
  delete settings.sandboxSelection;
  delete settings.sandboxSource;
  delete settings.approvalPreset;
  settings.sandbox = 'read-only';
  settings.approvalPolicy = 'on-request';
  settings.approvalsReviewer = 'user';
  return settings;
}

function recordBaseAccessSettings(entry, source, selectedSandbox) {
  if (!entry || !source || typeof source !== 'object') return;
  if (source.sandbox !== undefined) {
    entry.baseAccessSettings.sandbox = source.sandbox;
    // Only an explicit choice should take precedence over a future preset's default.
    entry.baseAccessSettings.selectedSandbox = selectedSandbox;
  }
  if (source.approvalPolicy !== undefined) entry.baseAccessSettings.approvalPolicy = source.approvalPolicy;
  if (source.approvalsReviewer !== undefined) entry.baseAccessSettings.approvalsReviewer = source.approvalsReviewer;
}

/**
 * Translate one turn's stdin payload into native app-server settings.
 *
 * Exported because this mapping is the contract the webview mirrors when it
 * derives an access scope from the permission mode: Full Auto means
 * danger-full-access + `never` on every platform. Divergence here is what made
 * a Full Auto session run sandboxed, so the mapping is pinned by tests.
 */
export function buildTurnSettings(stdinData, { enforceManualReview = true, selectedModel,
  resolveModel = model => stdinData?.supplierId ? resolveSessionCodexModel(stdinData.supplierId, model) : model } = {}) {
  const settings = {};
  const model = selectedModel || resolveModel(stdinData?.model);
  const permissionMode = normalizePermissionMode(stdinData?.permissionMode);
  if (permissionMode) {
    if (!stdinData?.approvalPolicy) {
      settings.approvalPolicy = permissionMode === 'bypassPermissions' || permissionMode === 'yolo'
        ? 'never' : 'on-request';
    }
    if (!stdinData?.sandbox) {
      settings.sandbox = permissionMode === 'bypassPermissions' || permissionMode === 'yolo'
        ? 'danger-full-access' : permissionMode === 'readOnly' ? 'read-only' : 'workspace-write';
    }
    settings.approvalsReviewer = permissionMode === 'auto' ? 'auto_review' : 'user';
  }
  if (model) {
    settings.model = model;
  }
  if (stdinData?.reasoningEffort) {
    settings.effort = stdinData.reasoningEffort;
  }
  if (stdinData?.serviceTier !== undefined) {
    // Java's standard-mode value is empty; native omission would preserve Fast.
    settings.serviceTier = stdinData.serviceTier === '' ? null : stdinData.serviceTier;
  }
  if (stdinData?.approvalPolicy) {
    settings.approvalPolicy = stdinData.approvalPolicy;
  }
  if (stdinData?.approvalPreset) {
    const preset = stdinData.approvalPreset;
    if (preset === 'request') {
      settings.approvalPolicy = 'on-request';
      settings.approvalsReviewer = 'user';
    } else if (preset === 'auto') {
      settings.approvalPolicy = 'on-request';
      settings.approvalsReviewer = 'auto_review';
    } else if (preset === 'sandboxed-auto') {
      settings.approvalPolicy = 'never';
      settings.approvalsReviewer = 'auto_review';
      settings.sandbox ??= 'workspace-write';
    } else if (preset === 'full-access') {
      settings.approvalPolicy = 'never';
      settings.approvalsReviewer = 'auto_review';
      settings.sandbox ??= 'danger-full-access';
    }
  }
  if (stdinData?.approvalsReviewer) {
    settings.approvalsReviewer = stdinData.approvalsReviewer;
  }
  if (stdinData?.sandbox) {
    settings.sandbox = stdinData.sandbox;
  }
  if (stdinData?.sandboxSelection) {
    settings.sandbox = stdinData.sandboxSelection;
  }
  if (enforceManualReview && requiresManualFileReview(permissionMode)) {
    enforceFileReviewSettings(settings);
  }
  if (stdinData?.collaborationMode) {
    settings.collaborationMode = typeof stdinData.collaborationMode === 'string'
      ? { mode: stdinData.collaborationMode, settings: {
        model: String(model || ''),
        reasoning_effort: stdinData?.reasoningEffort || null,
        developer_instructions: stdinData?.developerInstructions ?? null,
      } }
      : stdinData.collaborationMode;
    if (typeof stdinData.collaborationMode === 'object'
        && typeof stdinData.collaborationMode?.settings?.model === 'string') {
      settings.collaborationMode = { ...stdinData.collaborationMode, settings: {
        ...stdinData.collaborationMode.settings,
        model: model || resolveModel(stdinData.collaborationMode.settings.model),
      } };
    }
  }
  if (stdinData?.developerInstructions !== undefined) {
    settings.developerInstructions = stdinData.developerInstructions;
  }
  if (stdinData?.cwd) {
    settings.cwd = stdinData.cwd;
    settings.cwdExplicit = stdinData.cwdExplicit === true;
  }
  if (!settings.collaborationMode && permissionMode) {
    const collaborationMode = permissionMode === 'plan' ? 'plan' : 'default';
    settings.collaborationMode = {
      mode: collaborationMode,
      settings: {
        model: String(model || ''),
        reasoning_effort: stdinData?.reasoningEffort || null,
        developer_instructions: stdinData?.developerInstructions ?? null,
      },
    };
  }
  return Object.keys(settings).length > 0 ? settings : null;
}

/** Native UserInput items from the Java payload (text + localImage). */
function buildNativeInput(stdinData) {
  const input = [];
  const message = stdinData?.message;
  if (typeof message === 'string' && message.length > 0) {
    input.push({ type: 'text', text: message });
  }
  for (const attachment of stdinData?.attachments ?? []) {
    if (attachment?.path) {
      input.push({ type: 'localImage', path: attachment.path });
    }
  }
  for (const skill of stdinData?.skills ?? []) {
    if (typeof skill?.name === 'string' && typeof skill?.path === 'string') {
      input.push({ type: 'skill', name: skill.name, path: skill.path });
    }
  }
  return input;
}

// =============================================================================
// Daemon command surface
// =============================================================================

/**
 * Bootstrap announces the thread before the opening turn completes. Listening
 * avoids a polling claim that can outlive a failed send and block its retry.
 */
function waitForOperationThreadId(service, operation, signal) {
  return new Promise(resolve => {
    let finished = false;
    const finish = threadId => {
      if (finished) return;
      finished = true;
      service.off('codex_event', onEvent);
      signal.removeEventListener('abort', onAbort);
      resolve(signal.aborted ? null : threadId ?? null);
    };
    const onEvent = event => {
      if (event.kind === 'threadStarted' && service.activeOperationId === operation.clientOperationId
          && !operation.settled) finish(event.threadId);
    };
    const onAbort = () => finish(null);
    service.on('codex_event', onEvent);
    signal.addEventListener('abort', onAbort, { once: true });
    operation.promise.then(() => finish(operation.threadId), () => finish(null));
  });
}

/** Long operation: runs inside the daemon commandQueue until terminal. */
export async function codexSendPersistent(stdinData, { titleDependencies = {}, nativeEnvironmentDependencies = {} } = {}) {
  const { service, sessionKey, resolveModel, selectedModel } = ensureSessionService(stdinData, {
    nativeEnvironmentDependencies, forSend: true,
  });
  const entry = sessionServices.get(sessionKey);
  const firstNewThread = !stdinData?.threadId && !service.rootThreadId && !service.desiredThreadId;
  const clientMessageId = stdinData?.clientMessageId
    || stdinData?.messageId
    || `cm-${Date.now()}`;
  const explicitPermissionMode = normalizePermissionMode(stdinData?.permissionMode);
  const effectivePermissionMode = explicitPermissionMode || entry?.permissionMode || '';
  const unforcedTurnSettings = buildTurnSettings(stdinData, { enforceManualReview: false, resolveModel, selectedModel });
  const turnSettings = requiresManualFileReview(effectivePermissionMode)
    ? enforceFileReviewSettings({ ...(unforcedTurnSettings || {}) })
    : unforcedTurnSettings;
  const operation = service.enqueueOperation({
    kind: 'send',
    threadId: stdinData?.threadId || null,
    clientMessageId,
    settings: turnSettings ?? undefined,
    markerPayload: { input: buildNativeInput(stdinData), additionalContext: stdinData?.additionalContext },
  });
  if (entry && explicitPermissionMode) entry.permissionMode = explicitPermissionMode;
  recordBaseAccessSettings(entry, unforcedTurnSettings, stdinData?.sandboxSelection || stdinData?.sandbox);
  // Capture the marker emitter so legacy markers carry this operation's
  // identity even while background events flow through the process channel.
  captureOperationMarkers(operation);
  markerLine('[MESSAGE_START]');
  // Name the thread while the turn runs: the title request uses its own
  // app-server child and thread/name/set is a direct RPC, so neither competes
  // with the live operation. Waiting for the turn to settle delayed the title
  // by the whole run — minutes on long tasks.
  if (firstNewThread && !entry.titleAttempted) {
    if (!entry.titleAbort || entry.titleAbort.signal.aborted) entry.titleAbort = new AbortController();
    const { signal } = entry.titleAbort;
    const titleTask = (async () => {
      const threadId = await waitForOperationThreadId(service, operation, signal);
      if (!threadId || signal.aborted || entry.titleAttempted) return;
      // Claim only a created thread, so failed bootstraps leave queued retries eligible.
      entry.titleAttempted = true;
      const generation = service.runtimeGeneration;
      const fingerprint = entry.fingerprint;
      // Optional metadata reads must not restart a failed or retiring writer.
      const canApply = () => sessionServices.get(sessionKey) === entry && !signal.aborted
        && service.state === 'ready' && service.client?.alive
        && entry.fingerprint === fingerprint && service.runtimeGeneration === generation && service.rootThreadId === threadId;
      await settleCodexSessionTitle({ service, threadId, userMessage: stdinData.message, canApply,
        generateText: input => generateCodexText({ ...input,
          model: turnSettings?.model ?? stdinData.model }, {
          runtimeState: () => ({ access: entry.launchOptions.authMode }),
          resolveCli: () => ({ status: 'resolved', command: entry.currentCliCommand?.() ?? entry.commandPrefix }),
          nativeRuntime: { ...entry.nativeRuntime, env: { ...entry.nativeRuntime.env,
            ...(entry.launchOptions.codexHome ? { CODEX_HOME: entry.launchOptions.codexHome } : {}) } },
          baseEnv: pristineBaseEnv ?? process.env, nativeEnvironmentDependencies,
          cwd: stdinData.cwd, timeoutMs: 15_000, signal,
        }),
      }, titleDependencies);
    })();
    // Several sends can queue before bootstrap; teardown must cancel and await
    // all their listeners even though only the first created thread gets named.
    entry.titleTask = Promise.all([entry.titleTask, titleTask]).then(() => {});
  }
  return await operation.promise;
}

// A shared catalog or native read may outlive the command waiting for it.
// Wake the command without cancelling that read for its other consumers.
async function waitForCodexControl(entry, read) {
  let wake;
  const cancelled = new Promise(resolve => { wake = resolve; });
  entry.pendingControls.add(wake);
  try {
    return await Promise.race([read(), cancelled]);
  } finally {
    entry.pendingControls.delete(wake);
  }
}

function cancelPendingControls(entry) {
  entry.lastStop = Symbol();
  const waiting = entry.pendingControls.size > 0;
  for (const wake of entry.pendingControls) wake();
  // Another Stop can arrive before the waiter's finally runs.
  entry.pendingControls.clear();
  return waiting;
}

// Explicit shutdown itself waits in the daemon FIFO. Release any command
// still waiting to enqueue, leaving native turns to finish as usual.
export function cancelPendingCodexControls() {
  for (const entry of sessionServices.values()) {
    if (entry.pendingControls.size) cancelPendingControls(entry);
  }
}

/** Execute one current native plan item as a fresh default-mode turn. */
export async function codexExecutePlanPersistent(stdinData) {
  const { service, sessionKey, resolveModel } = ensureSessionService(stdinData);
  const entry = sessionServices.get(sessionKey);
  const threadId = stdinData?.threadId || service.rootThreadId;
  if (!threadId) {
    throw new Error('Start a Codex conversation before executing a plan');
  }
  if (service.busy || service.queue.length > 0) throw new Error('Wait for the current Codex operation before executing a plan');
  const planItemId = String(stdinData?.planItemId || '').trim();
  const text = String(stdinData?.planText || '').trim();
  if (!text) {
    throw new Error('The selected Codex plan has no executable text');
  }
  const stalePlan = () => Object.assign(new Error('The selected Codex plan is stale, changed or belongs to another thread'),
    { code: 'STALE_PLAN' });
  const reviewed = service.snapshot().planItems.find(item => item.id === planItemId
    && item.threadId === threadId && item.authoritative && item.text?.trim() === text);
  if (!reviewed) throw stalePlan();
  const generation = service.runtimeGeneration;
  const settingsRevision = service.settingsRevision;
  const stop = entry.lastStop;
  // Verify the native latest turn as another client can replace the reviewed
  // plan while this browser still displays its earlier version.
  const page = await waitForCodexControl(entry, () => service.readOnly('thread/turns/list', {
    threadId, limit: 1, sortDirection: 'desc', itemsView: 'full',
  }));
  if (entry.lastStop !== stop || sessionServices.get(sessionKey) !== entry || retiredSessionServices.has(service)) {
    return { outcome: 'cancelled' };
  }
  if (!Array.isArray(page?.data)) throw new Error('Native plan verification returned no turn page');
  const latest = page.data[0];
  const nativePlan = latest?.items?.find(item => item.type === 'plan' && item.id === planItemId);
  if (latest?.id !== reviewed.turnId || latest?.status !== 'completed' || nativePlan?.text?.trim() !== text
      || service.runtimeGeneration !== generation || service.rootThreadId !== threadId
      || service.busy || service.queue.length > 0) throw stalePlan();
  // Settings controls bypass the operation queue and can arrive during the native read.
  if (service.settingsRevision !== settingsRevision) {
    throw new Error('Codex settings changed while verifying the plan. Review the settings and try again.');
  }
  const explicitPermissionMode = normalizePermissionMode(stdinData?.permissionMode);
  const effectivePermissionMode = explicitPermissionMode || entry?.permissionMode || '';
  const modeDefaults = effectivePermissionMode
    ? buildTurnSettings({ permissionMode: effectivePermissionMode }, { enforceManualReview: false })
    : {};
  const explicitOverrides = buildTurnSettings({ ...stdinData, permissionMode: undefined }, { resolveModel }) || {};
  const finalSettings = {
    ...modeDefaults,
    ...(service.desiredSettings || {}),
    ...explicitOverrides,
    collaborationMode: { mode: 'default', settings: {
      model: String(explicitOverrides.model || service.desiredSettings?.model || service.effectiveSettings?.model || ''),
      reasoning_effort: stdinData?.reasoningEffort || null,
      developer_instructions: stdinData?.developerInstructions ?? null,
    } },
  };
  if (Object.hasOwn(explicitOverrides, 'sandbox') && !Object.hasOwn(explicitOverrides, 'sandboxPolicy')) {
    delete finalSettings.sandboxPolicy;
  }
  if (requiresManualFileReview(effectivePermissionMode)) {
    enforceFileReviewSettings(finalSettings);
  }
  const operation = service.enqueueOperation({
    kind: 'send',
    threadId,
    clientMessageId: stdinData?.clientMessageId || `cm-plan-${Date.now()}`,
    settings: finalSettings,
    markerPayload: { input: [{ type: 'text', text: `Implement the following plan:\n\n${text}` }] },
  });
  // Rejected plans must leave the session mode unchanged for later requests.
  if (entry && explicitPermissionMode) entry.permissionMode = explicitPermissionMode;
  captureOperationMarkers(operation);
  markerLine('[MESSAGE_START]');
  return await operation.promise;
}

function controlTurnSettings(data, service, resolveModel, selectedModel) {
  const settings = buildTurnSettings(data, { resolveModel, selectedModel }) ?? {};
  if (!settings.model && !service.desiredSettings?.model) {
    const configured = service.launchOptions?.nativeConfig?.model;
    if (typeof configured === 'string' && configured.trim()) settings.model = resolveModel(configured.trim());
  }
  return Object.keys(settings).length ? settings : undefined;
}

/** Long operation: native compaction via the session FIFO. */
export async function codexCompactPersistent(stdinData) {
  const { service, resolveModel, selectedModel } = ensureSessionService(stdinData, { forCompact: true });
  const threadId = stdinData?.threadId || service.rootThreadId;
  const settings = controlTurnSettings(stdinData, service, resolveModel, selectedModel);
  const model = settings?.model || service.desiredSettings?.model;
  // A cold native restore only learns the model from thread/resume. Never
  // borrow the historical model after changing routes or binding a supplier.
  const confirmOnResume = typeof model !== 'string' || !model.trim();
  const operation = service.enqueueOperation({
    kind: 'compact',
    threadId,
    settings,
    confirmOnResume,
  });
  captureOperationMarkers(operation);
  markerLine('[MESSAGE_START]');
  return await operation.promise;
}

/** Long operation: native inline review via the session FIFO. */
export async function codexReviewPersistent(stdinData) {
  const key = sessionKeyOf(stdinData);
  const entry = sessionServices.get(key);
  const target = stdinData?.threadId || entry?.service.rootThreadId;
  let resume = entry?.service.threadResumes.get(target);
  if (entry && !entry.service.busy && !entry.service.queue.length
      && (resume || entry.service.startupInFlight || entry.catalogReads.size || entry.service.runtimeRestart)) {
    // Only the current route can wait. A different supplier must retry
    // explicitly rather than replacing the owner when initialization ends.
    ensureSessionService(stdinData, { checkRouteOnly: true });
    const { fingerprint, service, launchData } = entry;
    const revision = service.settingsRevision;
    const generation = service.runtimeGeneration;
    const stop = entry.lastStop;
    const restart = service.runtimeRestart;
    const readyClient = await waitForCodexControl(entry, async () => {
      // A catalog can start the child before the cold resume is registered.
      // Let its request finish before a review-model override rebuilds it.
      const catalog = Promise.allSettled(entry.catalogReads);
      // The cold resume can finish (and remove its record) before model/list.
      // Keep the specific restart's result so an unrelated reset still fails.
      if (restart) {
        const client = await restart;
        await catalog;
        return client;
      }
      if (entry.catalogReads.size) await catalog;
      else if (service.startupInFlight) await service.ensureRuntime();
      resume ??= service.threadResumes.get(target);
      if (resume) await resume.promise;
      return resume ? resume.client : service.runtimeGeneration === generation ? service.client : null;
    });
    if (entry.lastStop !== stop || retiredSessionServices.has(service)) return { outcome: 'cancelled' };
    if (sessionServices.get(key) !== entry || entry.fingerprint !== fingerprint || entry.launchData !== launchData
        || service.settingsRevision !== revision || service.state !== 'ready'
        || !readyClient || service.client !== readyClient
        || (service.rootThreadId && service.rootThreadId !== target) || service.busy || service.queue.length) {
      throw new ClassifiedError('CODEX_ROUTE_BUSY', 'The Codex conversation changed while resuming.');
    }
  }
  const { service, resolveModel } = ensureSessionService(stdinData, { forReview: true });
  const threadId = stdinData?.threadId || service.rootThreadId;
  const operation = service.enqueueOperation({
    kind: 'review',
    threadId,
    settings: controlTurnSettings(stdinData, service, resolveModel),
  });
  captureOperationMarkers(operation);
  markerLine('[MESSAGE_START]');
  return await operation.promise;
}

/** Control operation: connect and bind/resume the thread without a turn. */
export async function codexPreconnectPersistent(stdinData, { nativeEnvironmentDependencies = {} } = {}) {
  const { service, resolveModel } = ensureSessionService(stdinData, { nativeEnvironmentDependencies });
  try {
    const result = await service.preconnect({ threadId: stdinData?.threadId || null });
    if (stdinData?.model) service.updateSettings(controlTurnSettings(stdinData, service, resolveModel));
    return result;
  } catch (error) {
    await service.resetRuntime({ reason: 'preconnect-failed' });
    throw error;
  }
}

/** Execute a native read-only catalog/history request on the active session. */
async function codexReadOnlyPersistent(method, stdinData = {}, { service, sessionKey } = ensureSessionService(stdinData)) {
  const params = { ...(stdinData.params ?? {}) };
  if (stdinData.cwd && method === 'thread/list' && params.cwd === undefined) params.cwd = stdinData.cwd;
  if (stdinData.cwd && method === 'skills/list' && params.cwds === undefined) params.cwds = [stdinData.cwd];
  if (method === 'mcpServerStatus/list' && params.threadId === undefined && service.rootThreadId
      && service.threads.get(service.rootThreadId)?.state !== 'unloaded') params.threadId = service.rootThreadId;
  if (stdinData.threadId && ['thread/read', 'thread/turns/list', 'thread/items/list'].includes(method)
      && params.threadId === undefined) params.threadId = stdinData.threadId;
  if (stdinData.cursor !== undefined && params.cursor === undefined) params.cursor = stdinData.cursor;
  if (stdinData.limit !== undefined && params.limit === undefined) params.limit = stdinData.limit;
  if (stdinData.sortDirection !== undefined && params.sortDirection === undefined) {
    params.sortDirection = stdinData.sortDirection;
  }
  if (typeof stdinData.excludeTurns === 'boolean' && params.excludeTurns === undefined) params.excludeTurns = stdinData.excludeTurns;
  if (method.startsWith('thread/')) return await service.readOnly(method, params);
  const { catalogReads } = sessionServices.get(sessionKey);
  const read = service.readOnly(method, params);
  catalogReads.add(read);
  try {
    return await read;
  } finally {
    catalogReads.delete(read);
  }
}

export async function codexListThreadsPersistent(stdinData, { loadFavorites = favoritesService.loadFavorites } = {}) {
  const projectPath = stdinData?.params?.projectPath ?? stdinData?.cwd;
  const params = {
    cwd: null,
    modelProviders: [],
    sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview',
      'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'],
    ...stdinData?.params,
  };
  delete params.projectPath;
  const requestedCursor = params.cursor ?? stdinData.cursor;
  let result;
  let threads;
  const visited = new Set();
  do {
    result = await codexReadOnlyPersistent('thread/list', { ...stdinData, params });
    // thread/list is global (cwd: null); skip pages with no row for this project so an empty list never offers "Load more".
    threads = filterCodexProjectThreads(await filterAvailableCodexThreads(result.data ?? []), projectPath);
    if (threads.length > 0 || result.nextCursor == null || visited.has(result.nextCursor)) break;
    visited.add(result.nextCursor);
    params.cursor = result.nextCursor;
  } while (true);
  const favorites = loadFavorites();
  const { service } = ensureSessionService(stdinData);
  const saved = requestedCursor == null ? await readFavoriteCodexThreads({
    owner: service,
    scope: JSON.stringify({ projectPath, generation: service.runtimeGeneration, params: { ...params, cursor: undefined } }),
    firstPage: { ...result, data: threads }, favorites,
    matchProject: rows => filterCodexProjectThreads(rows, projectPath),
    readPage: cursor => codexReadOnlyPersistent('thread/list', { ...stdinData, params: { ...params, cursor } }),
  }) : [];
  // A favorite catalog can outlive its rollout; recheck cached rows as well.
  const merged = [...new Map([...saved, ...threads].map(thread => [thread.id, thread])).values()];
  const available = await filterAvailableCodexThreads(merged);
  return { ...result, data: applyCodexCustomTitles(applyCodexFavorites(
    filterCodexProjectThreads(available, projectPath), favorites), await readCodexCustomTitles()) };
}

/** Counts history independently so listing metadata never waits for full transcripts. */
export async function codexCountThreadMessagesPersistent(stdinData) {
  const { service } = ensureSessionService(stdinData);
  let counter = nativeHistoryCounters.get(service);
  if (!counter || counter.generation !== null && (counter.generation !== service.runtimeGeneration
      || ['failed', 'stopped', 'draining'].includes(service.state))) {
    counter = { generation: null, count: null };
    const owner = counter;
    const stillOwnsRuntime = () => nativeHistoryCounters.get(service) === owner
      && service.runtimeGeneration === owner.generation;
    owner.count = createNativeHistoryCounter(async (method, params) => {
      // A reset, release or reconfiguration must not resurrect its runtime just
      // to fail one page read; an unbound counter still owns its cold start. A
      // service retired by a thread release must never be cold-started again:
      // its session entry is gone, so a runtime spawned here would be untracked.
      if (nativeHistoryCounters.get(service) !== owner
          || retiredSessionServices.has(service)
          || owner.generation !== null && ['failed', 'stopped', 'draining'].includes(service.state)) {
        throw new Error('Native message-count runtime changed; retry the count');
      }
      // Startup stays inside the counter's total deadline, not ahead of its timeout.
      await service.ensureRuntime();
      if (owner.generation === null) owner.generation = service.runtimeGeneration;
      // A multi-page traversal must not splice an old runtime's page into a replacement reader.
      if (!stillOwnsRuntime()) throw new Error('Native message-count runtime changed; retry the count');
      const response = await service.readOnly(method, params);
      if (!stillOwnsRuntime()) throw new Error('Native message-count runtime changed; retry the count');
      return response;
    });
    nativeHistoryCounters.set(service, owner);
  }
  const threadId = stdinData.threadId;
  return { threadId, messageCount: await counter.count({ ...stdinData.params, id: threadId }) };
}

/** Keeps descendant directories while honoring Windows case and project boundaries. */
export function filterCodexProjectThreads(threads, projectPath) {
  const normalize = (path) => String(path ?? '').replaceAll('\\', '/').replace(/\/$/, '')
    .replace(/^([A-Z]):/, (_, drive) => `${drive.toLowerCase()}:`);
  const normalizeProject = (path) => {
    const normalized = normalize(path);
    return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//') ? normalized.toLowerCase() : normalized;
  };
  const roots = (Array.isArray(projectPath) ? projectPath : [projectPath]).map(normalizeProject).filter(Boolean);
  return (threads ?? []).filter((thread) => {
    if (isGuardianReviewThread(thread)) return false;
    if (!roots.length) return true;
    const path = normalizeProject(thread.cwd);
    return roots.some((root) => path === root || path.startsWith(`${root}/`));
  });
}

const MAX_HISTORY_PAGE_BYTES = 6 * 1024 * 1024;
const MAX_CONCURRENT_HISTORY_READS = 4;
const MAX_QUEUED_HISTORY_READS = 32;
const historyReadGates = new WeakMap();

function historyReadLifecycleError() {
  const error = new Error('Codex history read was cancelled because its session lifecycle changed');
  error.code = 'HISTORY_READ_CANCELLED';
  return error;
}

function historyGateCurrent(service, gate, sessionKey) {
  return gate.valid && historyReadGates.get(service) === gate
    && sessionServices.get(sessionKey)?.service === service
    && !retiredSessionServices.has(service);
}

function invalidateHistoryGate(service) {
  const gate = historyReadGates.get(service);
  if (!gate) return;
  historyReadGates.delete(service);
  gate.valid = false;
  for (const queued of gate.queue.splice(0)) {
    if (queued.settled) continue;
    queued.settled = true;
    queued.reject(historyReadLifecycleError());
  }
}

function scheduleHistoryRead(service, sessionKey, task) {
  let gate = historyReadGates.get(service);
  if (gate && (!gate.valid || gate.sessionKey !== sessionKey
      || gate.entry !== sessionServices.get(sessionKey) || retiredSessionServices.has(service))) {
    if (historyReadGates.get(service) === gate) invalidateHistoryGate(service);
    gate = null;
  }
  if (!gate) {
    gate = {
      service,
      sessionKey,
      entry: sessionServices.get(sessionKey),
      active: 0,
      queue: [],
      valid: true,
    };
    historyReadGates.set(service, gate);
  }
  return new Promise((resolve, reject) => {
    const entry = { task, resolve, reject, settled: false, started: false };
    const release = () => {
      gate.active = Math.max(0, gate.active - 1);
      if (!gate.valid || historyReadGates.get(service) !== gate) {
        if (historyReadGates.get(service) === gate) historyReadGates.delete(service);
        return;
      }
      while (gate.queue.length > 0) {
        const next = gate.queue.shift();
        if (next.settled) continue;
        if (!historyGateCurrent(service, gate, sessionKey)) {
          next.settled = true;
          next.reject(historyReadLifecycleError());
          continue;
        }
        next.start();
        return;
      }
      if (gate.active === 0 && historyReadGates.get(service) === gate) {
        historyReadGates.delete(service);
      }
    };
    const start = () => {
      if (entry.settled) return;
      if (!historyGateCurrent(service, gate, sessionKey)) {
        entry.settled = true;
        reject(historyReadLifecycleError());
        return;
      }
      entry.started = true;
      gate.active += 1;
      Promise.resolve().then(() => {
        if (!historyGateCurrent(service, gate, sessionKey)) throw historyReadLifecycleError();
        return task(() => {
          if (!historyGateCurrent(service, gate, sessionKey)) throw historyReadLifecycleError();
        });
      }).then(
        (value) => {
          if (!entry.settled) { entry.settled = true; resolve(value); }
          release();
        },
        (error) => {
          if (!entry.settled) { entry.settled = true; reject(error); }
          release();
        },
      );
    };
    entry.start = start;
    if (!historyGateCurrent(service, gate, sessionKey)) {
      entry.settled = true;
      reject(historyReadLifecycleError());
    } else if (gate.active < MAX_CONCURRENT_HISTORY_READS) {
      start();
    } else if (gate.queue.length < MAX_QUEUED_HISTORY_READS) {
      gate.queue.push(entry);
    } else {
      const error = new Error('Too many concurrent Codex history requests; retry after the current pages finish.');
      error.code = 'OUTPUT_BACKPRESSURE';
      entry.settled = true;
      reject(error);
    }
  });
}

/** Projects native history through the same item adapter used by live messages. */
export async function codexReadHistoryPagePersistent(stdinData) {
  const { sessionKey, service } = ensureSessionService(stdinData);
  return await scheduleHistoryRead(service, sessionKey, async (assertCurrent) => {
    let observedGeneration = null;
    const assertRuntime = () => {
      assertCurrent();
      if (observedGeneration !== null && service.runtimeGeneration !== observedGeneration) {
        throw historyReadLifecycleError();
      }
    };
    const read = async (method, params) => {
      assertRuntime();
      const response = await service.readOnly(method, params);
      assertRuntime();
      if (observedGeneration === null) observedGeneration = service.runtimeGeneration;
      else if (service.runtimeGeneration !== observedGeneration) throw historyReadLifecycleError();
      return response;
    };
    const input = { threadId: stdinData.threadId, ...stdinData.params };
    const numericLimit = Number(input.limit);
    const requestedLimit = input.limit != null && Number.isFinite(numericLimit)
      ? Math.max(1, Math.trunc(numericLimit))
      : 30;
    let limit = requestedLimit;
    while (true) {
      assertRuntime();
      const page = await readNativeHistoryPage(read, {
        ...input,
        limit,
      });
      assertRuntime();
      if (Buffer.byteLength(JSON.stringify(page), 'utf8') <= MAX_HISTORY_PAGE_BYTES) return page;
      if (page.readMode === 'full' || page.turnCount <= 1 || limit <= 1) {
        const error = new Error('Codex history page exceeds the daemon output size limit');
        error.code = 'RESPONSE_TOO_LARGE';
        throw error;
      }
      assertRuntime();
      limit = Math.max(1, Math.floor(limit / 2));
    }
  });
}

/** Reads verified native child history or status without resuming either thread. */
export async function codexReadSubagentPersistent(stdinData) {
  const { service } = ensureSessionService(stdinData);
  return await readNativeSubagent((method, params) => service.readOnly(method, params), {
    ...stdinData.params, rootThreadId: stdinData.threadId,
  });
}

export async function codexReadThreadPersistent(stdinData) {
  const { fileChangesOnly, ...params } = stdinData?.params ?? {};
  if (fileChangesOnly === true) {
    const { service } = ensureSessionService(stdinData);
    let generation = null;
    let client = null;
    const assertOwner = () => {
      if (retiredSessionServices.has(service) || generation !== null && (service.runtimeGeneration !== generation
          || service.client !== client || ['failed', 'stopped', 'draining'].includes(service.state))) {
        throw new Error('Native session-edits runtime changed; retry the read');
      }
    };
    return await readCodexSessionEdits(async (method, nativeParams) => {
      assertOwner();
      await service.ensureRuntime();
      if (generation === null) { generation = service.runtimeGeneration; client = service.client; }
      assertOwner();
      const response = await service.readOnly(method, nativeParams);
      assertOwner();
      return response;
    }, { threadId: stdinData.threadId ?? params.threadId });
  }
  const result = await codexReadOnlyPersistent('thread/read', { ...stdinData, params });
  if (params.includeTurns !== true || !result?.thread) return result;
  const fileChangeMessages = projectThreadFileChanges(result.thread);
  return { ...result, fileChangeMessages };
}

function hasCustomModelEndpoint({ authMode, modelProvider, nativeConfig }) {
  if (authMode !== 'managed' || !modelProvider || nativeConfig?.model_catalog_json) return false;
  const endpoint = nativeConfig?.model_providers?.[modelProvider]?.base_url;
  if (!endpoint) return false;
  try {
    const { hostname, protocol } = new URL(endpoint);
    return ['https:', 'http:'].includes(protocol) && !/(^|\.)(openai\.com|openai\.azure\.com)\.?$/i.test(hostname);
  } catch {
    return false;
  }
}

export async function codexListModelsPersistent(stdinData = {}, { readModelsCache = readCodexModelsCache } = {}) {
  const session = ensureSessionService(stdinData);
  const { launchOptions } = sessionServices.get(session.sessionKey);
  const response = await codexReadOnlyPersistent('model/list', stdinData, session);
  // A final page cannot tell us which rows an earlier page hid. Also avoid
  // mixing a result from the previous binding with a newly switched account.
  if (stdinData.cursor != null || stdinData.params?.cursor != null || response?.nextCursor != null
      || sessionServices.get(session.sessionKey)?.launchOptions !== launchOptions
      || !hasCustomModelEndpoint(launchOptions)) return response;
  return mergeCachedOfficialModels(response, readModelsCache(launchOptions.codexHome ?? pristineBaseEnv?.CODEX_HOME));
}

export async function codexListSkillsPersistent(stdinData) {
  return await codexReadOnlyPersistent('skills/list', stdinData);
}

export async function codexGetMcpStatusPersistent(stdinData) {
  return await codexReadOnlyPersistent('mcpServerStatus/list', stdinData);
}

export async function codexReloadMcpPersistent(stdinData) {
  return await codexReadOnlyPersistent('config/mcpServer/reload', stdinData);
}

/**
 * A reply that can never be delivered: the request was already answered, the
 * thread released it, or its runtime is gone. Hosts must not ask the user to
 * answer again — the code tells them apart from a correctable rejection.
 */
function interactionNotPending(message) {
  const error = new Error(message);
  error.code = 'INTERACTION_NOT_PENDING';
  return error;
}

/** The runtime that still waits for {@code stdinData.rpcId}, or a not-pending error. */
function serviceAwaitingReply(stdinData) {
  const service = getServiceOrNull(stdinData);
  if (!service) {
    throw interactionNotPending('codex runtime is not connected for this session');
  }
  if (!service.hasPendingInteraction(stdinData.rpcId)) {
    throw interactionNotPending('Codex is no longer waiting for this answer');
  }
  return service;
}

/**
 * A steer refusal the host can act on.
 *
 * The reason is part of the steer receipt contract the webview localizes, so
 * it must name the outcome (no live turn, dead runtime) instead of an internal
 * error code.
 */
function steerRejected(reason, message) {
  const error = new Error(message);
  error.code = reason;
  return error;
}

/** Control operation (bypasses queue): inject a message into the active turn. */
export async function codexSteerPersistent(stdinData) {
  const service = getServiceOrNull(stdinData);
  if (!service) {
    throw steerRejected('runtime_closed', 'codex runtime is not connected for this session');
  }
  const steerKey = stdinData.steerId?.trim();
  if (!steerKey || !stdinData.sessionEpoch || !stdinData.sessionId || stdinData.sessionId !== stdinData.threadId
      || !stdinData.turnId || stdinData.sessionEpoch !== service.sessionEpoch) {
    throw steerRejected('no_active_turn', 'Incomplete or stale Codex steer target');
  }
  if (stdinData.skills != null && (!Array.isArray(stdinData.skills) || stdinData.skills.length)) {
    throw steerRejected('skill_requires_turn', 'Codex skills require a new turn');
  }
  const attachments = stdinData.attachments ?? [];
  if (!Array.isArray(attachments) || attachments.some(file => typeof file?.path !== 'string' || !file.path.trim())) {
    throw steerRejected('attachment_failed', 'Invalid Codex image attachment');
  }
  let steered;
  try {
    steered = await service.steerActiveTurn({
      threadId: typeof stdinData?.threadId === 'string' ? stdinData.threadId.trim() : '',
      turnId: typeof stdinData?.turnId === 'string' ? stdinData.turnId.trim() : '',
      text: stdinData?.message,
      attachments,
      steerUuid: steerKey,
      sessionId: stdinData?.sessionId,
    });
  } catch (error) {
    if (error?.phase === 'notWritten' || error?.code === 'RPC_ERROR') {
      throw steerRejected('no_active_turn', 'Codex refused the steer');
    }
    // A lost response may follow a successful write. Never retry it automatically.
    return { accepted: true, steerId: steerKey, steerUuid: steerKey, deliveryUnconfirmed: true };
  }
  if (!steered) {
    throw steerRejected('no_active_turn', 'Codex has no active turn that can accept a steer');
  }
  // Delivery is reported separately by the scoped native item or the turn terminal.
  return { accepted: true, steerId: steerKey, steerUuid: steerKey };
}

/** Capability probe (bypasses queue): only an active native turn can steer. */
export function codexGetCapabilities(stdinData) {
  const service = getServiceOrNull(stdinData);
  const active = !!(service && service.canSteerActiveTurn({
    threadId: stdinData?.sessionId || stdinData?.threadId || '',
    turnId: typeof stdinData?.turnId === 'string' ? stdinData.turnId.trim() : '',
  }));
  // The probe answers name the active turn, so the webview can tell a fresh
  // answer from a stale one that arrives after the turn changed.
  const operation = service?.activeOperationId ? service.operations?.get(service.activeOperationId) : null;
  return {
    steer: active,
    threadId: operation?.threadId ?? '',
    turnId: operation?.nativeTurnId ?? '',
  };
}

/** Control operation (bypasses queue): reply to a native interaction. */
export async function codexRespondInteractionPersistent(stdinData) {
  const service = serviceAwaitingReply(stdinData);
  const replied = await service.respondInteraction(stdinData.rpcId, stdinData.result ?? {});
  if (!replied) {
    const error = new Error('invalid native Codex interaction result');
    error.code = 'INVALID_INTERACTION_RESULT';
    throw error;
  }
  return typeof replied === 'object' ? replied : { replied: true };
}

/** Control operation (bypasses queue): typed error reply. */
export async function codexRespondInteractionErrorPersistent(stdinData) {
  const service = serviceAwaitingReply(stdinData);
  if (!service.respondInteractionError(stdinData.rpcId, stdinData.code, stdinData.message)) {
    throw interactionNotPending('Unknown or stale Codex interaction');
  }
  return { replied: true };
}

/** Control operation (bypasses queue): stop the active turn. */
export async function codexAbortTurnPersistent(stdinData) {
  const service = getServiceOrNull(stdinData);
  if (!service) {
    return { stopped: false, reason: 'no-runtime' };
  }
  // The user asked this turn to stop, so its auxiliary naming work stops too;
  // a lingering title child would otherwise keep an app-server process alive.
  const entry = sessionServices.get(sessionKeyOf(stdinData));
  const cancelledWait = cancelPendingControls(entry);
  entry.titleAbort?.abort();
  const activeId = service.activeOperationId;
  if (!activeId) {
    const queued = service.queue[0];
    if (!queued && cancelledWait) return { stopped: true, reason: 'cancelled-before-enqueue' };
    return queued ? service.stopOperation(queued.clientOperationId)
      : { stopped: false, reason: 'no-active-operation' };
  }
  return service.stopOperation(activeId);
}

/** Control operation: record desired settings (effectiveness via notification). */
export async function codexUpdateSettingsPersistent(stdinData) {
  const { service, sessionKey, resolveModel } = ensureSessionService(stdinData);
  const entry = sessionServices.get(sessionKey);
  const overrides = stdinData?.settings && typeof stdinData.settings === 'object' ? structuredClone(stdinData.settings) : {};
  if (typeof overrides.model === 'string') overrides.model = resolveModel(overrides.model);
  if (typeof overrides.collaborationMode?.settings?.model === 'string') {
    overrides.collaborationMode.settings.model = overrides.model || resolveModel(overrides.collaborationMode.settings.model);
  }
  const explicitPermissionMode = normalizePermissionMode(overrides.permissionMode ?? stdinData?.permissionMode);
  const previousPermissionMode = entry?.permissionMode || '';
  const effectivePermissionMode = explicitPermissionMode || previousPermissionMode;
  if (entry && explicitPermissionMode) {
    entry.permissionMode = explicitPermissionMode;
  }
  const settings = {
    ...(buildTurnSettings(stdinData, { enforceManualReview: false, resolveModel }) || {}),
    ...overrides,
  };
  // Legacy controls can restore the sandbox and approval preset in either order.
  // Apply the saved choice only in place of a preset's implicit sandbox.
  let selectedSandbox = overrides.sandboxSelection || overrides.sandbox || stdinData?.sandboxSelection || stdinData?.sandbox;
  const preset = settings.approvalPreset || stdinData?.approvalPreset;
  if (!selectedSandbox && !settings.sandboxPolicy && !stdinData?.permissionMode
      && (preset === 'full-access' || preset === 'sandboxed-auto')) {
    selectedSandbox = entry?.baseAccessSettings.selectedSandbox;
    if (selectedSandbox) settings.sandbox = selectedSandbox;
  }
  if (settings.approvalPreset) {
    delete settings.approvalPreset;
    if (preset === 'request') {
      settings.approvalPolicy = 'on-request';
      settings.approvalsReviewer = 'user';
    } else if (preset === 'auto') {
      settings.approvalPolicy = 'on-request';
      settings.approvalsReviewer = 'auto_review';
    } else if (preset === 'sandboxed-auto') {
      settings.approvalPolicy = 'never';
      settings.approvalsReviewer = 'auto_review';
      settings.sandbox ??= 'workspace-write';
    } else if (preset === 'full-access') {
      settings.approvalPolicy = 'never';
      settings.approvalsReviewer = 'auto_review';
      settings.sandbox ??= 'danger-full-access';
    }
  }
  if (settings.sandboxSelection) {
    settings.sandbox = settings.sandboxSelection;
    delete settings.sandboxSelection;
    delete settings.sandboxSource;
  }
  if (typeof settings.collaborationMode === 'string') {
    settings.collaborationMode = {
      mode: settings.collaborationMode,
      settings: {
        model: String(settings.model || service.desiredSettings?.model || service.effectiveSettings?.model || ''),
        reasoning_effort: stdinData?.reasoningEffort || null,
        developer_instructions: stdinData?.developerInstructions ?? null,
      },
    };
  }
  delete settings.permissionMode;
  recordBaseAccessSettings(entry, settings, selectedSandbox);
  if (requiresManualFileReview(effectivePermissionMode)) {
    enforceFileReviewSettings(settings);
  } else if (requiresManualFileReview(previousPermissionMode) && entry?.baseAccessSettings) {
    if (settings.sandbox === undefined && settings.sandboxPolicy === undefined
        && entry.baseAccessSettings.sandbox !== undefined) {
      settings.sandbox = entry.baseAccessSettings.sandbox;
    }
    if (settings.approvalPolicy === undefined && entry.baseAccessSettings.approvalPolicy !== undefined) {
      settings.approvalPolicy = entry.baseAccessSettings.approvalPolicy;
    }
    if (settings.approvalsReviewer === undefined && entry.baseAccessSettings.approvalsReviewer !== undefined) {
      settings.approvalsReviewer = entry.baseAccessSettings.approvalsReviewer;
    }
  }
  delete settings.cwd;
  const { revision } = service.updateSettings(settings);
  return { revision, applied: false };
}

/** Lifecycle: release a thread and drain its relation set. */
export async function codexReleaseThreadPersistent(stdinData) {
  const service = getServiceOrNull(stdinData);
  if (!service) {
    return { released: null };
  }
  const entry = sessionServices.get(sessionKeyOf(stdinData));
  const onlyIfIdle = stdinData?.onlyIfIdle === true;
  // Reject before changing registry/count/title ownership. A busy channel must
  // remain available to its active turn and to a later, non-destructive retry.
  if (onlyIfIdle) {
    if (entry.pendingControls.size) {
      throw new ClassifiedError('SESSION_RUNNING', 'Codex session has pending work and cannot be deleted');
    }
    service.assertIdleForRelease();
  }
  cancelPendingControls(entry);
  invalidateHistoryGate(service);
  const releasing = service.releaseThread(stdinData?.threadId || null, { onlyIfIdle });
  entry?.titleAbort?.abort();
  // An in-flight count must not keep paging (or cold-start) a runtime this
  // release is retiring; release does not bump the runtime generation, so the
  // bound counter would otherwise consider the retired runtime still its own.
  nativeHistoryCounters.delete(service);
  retiredSessionServices.add(service);
  try {
    return await releasing;
  } finally {
    await entry?.titleTask;
    if (sessionServices.get(sessionKeyOf(stdinData))?.service === service) sessionServices.delete(sessionKeyOf(stdinData));
  }
}

/** Lifecycle: tear the runtime down (drain, close, confirm exit). */
export async function codexResetRuntimePersistent(stdinData) {
  const sessionKey = sessionKeyOf(stdinData);
  const entry = sessionServices.get(sessionKey);
  if (!entry) {
    return { reset: false };
  }
  cancelPendingControls(entry);
  entry.titleAbort?.abort();
  nativeHistoryCounters.delete(entry.service);
  invalidateHistoryGate(entry.service);
  // A disposing reset retires the service like a release does; a plain reset
  // keeps it, and its next count legitimately cold-starts the same host.
  if (stdinData?.dispose) retiredSessionServices.add(entry.service);
  await entry.service.resetRuntime({ reason: stdinData?.reason ?? 'requested', dispose: Boolean(stdinData?.dispose) });
  await entry.titleTask;
  if (stdinData?.dispose && sessionServices.get(sessionKey) === entry) {
    sessionServices.delete(sessionKey);
  }
  return { reset: true };
}

/** Read-only: runtime snapshot for heartbeat/status. */
export function getCodexRuntimeSnapshot() {
  const sessions = [];
  for (const [sessionKey, entry] of sessionServices) {
    const snap = entry.service.snapshot();
    sessions.push({
      sessionKey,
      state: snap.state,
      runtimeGeneration: snap.runtimeGeneration,
      runtimePid: snap.runtimePid,
      rootThreadId: snap.rootThreadId,
      busy: snap.busy,
      queueLength: snap.queueLength,
    });
  }
  return {
    sessionCount: sessions.length,
    sessions,
    busy: sessions.some((session) => session.busy),
  };
}

/** Lifecycle: tear down every session runtime (shutdown / idle reaper). */
export async function codexShutdownPersistentRuntimes() {
  const teardowns = [];
  for (const [sessionKey, entry] of [...sessionServices]) {
    cancelPendingControls(entry);
    entry.titleAbort?.abort();
    // Shutdown removes the host too; a count returning from startup or IO must
    // lose ownership before it can ask the retired service to start again.
    nativeHistoryCounters.delete(entry.service);
    invalidateHistoryGate(entry.service);
    retiredSessionServices.add(entry.service);
    teardowns.push(
      Promise.all([entry.service.resetRuntime({ reason: 'shutdown', dispose: true }).catch(() => {}), entry.titleTask])
    );
    sessionServices.delete(sessionKey);
  }
  await Promise.all(teardowns);
  return { shutDown: teardowns.length };
}
