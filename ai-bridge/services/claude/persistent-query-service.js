/**
 * Persistent query service for daemon mode.
 * Keeps Claude Query processes alive across turns to reduce per-request latency.
 */

import {
  isCustomBaseUrl,
  loadClaudeSettings,
  setupApiKey,
  buildWebviewControlledSettingsOverride,
} from '../../config/api-config.js';
import { selectWorkingDirectory } from '../../utils/path-utils.js';
import { buildSessionClaudeConfig, buildSessionClaudeSettingsOverride } from '../../config/session-supplier.js';
import {
  resolveModelFromSettings,
  resolveSdkModelName,
  setModelEnvironmentVariables
} from '../../utils/model-utils.js';
import { canUseTool } from '../../permission-handler.js';
import { buildContentBlocks, loadAttachments } from './attachment-service.js';
import { buildIDEContextPrompt, buildTurnIDEContextPrompt } from '../system-prompts.js';
import { buildQuickFixPrompt } from '../quickfix-prompts.js';
import { registerActiveQueryResult, removeSession } from './message-service.js';
import { normalizePermissionMode } from './permission-mode.js';
import { MAX_SEND_ERROR_LENGTH, prependSdkStderr, redactSecrets, truncateString } from './message-output-filter.js';
import { buildClaudeChatEnv, extractResultError } from './message-utils.js';
import {
  beginRuntimeTurn,
  cleanupStaleAnonymousRuntimes,
  cleanupStaleSessionRuntimes,
  disposeRuntime,
  notifyExpiredResume,
  registerRuntimeSession,
  acquireRuntime,
  applyDynamicControls,
  applyPermissionModeToRuntime,
  buildRuntimeSignature,
  endRuntimeTurn,
  resetCachedQueryFn,
  setCachedQueryFn,
  touchRuntime,
  createTurnSink,
  emitInterTurnEvent,
  emitTaskEvent,
  waitForReaderQuiescent,
  finishForegroundTurn,
  setSteerObserver,
  isRuntimeActive,
  sessionRuntimeLockKey,
  withRuntimeAcquireLock,
} from './runtime-lifecycle.js';
import { parseTaskNotificationXml, buildTaskNotificationEvent, extractTaskNotificationXml } from './task-notification-parser.js';
import { appendSteer } from './steer-ledger.js';
import {
  steerMessagePersistent,
  resetSteerMaps,
  observeSteer,
  settleSteersOnResult,
  settleResidualPendingSteers,
  dumpPendingSteersAsUndeliveredOnAbort,
} from './steer-service.js';
import {
  SESSION_CLEANUP_INTERVAL_MS,
  clearActiveTurnRuntime,
  clearActiveTurnRuntimeIf,
  getActiveTurnRuntime,
  getAllRuntimes,
  getRuntimeForSession,
  getSnapshot,
  resetRegistryState,
  setActiveTurnRuntime,
} from './runtime-registry.js';
import { loadMcpServersConfigAsRecord } from './mcp-status/config-loader.js';
import {
  createTurnState,
  emitUsageTag,
  flushPendingStreamDelta,
  prepareMessageOutput,
  processMessageContent,
  processStreamEvent,
  processToolResultMessages,
  shouldOutputMessage,
} from './stream-event-processor.js';
import { projectTrustFor, settingSourcesFor } from './project-trust.js';
import { resolveStallTimeoutMs, takeWithStallTimeout, trackToolActivity } from './turn-stall-watchdog.js';
import { generateSessionTitle } from '../session-title-service.js';
import { getClaudeCliPathOverride, claudeCliSdkOptions } from '../../utils/claude-cli-path.js';
import { describeRemoteTarget, normalizeRemoteTarget, testRemoteConnection } from '../../utils/ssh-remote.js';
import { withUltracodeSetting } from './ultracode.js';

const SUPPORTED_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

setSteerObserver(observeSteer);

// Individual sends own their cancellation intent. Never keep a session-level
// tombstone that could accidentally cancel a later message in the same chat.
const pendingSends = new Set();

export function matchesClaudeStopTarget(candidate, target = {}) {
  const sessionId = typeof target.sessionId === 'string' ? target.sessionId.trim() : '';
  const epoch = typeof target.runtimeSessionEpoch === 'string' ? target.runtimeSessionEpoch.trim() : '';
  return !!(sessionId || epoch)
    && (!sessionId || (typeof candidate?.sessionId === 'string' && candidate.sessionId.trim() === sessionId))
    && (!epoch || (typeof candidate?.runtimeSessionEpoch === 'string' && candidate.runtimeSessionEpoch.trim() === epoch));
}

export function validateClaudeStopTarget(params = {}, queuedParams = []) {
  if (!matchesClaudeStopTarget(params, params)) {
    throw new Error('Claude stop requires a session ID or runtime session epoch.');
  }
  if (typeof params.runtimeSessionEpoch === 'string' && params.runtimeSessionEpoch.trim()) return;
  const matching = [...pendingSends, ...getAllRuntimes(), ...queuedParams]
    .filter(candidate => (!candidate.closed || candidate.abortPromise || candidate.disposePromise)
      && matchesClaudeStopTarget(candidate, params));
  const epochs = new Set(matching.map(candidate => candidate.runtimeSessionEpoch || ''));
  if (epochs.size > 1) {
    throw new Error('Claude stop is ambiguous across session generations. Specify the runtime session epoch.');
  }
}

function resolveReasoningEffort(params) {
  const effort = typeof params.reasoningEffort === 'string'
    ? params.reasoningEffort.trim()
    : '';
  return SUPPORTED_EFFORT_LEVELS.has(effort) ? effort : undefined;
}

function resolveThinkingTokens(params, settings) {
  if (resolveReasoningEffort(params)) return undefined;

  const alwaysThinkingEnabled = settings?.alwaysThinkingEnabled ?? true;
  const configuredMax = settings?.maxThinkingTokens
    || parseInt(process.env.MAX_THINKING_TOKENS || '0', 10)
    || 10000;

  if (params.disableThinking === true) return 0;
  if (alwaysThinkingEnabled) return configuredMax;
  return undefined;
}

function resolveStreamingEnabled(params, settings) {
  return params.streaming != null
    ? !!params.streaming
    : (settings?.streamingEnabled ?? false);
}

/**
 * Extract text content from a user message object.
 * @param {object} userMessage - User message object from buildUserMessage()
 * @returns {string|null} Extracted text or null
 */
function extractUserMessageText(userMessage) {
  if (!userMessage?.message?.content) return null;
  const content = userMessage.message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const textBlock = content.findLast(b => b.type === 'text');
    return textBlock?.text || null;
  }
  return null;
}

function buildSystemPromptAppend(params) {
  // Only conversation-wide instructions belong in the launch-time prompt.
  // Editor changes must not restart a query that owns background work.
  return buildIDEContextPrompt(null, params.agentPrompt || null);
}

function prependTurnContext(contentBlocks, params) {
  if (!params.openedFiles || typeof params.openedFiles !== 'object') return contentBlocks;
  const context = params.openedFiles.isQuickFix
    ? buildQuickFixPrompt(params.openedFiles, params.message || '')
    : buildTurnIDEContextPrompt(params.openedFiles);
  // Keep the wrapper well-formed even if selected source contains these tags.
  // Java strips this internal block from both live echoes and history replay.
  const escapedContext = context.replace(/<\/?system-reminder>/g, tag => tag.replace('<', '&lt;').replace('>', '&gt;'));
  // Claude Code parses slash commands from the final text block. Keep the
  // user's input and arguments last, after both IDE context and attachments.
  return [{
    type: 'text',
    text: `<system-reminder>\nThe following IDE context applies to the user message below.\n${escapedContext || 'No active editor context is available.'}\n</system-reminder>`,
  }, ...contentBlocks];
}

function resolveRequestModelState(modelId, settingsEnv) {
  const resolvedModelId = resolveModelFromSettings(modelId, settingsEnv);
  return {
    // Exact id, not the family alias - see resolveSdkModelName.
    sdkModelName: resolveSdkModelName(modelId, resolvedModelId),
    resolvedModelId,
  };
}

function buildQueryOptions(workingDirectory, sdkModelName, permissionMode, maxThinkingTokens, reasoningEffort, streamingEnabled, systemPromptAppend, requestedSessionId, mcpServers, modelId, settingsEnv, resolvedModelId, ultracode, childEnv, projectTrusted) {
  const claudeCliOverride = getClaudeCliPathOverride();
  return {
    cwd: workingDirectory,
    permissionMode,
    model: sdkModelName,
    maxTurns: 1000,
    enableFileCheckpointing: true,
    env: buildClaudeChatEnv(childEnv, settingsEnv),
    settings: withUltracodeSetting(buildWebviewControlledSettingsOverride(modelId, settingsEnv, resolvedModelId), ultracode),
    ...(reasoningEffort && { effort: reasoningEffort }),
    ...(maxThinkingTokens !== undefined && { maxThinkingTokens }),
    ...(streamingEnabled && { includePartialMessages: true }),
    additionalDirectories: Array.from(
      new Set(
        [workingDirectory, process.env.IDEA_PROJECT_PATH, process.env.PROJECT_PATH].filter(Boolean)
      )
    ),
    canUseTool,
    settingSources: settingSourcesFor(projectTrusted),
    // bypassPermissions requires this flag per SDK contract (sdk.d.ts: "Must be set to
    // true when using permissionMode: 'bypassPermissions'"). Without it a future SDK
    // version could silently drop bypass and change permission behavior.
    ...(permissionMode === 'bypassPermissions' && { allowDangerouslySkipPermissions: true }),
    ...(mcpServers && { mcpServers }),
    ...claudeCliSdkOptions(claudeCliOverride),
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      ...(systemPromptAppend && { append: systemPromptAppend })
    },
    ...(requestedSessionId && { resume: requestedSessionId })
  };
}

async function buildUserMessage(params, withAttachments, requestedSessionId) {
  if (withAttachments) {
    const attachments = await loadAttachments({ attachments: params.attachments || [] });
    const contentBlocks = await buildContentBlocks(attachments, params.message || '');
    return {
      type: 'user',
      session_id: requestedSessionId || '',
      parent_tool_use_id: null,
      message: { role: 'user', content: prependTurnContext(contentBlocks, params) }
    };
  }

  const userText = (params.message || '').trim() || '[Empty message]';
  return {
    type: 'user',
    session_id: requestedSessionId || '',
    parent_tool_use_id: null,
    message: { role: 'user', content: prependTurnContext([{ type: 'text', text: userText }], params) }
  };
}

async function buildRequestContext(params, withAttachments, overrides = {}) {
  const supplier = buildSessionClaudeConfig(params.supplierId);
  if (!supplier) setupApiKey();

  const baseUrl = process.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_API_URL || '';
  if (isCustomBaseUrl(baseUrl)) {
    console.debug('[DEBUG] Custom Base URL detected');
  }

  const requestedSessionId = (typeof params.sessionId === 'string' && params.sessionId.trim() !== '')
    ? params.sessionId.trim()
    : null;
  const runtimeSessionEpoch = (typeof params.runtimeSessionEpoch === 'string' && params.runtimeSessionEpoch.trim() !== '')
    ? params.runtimeSessionEpoch.trim()
    : null;

  // A remote session works in a folder of the SSH host, which does not exist here.
  const remoteTarget = normalizeRemoteTarget(params.remoteTarget);
  const workingDirectory = remoteTarget ? remoteTarget.remoteDir : selectWorkingDirectory(params.cwd || null);
  if (!remoteTarget) {
    try {
      process.chdir(workingDirectory);
    } catch (error) {
      console.error('[WARNING] Failed to change process.cwd():', error.message);
    }
  }

  const settings = overrides.settings ?? supplier?.settings ?? loadClaudeSettings();
  const modelId = params.model || null;
  const { sdkModelName, resolvedModelId } = resolveRequestModelState(modelId, settings?.env);
  setModelEnvironmentVariables(resolvedModelId, modelId, settings?.env, supplier?.env ?? process.env);

  const permissionMode = normalizePermissionMode(params.permissionMode);
  const streamingEnabled = resolveStreamingEnabled(params, settings);
  const reasoningEffort = resolveReasoningEffort(params);
  const maxThinkingTokens = resolveThinkingTokens(params, settings);
  const systemPromptAppend = buildSystemPromptAppend(params);

  // Trust follows the IDE project in both cases, so every request of a session
  // (send, context usage, side question) agrees on the CLI's setting sources.
  const projectTrusted = remoteTarget
    ? projectTrustFor(params.projectTrusted, params.cwd, selectWorkingDirectory(params.cwd || null))
    : projectTrustFor(params.projectTrusted, params.cwd, workingDirectory);
  // Local MCP servers would be started on the remote host, where their commands
  // and paths do not exist. The remote CLI loads its own MCP configuration.
  const mcpServers = remoteTarget ? undefined : await loadMcpServersConfigAsRecord(workingDirectory, projectTrusted);

  const options = buildQueryOptions(
    workingDirectory, sdkModelName, permissionMode,
    maxThinkingTokens, reasoningEffort, streamingEnabled, systemPromptAppend, requestedSessionId,
    mcpServers, modelId, settings?.env, resolvedModelId, params.ultracode, supplier?.env, projectTrusted
  );
  options.settings = buildSessionClaudeSettingsOverride(supplier, options.settings);
  if (remoteTarget) {
    // IDE project folders are local paths; the remote CLI only gets its own folder.
    options.additionalDirectories = [workingDirectory];
    delete options.pathToClaudeCodeExecutable;
    delete options.spawnClaudeCodeProcess;
  }

  const userMessage = await buildUserMessage(params, withAttachments, requestedSessionId);

  const runtimeSignature = buildRuntimeSignature(
    options, systemPromptAppend, streamingEnabled, runtimeSessionEpoch, modelId, supplier?.revision, remoteTarget
  );
  console.log('[LIFECYCLE] buildRequestContext sessionId=' + (requestedSessionId || '(new)')
    + ' epoch=' + (runtimeSessionEpoch || '(none)')
    + (remoteTarget ? ' remote=' + describeRemoteTarget(remoteTarget) : '')
    + ' signature=' + runtimeSignature);

  return {
    requestedSessionId,
    runtimeSessionEpoch,
    executionScope: params.executionScope,
    supplier,
    streamingEnabled,
    options,
    userMessage,
    sdkModelName,
    modelId, // Original model ID from params, may contain [1m] suffix
    resolvedModelId,
    permissionMode,
    maxThinkingTokens,
    reasoningEffort,
    ultracode: typeof params.ultracode === 'boolean' ? params.ultracode : undefined,
    remoteTarget,
    runtimeSignature
  };
}

// Background cleanup of every idle runtime, including anonymous runtimes created
// before Claude returns a session ID. Guard against overlapping disposal sweeps.
let _runtimeCleanupInFlight = false;
const _runtimeCleanupTimer = setInterval(async () => {
  if (_runtimeCleanupInFlight) return;
  _runtimeCleanupInFlight = true;
  try {
    await cleanupStaleAnonymousRuntimes({ registerActiveQueryResult, removeSession });
    await cleanupStaleSessionRuntimes({ registerActiveQueryResult, removeSession });
  } catch (error) {
    console.error('[DAEMON] Idle runtime cleanup failed:', error?.message || error);
  } finally {
    _runtimeCleanupInFlight = false;
  }
}, SESSION_CLEANUP_INTERVAL_MS);
// unref() so the timer does not prevent natural process exit
_runtimeCleanupTimer.unref();

  async function executeTurn(runtime, requestContext, turnMeta) {
  if (!runtime || runtime.closed) {
    const err = runtime?.terminalError || new Error('Runtime is closed');
    err.runtimeTerminated = true;
    throw err;
  }
  if (runtime.abortPromise) throw new Error('Turn aborted');

  setActiveTurnRuntime(runtime);
  console.log('[LIFECYCLE] executeTurn sessionId=' + (requestContext.requestedSessionId || runtime.sessionId || '(new)')
    + ' epoch=' + (requestContext.runtimeSessionEpoch || runtime.runtimeSessionEpoch || '(none)'));

  const turnState = createTurnState(requestContext, runtime);
  if (turnMeta) {
    turnMeta.state = turnState;
  }

  try {
    beginRuntimeTurn(runtime);
    // Scope the abort flag to the turn that aborted: it is set by
    // abortCurrentTurn and must not carry into a fresh turn started right
    // after an interrupt, or sendInternal would misclassify the new turn's
    // failures (e.g. "Runtime is closed" on a disposed runtime) as a graceful
    // "User interrupted" and silently swallow the user's message.
    runtime.abortRequested = false;

    // Wait until the perpetual reader has drained the SDK pipe and parked with
    // no CLI run in flight BEFORE opening the sink or sending the user message.
    // Because the user message is not enqueued yet, nothing in the pipe can be a
    // response to it, so anything still buffered is prior-turn tail (a still-
    // in-flight background run_in_background, #1305) and routes inter-turn
    // instead of into this turn's sink — where its output, and worse its closing
    // result, would be misattributed and seed the one-behind shift (#1410). The
    // CLI would queue our send behind an in-flight run anyway, so this adds no
    // latency; it only aligns the daemon's accounting with the CLI's order.
    // Resolves on quiescence, on dispose (abort stays responsive), or a 120s
    // protocol-anomaly backstop.
    await waitForReaderQuiescent(runtime);
    // Stop may have failed a still-null sink while native interrupt is pending.
    // Do not open a new sink or enqueue after that cancellation intent.
    if (runtime.closed || runtime.abortRequested || runtime.abortPromise) {
      throw new Error('Turn aborted');
    }

    // Create and register turnSink after beginRuntimeTurn to avoid race
    // (ensures executeTurn is ready to consume before perpetual reader can push)
    runtime.turnSink = createTurnSink();
    // Open the steer window only after the sink exists. Any steer still pending
    // from a previous turn (a cross-turn race the turn-end settle missed) is
    // settled with a terminal receipt before resetSteerMaps clears it, so the
    // webview row never silently sticks in `steering` (design §3.1: four states
    // all visible). Then drop the per-turn bookkeeping.
    settleResidualPendingSteers(runtime, 'cancel_refused_disposed');
    resetSteerMaps(runtime);
    runtime.steerWindowOpen = true;
    if (runtime.permissionModeState) {
      runtime.permissionModeState.executionScope = requestContext.executionScope || '';
    }

    console.log('[MESSAGE_START]');
    runtime.inputStream.enqueue(requestContext.userMessage);

    const stallTimeoutMs = resolveStallTimeoutMs();
    const pendingToolUseIds = new Set();

    while (true) {
      let next;
      try {
        // Receive message from perpetual reader via turnSink
        // (perpetual reader owns runtime.query.next()). A stalled upstream would
        // otherwise leave this wait, and every request queued behind it, hanging.
        next = await takeWithStallTimeout(runtime.turnSink, {
          timeoutMs: stallTimeoutMs,
          hasToolInFlight: () => pendingToolUseIds.size > 0,
        });
      } catch (error) {
        const wrapped = new Error(error?.message || String(error));
        if (error?.code) wrapped.code = error.code;
        wrapped.runtimeTerminated = true;
        wrapped.resumeExpiredNotified = error?.resumeExpiredNotified === true;
        throw wrapped;
      }

      if (next.done) {
        const err = new Error('Claude session stream ended unexpectedly');
        err.runtimeTerminated = true;
        throw err;
      }

      touchRuntime(runtime);
      const msg = next.value;

      if (!msg?.parent_tool_use_id) {
        trackToolActivity(pendingToolUseIds, msg);
      }

      if (turnState.streamingEnabled && !turnState.streamStarted) {
        process.stdout.write('[STREAM_START]\n');
        turnState.streamStarted = true;
      }

      // Subagent (sidechain) messages carry a non-null parent_tool_use_id pointing
      // at the main turn's Agent/Task tool_use. Their detailed thinking and tool
      // calls belong to the sidechain transcript, which the frontend loads
      // separately via onSubagentHistoryLoaded - so never emit them into the main
      // session stream, otherwise the subagent's internals pollute the main chat.
      // task_notification (type:'system') has no parent_tool_use_id and is preserved.
      if (msg?.parent_tool_use_id) {
        continue;
      }

      // A result with task-notification origin belongs to a background follow-up
      // rather than the user message currently being consumed. The SDK forwards
      // this provenance specifically so hosts can keep it out of the main turn.
      if (msg?.type === 'result' && msg.origin?.kind === 'task-notification') {
        console.log('[LIFECYCLE] Skipping task-notification result for active user turn');
        // The skipped result closes a background follow-up whose assistant body
        // may already have flowed through this turn's sink (rendered into the
        // active turn). Emit session_updated so Java schedules a JSONL reload
        // that makes the follow-up content reachable and correctly attributed —
        // without letting this result end the turn (the #1410 one-behind lesson).
        emitInterTurnEvent(runtime);
        continue;
      }

      // In-turn task-notification: a background agent that finishes while the
      // main turn is still live delivers its report as a <task-notification>
      // XML, either in a plain user message's content or a queued_command
      // attachment's prompt — not as an SDK event. Synthesize the
      // task_notification the SDK no longer emits and continue, so the report
      // reaches the frontend subagent card and the raw XML never leaks into the
      // [MESSAGE] stream (which would only render as an opaque user message).
      // The frontend also recovers these from history on its own.
      const taskNotificationXml = extractTaskNotificationXml(msg);
      if (taskNotificationXml !== null) {
        const parsed = parseTaskNotificationXml(taskNotificationXml);
        const event = buildTaskNotificationEvent(parsed);
        if (event && runtime.sessionId) {
          console.log('[LIFECYCLE] In-turn task-notification message for sessionId=' + runtime.sessionId + ', toolUseId=' + parsed.toolUseId + ', status=' + event.status);
          emitTaskEvent(runtime.sessionId, event, runtime.runtimeSessionEpoch);
        } else if (!event) {
          console.log('[LIFECYCLE] In-turn task-notification message could not be parsed (no tool_use_id or non-terminal status), consuming silently');
        } else {
          console.log('[LIFECYCLE] In-turn task-notification message for anonymous runtime, consuming silently');
        }
        continue;
      }

      if (msg?.type === 'stream_event' && turnState.streamingEnabled) {
        turnState.hasStreamEvents = true;
        processStreamEvent(msg, turnState);
        continue;
      }

      if (!prepareMessageOutput(msg, turnState)) continue;
      const outputMessage = shouldOutputMessage(msg, turnState);
      if (outputMessage) {
        console.log('[MESSAGE]', JSON.stringify(msg));
      }

      processMessageContent(msg, turnState, outputMessage);
      // Emit usage tag for assistant messages.
      // IMPORTANT: This is the authoritative source for token usage, NOT the accumulatedUsage.
      // The assistant message's usage field contains the correct cumulative total.
      // In streaming mode, this overwrites any intermediate [USAGE] values sent during streaming.
      // The Java backend (ClaudeMessageHandler.handleAssistantMessage) relies on this for correct totals.
      emitUsageTag(msg);
      processToolResultMessages(msg);

      // A result-only turn has no init frame. Publish its session before
      // flushing early steer receipts, without rebinding an existing session.
      if ((msg?.type === 'system' || (msg?.type === 'result' && !runtime.sessionId)) && msg.session_id) {
        turnState.finalSessionId = msg.session_id;
        if (runtime.lastEmittedSessionId !== msg.session_id) {
          runtime.lastEmittedSessionId = msg.session_id;
          console.log('[SESSION_ID]', msg.session_id);
          registerRuntimeSession(runtime, msg.session_id, { registerActiveQueryResult, removeSession });
        }
      }

      if (msg?.type === 'result') {
        // Settle pending steers before either terminal path: both the success
        // break and the is_error throw go through here. On success the outcome
        // travels in turnMeta for the caller (D9 conditional dispose); on error
        // the original error text is thrown unchanged below.
        const steerOutcome = await settleSteersOnResult(runtime, msg);
        if (turnMeta) {
          turnMeta.needsDispose = steerOutcome.needsDispose;
        }
        if (msg.is_error) {
          // The SDK puts the real error text in msg.errors (array), not in
          // result/message — extractResultError covers all three so the true
          // failure reaches the UI instead of a generic fallback. Error text
          // takes precedence even if Stop landed during settlement.
          throw new Error(extractResultError(msg));
        }
        if (steerOutcome.deferredToAbort) {
          // Stop landed during settlement: the abort path owns the terminal
          // result. Throw so sendInternal's catch emits its abort terminal
          // instead of the success:true below.
          throw new Error('Turn aborted');
        }
        // A result belongs to the active user turn unless the SDK explicitly marks
        // it as a background task follow-up above. Result-only turns are valid.
        break;
      }
    }

    if (turnState.streamingEnabled && turnState.streamStarted && !turnState.streamEnded) {
      // NOTE: Do NOT emit accumulatedUsage at stream end.
      // The assistant message's usage (sent via emitUsageTag above) is the authoritative final value.
      // Emitting accumulatedUsage here would send a redundant or potentially stale value.
      process.stdout.write('[STREAM_END]\n');
      turnState.streamEnded = true;
    }

    const finalSessionId = turnState.finalSessionId || runtime.sessionId || requestContext.requestedSessionId || '';
    if (finalSessionId) {
      registerRuntimeSession(runtime, finalSessionId, { registerActiveQueryResult, removeSession });
    }

    console.log('[MESSAGE_END]');
    console.log(JSON.stringify({
      success: true,
      sessionId: finalSessionId
    }));

    // Fire-and-forget: generate AI title for new sessions (not resumes).
    // titleGenerationAttempted prevents duplicate calls when a second message
    // arrives before the first Haiku API response completes.
    // The flag is reset if generateSessionTitle reports a transient failure
    // so a future turn may retry; permanent skips (e.g. CLI login mode) keep
    // the flag set to avoid endless retries.
    if (!requestContext.requestedSessionId && finalSessionId && !runtime.titleGenerationAttempted) {
      runtime.titleGenerationAttempted = true;
      const userMessageText = extractUserMessageText(requestContext.userMessage);
      if (userMessageText) {
        generateSessionTitle(userMessageText, finalSessionId, requestContext.options.cwd, requestContext.supplier)
          .then((completed) => {
            if (!completed) {
              runtime.titleGenerationAttempted = false;
            }
          })
          .catch(() => {
            runtime.titleGenerationAttempted = false;
          });
      }
    }
  } finally {
    // Close the steer window before releasing the foreground sink: no new
    // steer may be injected into a turn that is ending.
    runtime.steerWindowOpen = false;
    // Reader disconnect / stall can end the turn without reaching the result
    // branch, leaving steers pending that no cancel ever answered. Settle them
    // as undelivered (never requeued) with the shared settledSteerUuids set so an
    // abort or result settlement cannot emit a second terminal for the same uuid.
    // A leftover pending steer here means the CLI may still hold it, so mark the
    // runtime for disposal (the "cancel_refused_disposed" reason must be true).
    if (settleResidualPendingSteers(runtime, 'cancel_refused_disposed') && turnMeta) {
      turnMeta.needsDispose = true;
    }
    endRuntimeTurn(runtime);
    if (runtime.permissionModeState) {
      runtime.permissionModeState.executionScope = '';
    }
    // Release the result's successor only after the terminal output above.
    finishForegroundTurn(runtime);
    // Only clear if this runtime still owns the pointer (not cleared by abort)
    clearActiveTurnRuntimeIf(runtime);
  }
}

function emitSendError(runtime, error, requestContext) {
  const payload = {
    success: false,
    error: redactSecrets(error?.message || String(error)),
    details: {}
  };

  if (error?.code) payload.details.code = error.code;
  // Stack traces and SDK stderr can carry Authorization headers, Bearer
  // tokens, or sk-/ghp_ keys when the SDK throws on auth errors. Redact
  // these before they reach the UI / Java logs.
  if (error?.stack) payload.details.stack = redactSecrets(truncateString(error.stack, 2000));

  if (runtime?.stderrLines?.length) {
    const sdkErrorText = redactSecrets(runtime.stderrLines.slice(-10).join('\n'));
    payload.error = prependSdkStderr(payload.error, sdkErrorText);
    payload.details.sdkError = sdkErrorText;
  }

  payload.error = truncateString(payload.error, MAX_SEND_ERROR_LENGTH);

  // The error payload is emitted on three channels intentionally:
  //   1. stderr ([SEND_ERROR] tag) — captured by Java's stderrLines for diagnostics
  //   2. stdout ([SEND_ERROR] tag) — picked up by ClaudeStreamAdapter to surface
  //      the error in the chat UI without waiting for the [MESSAGE_END] envelope
  //   3. stdout (raw JSON) — the canonical request-result line consumed by the
  //      daemon's request demuxer to complete the active CompletableFuture
  // Removing any one of these breaks either logging, UX, or request completion.
  const serialized = JSON.stringify(payload);
  console.error('[SEND_ERROR]', serialized);
  console.log('[SEND_ERROR]', serialized);
  console.log(serialized);
}

function applyExactModelForContextUsage(requestContext) {
  const exactModelId = typeof requestContext?.resolvedModelId === 'string'
    ? requestContext.resolvedModelId.trim()
    : '';

  if (!exactModelId) {
    return requestContext;
  }

  return {
    ...requestContext,
    sdkModelName: exactModelId,
    options: {
      ...requestContext.options,
      model: exactModelId,
    },
  };
}

/**
 * Decide whether the existing runtime must be recreated to honor the requested model.
 *
 * The Claude SDK's `setModel()` can swap model names on an existing runtime, but it
 * CANNOT change the context-window limit. The `[1m]` suffix on a modelId selects the
 * 1M-token context window — toggling it requires building a new runtime from scratch.
 *
 * Two recreate conditions:
 *   - contextWindowChanged: the request's [1m] state differs from the runtime's
 *   - runtimeModelUnknown: caller specified a model but the runtime has no
 *     tracked modelId (e.g. a prewarmed runtime created without a model), so
 *     we cannot prove the existing window limit is correct.
 *
 * @param {object|null} runtime - The existing runtime (or null if none).
 * @param {string|null} modelId - The requested model ID, may carry the `[1m]` suffix.
 * @returns {boolean} True if the runtime must be disposed and recreated.
 */
function shouldRecreateRuntimeForModel(runtime, modelId) {
  if (!runtime) return false;
  const requestedHas1M = modelId?.includes('[1m]') ?? false;
  const runtimeModelId = runtime.modelId || null;
  const runtimeHas1M = runtimeModelId?.includes('[1m]') ?? false;
  const contextWindowChanged = requestedHas1M !== runtimeHas1M;
  const runtimeModelUnknown = !!modelId && !runtimeModelId;
  return contextWindowChanged || runtimeModelUnknown;
}

/**
 * Whether an existing runtime loaded different setting sources than this request may load.
 *
 * The send path rebuilds such a runtime through the runtime signature. The /context fast path
 * skips buildRequestContext, so it compares the trust here: otherwise a runtime started while
 * the project was trusted would keep its project MCP servers after the trust is revoked.
 *
 * @param {object|null} runtime - The runtime the fast path would reuse.
 * @param {object} params - The context usage request ({ cwd, projectTrusted }).
 * @returns {boolean} True if the runtime must be disposed and recreated.
 */
function shouldRecreateRuntimeForTrust(runtime, params) {
  if (!runtime || runtime.closed) return false;
  // A status read without the target must not rebuild a remote runtime locally.
  if (runtime.remoteTarget && !params?.remoteTarget) return false;
  const workingDirectory = selectWorkingDirectory(params?.cwd || null);
  const requested = settingSourcesFor(projectTrustFor(params?.projectTrusted, params?.cwd, workingDirectory));
  const current = Array.isArray(runtime.settingSources) ? runtime.settingSources : [];
  return requested.length !== current.length || requested.some((source, index) => source !== current[index]);
}

/**
 * Temporarily set `CLAUDE_CODE_DISABLE_1M_CONTEXT` for the duration of `operation`.
 *
 * NOT concurrency-safe: mutates a process-global env var. If two callers run in
 * parallel the second one captures the first one's mutation as its "original"
 * and will fail to restore the true baseline. Callers must serialize on the
 * daemon's request queue (which is already single-threaded per process) and
 * MUST NOT wrap parallel operations.
 */
async function withScopedContextWindowPreference(modelId, operation) {
  const envKey = 'CLAUDE_CODE_DISABLE_1M_CONTEXT';
  const hadOriginalValue = Object.prototype.hasOwnProperty.call(process.env, envKey);
  const originalValue = process.env[envKey];
  const disable1MContext = typeof modelId === 'string'
    && modelId.trim() !== ''
    && !modelId.includes('[1m]');

  if (disable1MContext) {
    process.env[envKey] = '1';
  } else {
    delete process.env[envKey];
  }

  try {
    return await operation();
  } finally {
    if (hadOriginalValue) {
      process.env[envKey] = originalValue;
    } else {
      delete process.env[envKey];
    }
  }
}

async function sendInternal(params, withAttachments) {
  const safeParams = params || {};
  // Registration must precede the first await: Stop can arrive while settings,
  // attachments, SDK loading, or runtime initialization are still in progress.
  const pendingSend = {
    sessionId: safeParams.sessionId,
    runtimeSessionEpoch: safeParams.runtimeSessionEpoch,
    cancelled: false,
  };
  pendingSends.add(pendingSend);
  const turnMeta = { state: null };
  let runtime = null;
  let requestContext = null;
  const sendStartTime = Date.now();
  try {
    requestContext = await buildRequestContext(safeParams, withAttachments);
    if (pendingSend.cancelled) {
      await pendingSend.abortPromise;
      return { outcome: 'cancelled' };
    }
    runtime = await acquireRuntime(requestContext, { registerActiveQueryResult, removeSession });
    if (pendingSend.cancelled) {
      await abortRuntime(runtime);
      return { outcome: 'cancelled' };
    }
    await executeTurn(runtime, requestContext, turnMeta);
    // Retire a query with unresolved delivery after a transport failure.
    if (runtime && !runtime.closed && turnMeta.needsDispose === true) {
      await disposeRuntime(runtime, { removeSession });
    }
    return { outcome: 'completed' };
  } catch (error) {
    // Only clear if this runtime still owns the pointer (not cleared by abort)
    clearActiveTurnRuntimeIf(runtime);

    const elapsedMs = Date.now() - sendStartTime;

    const abortCompletion = runtime?.abortRequested === true && runtime.abortPromise
      || pendingSend.cancelled && pendingSend.abortPromise;
    const abortRequested = !!abortCompletion;
    let wasAborted = false;
    if (abortRequested) {
      try {
        // Failing the turn sink only unblocks the reader. A native interrupt
        // acknowledgement and successful cleanup establish cancellation.
        const result = await abortCompletion;
        wasAborted = result?.stopped === true;
      } catch (abortError) {
        error = abortError;
      }
    }

    if (turnMeta.state?.streamingEnabled && turnMeta.state?.streamStarted && !turnMeta.state?.streamEnded) {
      flushPendingStreamDelta(turnMeta.state);
      process.stdout.write('[STREAM_END]\n');
      turnMeta.state.streamEnded = true;
    }

    let expiredResume = false;
    if (wasAborted) {
      // Graceful abort — output a clean result instead of SEND_ERROR so Java side
      // does not show an error toast. Also emit elapsed time like Codex does.
      console.log(JSON.stringify({
        success: false,
        error: 'User interrupted',
        elapsedMs
      }));
    } else {
      expiredResume = notifyExpiredResume(requestContext, error, runtime);
      emitSendError(runtime, error, requestContext);
    }

    // Failed resumes and transport failures must retire their query.
    if (runtime && !runtime.closed && !abortRequested
        && (error?.runtimeTerminated || expiredResume || turnMeta.needsDispose === true)) {
      await disposeRuntime(runtime, { removeSession });
    }
    return wasAborted
      ? { outcome: 'cancelled' }
      : { outcome: 'failed', error: redactSecrets(error?.message || String(error)) };
  } finally {
    pendingSends.delete(pendingSend);
  }
}

/**
 * Inject a steer into the running foreground turn. Owns the two deps
 * steerMessagePersistent needs: buildUserMessage (module-private here) and the
 * per-session ledger writer. Returns the same {accepted, reason?} shape.
 */
export async function steerPersistent(params = {}) {
  return steerMessagePersistent(params, { buildUserMessage, appendSteer });
}

export async function sendMessagePersistent(params = {}) {
  return sendInternal(params, false);
}

export async function sendMessageWithAttachmentsPersistent(params = {}) {
  return sendInternal(params, true);
}

export async function preconnectPersistent(params = {}) {
  const safeParams = params || {};
  const requestContext = await buildRequestContext(safeParams, false);
  console.log('[LIFECYCLE] preconnectPersistent epoch=' + (requestContext.runtimeSessionEpoch || '(none)'));
  await acquireRuntime(requestContext, { registerActiveQueryResult, removeSession });
}

export async function resetRuntimePersistent(params = {}) {
  const runtimeSessionEpoch = typeof params === 'string'
    ? params
    : (params?.runtimeSessionEpoch || null);

  console.log('[LIFECYCLE] resetRuntimePersistent targetEpoch=' + (runtimeSessionEpoch || '(all-runtimes)'));

  const runtimes = getAllRuntimes();

  for (const runtime of runtimes) {
    if (!runtimeSessionEpoch || runtime.runtimeSessionEpoch === runtimeSessionEpoch) {
      await disposeRuntime(runtime, { removeSession });
    }
  }
}

/**
 * Hot-swap the permission mode of a live runtime mid-conversation.
 *
 * Finds the runtime backing the given session and calls the SDK's
 * setPermissionMode() plus updates the reactive permissionModeState that the
 * PreToolUse hook reads on every tool call. Subsequent tool invocations in the
 * current turn therefore honor the new mode immediately — no runtime restart
 * and no need to wait for the next user message.
 *
 * This is invoked via the daemon's command-queue bypass, so it may execute
 * while another turn's processRequest is active (activeRequestId set). Any
 * console.log/error here would be tagged with that turn's id and corrupt its
 * stdout stream, so logging goes to the original stderr writer and no result
 * JSON is emitted to stdout — the caller's done signal is the only response.
 *
 * When no live runtime exists yet (e.g. before the first message, or the daemon
 * is recycling the runtime), this is a no-op: the next send_message already
 * carries the requested mode via buildRequestContext.
 *
 * @param {object} params - { sessionId?: string, runtimeSessionEpoch?: string, permissionMode?: string }
 */
export async function setPermissionModePersistent(params = {}) {
  const safeParams = params || {};
  const sessionId = safeParams.sessionId || null;
  const epoch = safeParams.runtimeSessionEpoch || null;
  const targetPermissionMode = normalizePermissionMode(safeParams.permissionMode);

  const log = (msg) => {
    const w = process.stderr._originalStderrWrite;
    if (typeof w === 'function') {
      w(`[LIFECYCLE] ${msg}\n`, 'utf8');
    } else {
      process.stderr.write(`[LIFECYCLE] ${msg}\n`);
    }
  };

  let runtime = null;
  if (sessionId) {
    runtime = getRuntimeForSession(sessionId);
  }
  // Fall back to the active turn runtime when it belongs to the same session,
  // covering the brief window before the session id is promoted onto the runtime.
  if (!runtime || runtime.closed) {
    const active = getActiveTurnRuntime();
    if (active && !active.closed && (!sessionId || active.sessionId === sessionId)) {
      runtime = active;
    }
  }

  if (!runtime || runtime.closed) {
    log(`setPermissionModePersistent skipped: no live runtime sessionId=${sessionId || '(none)'}`
      + ` epoch=${epoch || '(none)'} mode=${targetPermissionMode}`);
    return;
  }

  if (epoch && runtime.runtimeSessionEpoch !== epoch) {
    log(`setPermissionModePersistent skipped: runtime epoch mismatch sessionId=${sessionId || '(none)'}`
      + ` expected=${epoch} actual=${runtime.runtimeSessionEpoch || '(none)'} mode=${targetPermissionMode}`);
    return;
  }

  // Transition mechanics are centralized in applyPermissionModeToRuntime so the
  // hook path, applyDynamicControls, and this daemon entry point follow one rule
  // set: a Full Auto (bypassPermissions) transition marks the runtime for rebuild
  // (allowDangerouslySkipPermissions is a spawn-time argv flag that a live
  // setPermissionMode() control request can neither add nor remove), while other
  // modes switch live via the SDK and leave local state untouched on rejection —
  // the next send_message re-applies the requested mode via buildRequestContext.
  const bypassBitChanged =
    (targetPermissionMode === 'bypassPermissions')
      !== (runtime.currentPermissionMode === 'bypassPermissions');
  const applied = await applyPermissionModeToRuntime(runtime, targetPermissionMode);
  if (runtime.closed
      || (sessionId && getRuntimeForSession(sessionId) !== runtime)
      || (!sessionId && getActiveTurnRuntime() !== runtime)) {
    log(`setPermissionModePersistent ignored stale runtime result sessionId=${sessionId || '(none)'}`
      + ` epoch=${epoch || '(none)'} mode=${targetPermissionMode}`);
    return;
  }
  if (!applied) {
    log(`setPermissionMode failed, local state left unchanged (will resync next turn):`
      + ` sessionId=${sessionId || '(none)'} epoch=${epoch || '(none)'}`
      + ` mode=${targetPermissionMode}`);
    return;
  }

  if (bypassBitChanged) {
    log(`setPermissionModePersistent: bypass bit changed to ${targetPermissionMode};`
      + ` runtime marked for rebuild on next send sessionId=${sessionId || '(none)'}`
      + ` epoch=${epoch || '(none)'}`);
    return;
  }

  log(`setPermissionModePersistent applied sessionId=${sessionId || '(none)'}`
    + ` epoch=${epoch || '(none)'} mode=${targetPermissionMode}`);
}

export async function abortCurrentTurn() {
  // Atomic swap: clear first to prevent double-disposal from rapid abort calls.
  // JS is single-threaded so assignment is atomic — only the first caller gets
  // a non-null runtime, subsequent callers see null and exit early.
  const runtime = getActiveTurnRuntime();
  if (!runtime) return;
  return abortRuntime(runtime);
}

/** Stop one session's foreground turn and native background workflows. */
export async function abortTurnPersistent(params = {}) {
  validateClaudeStopTarget(params);
  const matchingSends = [...pendingSends].filter(send => matchesClaudeStopTarget(send, params));
  for (const send of matchingSends) send.cancelled = true;
  const runtime = [...getAllRuntimes()].find(candidate => (!candidate.closed || candidate.abortPromise || candidate.disposePromise)
    && matchesClaudeStopTarget(candidate, params));
  // An unsent request is cancellable locally: its token prevents input from
  // ever reaching the SDK. Submitted work still needs native acknowledgement.
  const completions = new Set(matchingSends.map(send => send.abortPromise).filter(Boolean));
  if (runtime) completions.add(abortRuntime(runtime));
  const abortPromise = completions.size
    ? Promise.all(completions).then(results => ({ stopped: results.some(result => result.stopped) }))
    : Promise.resolve({ stopped: matchingSends.length > 0 });
  // Preserve the exact cancellation outcome even if acquisition/setup throws
  // before its runtime can be assigned to sendInternal's local variable.
  // Repeated Stop must not replace an in-progress/failed native cancellation
  // with a local success merely because disposal has already set closed=true.
  for (const send of matchingSends) send.abortPromise ||= abortPromise;
  return abortPromise;
}

async function withAbortTimeout(operation, timeoutMs, message) {
  let timeout;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function abortRuntime(runtime) {
  if (runtime.abortPromise) return runtime.abortPromise;
  console.log('[LIFECYCLE] abortCurrentTurn epoch=' + (runtime.runtimeSessionEpoch || '(none)'));

  // Every pending steer is undelivered once the process is destroyed. Do this
  // past the idempotence gate but before clearing the sink: the shared
  // settledSteerUuids set dedups against any result-path settlement, so each
  // uuid gets exactly one terminal receipt even on a result/abort race.
  dumpPendingSteersAsUndeliveredOnAbort(runtime);

  // Clear turnSink first to stop incoming messages, then fail it to unblock waiting take()
  const sinkToClose = runtime.turnSink;
  runtime.turnSink = null;

  if (sinkToClose) {
    sinkToClose.fail(new Error('Turn aborted'));
  }

  // Mark abort after sink is cleared
  runtime.abortRequested = true;

  clearActiveTurnRuntimeIf(runtime);

  runtime.abortPromise = (async () => {
    let failure;
    try {
      if (typeof runtime.query?.interrupt !== 'function') {
        throw new Error('The running Claude SDK cannot acknowledge native cancellation. Update Claude in Settings > Dependencies.');
      }
      // Native interrupt covers foreground and background work. Cancel queued
      // input too on SDKs that support it; close remains the final cleanup step.
      await withAbortTimeout(runtime.query.interrupt({ cancelQueued: true }), 5000,
        'Claude did not acknowledge native cancellation within 5 seconds.');
    } catch (error) {
      failure = error;
      console.error('[ABORT] Native interrupt failed:', error.message);
    }
    try {
      await withAbortTimeout(disposeRuntime(runtime, { removeSession }), 3000,
        'Claude runtime cleanup did not finish within 3 seconds.');
      if (runtime.closeError) throw runtime.closeError;
    } catch (error) {
      failure ||= error;
    }
    if (failure) throw failure;
    return { stopped: true };
  })();
  return runtime.abortPromise;
}

/** An idle runtime serves a status read only if it was built for the same supplier revision. */
function runtimeMatchesSupplier(runtime, supplier) {
  try {
    return (JSON.parse(runtime.runtimeSignature).supplierRevision || null) === (supplier?.revision || null);
  } catch {
    return !supplier;
  }
}

/**
 * Get context usage breakdown from the active runtime.
 * Calls the SDK's getContextUsage() control request on the persistent runtime's query object.
 * If no runtime exists for the requested session, one is created via preconnect
 * so that /context works on historical sessions without sending a message first.
 * Outputs the result as JSON to stdout for the Java daemon bridge to collect.
 * @param {object} params - { sessionId?: string, cwd?: string, model?: string }
 */
export async function getContextUsagePersistent(params = {}) {
  const safeParams = params || {};
  const sessionId = safeParams.sessionId || null;
  const modelId = safeParams.model || null; // Original model ID, may contain [1m] suffix
  return withScopedContextWindowPreference(modelId, async () => {
    let runtime = null;

    // Try to find the runtime for the specific session first
    if (sessionId) {
      runtime = getRuntimeForSession(sessionId);
    }
    // Only fall back to active turn runtime if it belongs to the same session
    if (!runtime || runtime.closed) {
      const active = getActiveTurnRuntime();
      if (active && !active.closed && (!sessionId || active.sessionId === sessionId)) {
        runtime = active;
      }
    }

    // A status read must never replace or reconfigure a running turn, even if
    // the saved supplier was edited or deleted after that turn started.
    const active = isRuntimeActive(runtime) || !!runtime?.pendingSideQuestions;
    if (active && safeParams.runtimeSessionEpoch && runtime.runtimeSessionEpoch !== safeParams.runtimeSessionEpoch) {
      throw new Error('The runtime session changed. Refresh the context usage query.');
    }
    const supplier = active ? null : buildSessionClaudeConfig(safeParams.supplierId);
    const settings = active ? null : supplier?.settings ?? loadClaudeSettings();
    const { resolvedModelId } = resolveRequestModelState(modelId, settings?.env);
    const targetModel = resolvedModelId || modelId || null;
    // A trust change during a running turn is applied by the send path once the turn ends.
    const mustRecreate = !active && (shouldRecreateRuntimeForModel(runtime, modelId)
      || shouldRecreateRuntimeForTrust(runtime, safeParams));

    if (!active && (!runtime || runtime.closed || mustRecreate || !runtimeMatchesSupplier(runtime, supplier))) {
      if (mustRecreate && runtime && !runtime.closed) {
        await disposeRuntime(runtime, { removeSession });
        runtime = null;
      }
      const requestContext = applyExactModelForContextUsage(
        await buildRequestContext(safeParams, false)
      );
      runtime = await acquireRuntime(requestContext, { registerActiveQueryResult, removeSession });
    } else if (!active) {
      // Fast path: reuse existing runtime with minimal model sync.
      // Only map the model ID and call setModel if needed - skip full buildRequestContext
      // which would unnecessarily load MCP config, settings, etc.
      // Pass settings.env here as well: process.env is daemon-wide shared state, so writing
      // only the current tier would leave tiers spread by an earlier turn in place, out of sync
      // with this turn's settings.json. setModelEnvironmentVariables() also clears tiers the
      // current settings no longer configure, which is what keeps this path in agreement.
      // A supplier's routing goes into its own child env copy, as in buildRequestContext.
      setModelEnvironmentVariables(targetModel, modelId, settings?.env, supplier?.env ?? process.env);
    }

    if (!active && typeof runtime.query?.setModel === 'function') {
      try {
        await runtime.query.setModel(targetModel || undefined);
        runtime.currentModel = targetModel;
        runtime.currentResolvedModel = targetModel;
        runtime.modelId = modelId || null;
      } catch (error) {
        console.error('[LIFECYCLE] setModel failed:', error.message);
      }
    }

    if (!runtime || runtime.closed) {
      throw new Error('Failed to establish a runtime for context usage query');
    }
    if (typeof runtime.query?.getContextUsage !== 'function') {
      throw new Error('getContextUsage is not available on the current runtime');
    }

    try {
      const data = await runtime.query.getContextUsage();
      console.log(JSON.stringify({ success: true, data }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err || 'getContextUsage call failed');
      console.error('[LIFECYCLE] getContextUsage SDK error:', message);
      throw new Error(message);
    }
  });
}

/**
 * Normalize the side-question history supplied by the webview into the SDK's
 * `{ question, response }` pair list. Malformed entries are dropped instead of
 * failing the whole request; the most recent pairs win when the list is huge.
 */
function normalizeSideQuestionHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const pairs = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const question = typeof entry.question === 'string' ? entry.question.trim() : '';
    const response = typeof entry.response === 'string' ? entry.response : '';
    if (!question || !response) continue;
    pairs.push({ question, response });
  }
  return pairs.slice(-50);
}

const SIDE_QUESTION_TIMEOUT_MS = 120_000;

function beginSideQuestion(runtime) {
  if (!runtime.pendingSideQuestions) {
    runtime.sideQuestionsDrained = new Promise(resolve => { runtime.finishSideQuestions = resolve; });
  }
  runtime.pendingSideQuestions = (runtime.pendingSideQuestions || 0) + 1;
  touchRuntime(runtime);
}

function endSideQuestion(runtime) {
  const remaining = Math.max((runtime.pendingSideQuestions || 0) - 1, 0);
  if (remaining > 0) {
    runtime.pendingSideQuestions = remaining;
  } else {
    delete runtime.pendingSideQuestions;
    runtime.finishSideQuestions();
    delete runtime.finishSideQuestions;
    delete runtime.sideQuestionsDrained;
  }
  touchRuntime(runtime);
}

function sideQuestionRuntimeBusyError() {
  const error = new Error('The active Claude turn is using different settings. Wait for the turn to finish or stop it before asking a side question.');
  error.code = 'side_question_runtime_busy';
  return error;
}

function findRuntimeForSideQuestion(sessionId) {
  let runtime = sessionId ? getRuntimeForSession(sessionId) : null;
  if (!runtime || runtime.closed) {
    const active = getActiveTurnRuntime();
    if (active && !active.closed && (!sessionId || active.sessionId === sessionId)) {
      runtime = active;
    }
  }
  return runtime && !runtime.closed ? runtime : null;
}

function assertSideQuestionEpoch(runtime, epoch) {
  if (epoch && runtime.runtimeSessionEpoch !== epoch) {
    throw Object.assign(new Error('The runtime session changed. Ask again in the current session.'), { code: 'side_question_stale' });
  }
}

/**
 * Resolve the runtime that should answer a side question, reserving the
 * pending-side-question slot so the idle reaper cannot close it mid-answer.
 *
 * Idle runtimes are validated like /context: supplier revision, model and
 * context window, and project trust. A compatible idle runtime is reused under
 * the runtime acquisition lock; otherwise a fresh runtime is built. An active
 * main turn's runtime is never disposed or reconfigured: the side question
 * either reuses it with the same binding or fails safely.
 */
async function acquireSideQuestionRuntime(safeParams, { sessionId, epoch, modelId }) {
  const supplier = buildSessionClaudeConfig(safeParams.supplierId);
  const settings = supplier?.settings ?? loadClaudeSettings();
  const { resolvedModelId } = resolveRequestModelState(modelId, settings?.env);
  const targetModel = resolvedModelId || modelId || null;
  // setModel does not clear the effort of a previous selection. A change
  // needs a fresh idle runtime, never a mutation of the active main turn.
  const targetEffort = resolveReasoningEffort(safeParams) ?? null;

  const assertSelectionCompatible = (runtime) => {
    const runtimeModel = runtime.currentResolvedModel || runtime.currentModel || null;
    const modelMismatch = !!modelId && (targetModel || null) !== runtimeModel;
    if (!runtimeMatchesSupplier(runtime, supplier)
        || modelMismatch
        || runtime.currentEffort !== targetEffort
        || shouldRecreateRuntimeForTrust(runtime, safeParams)) {
      throw sideQuestionRuntimeBusyError();
    }
  };

  const reuseUnderLock = async () => {
    const current = findRuntimeForSideQuestion(sessionId);
    if (!current || current.abortPromise) return null;
    // An idle /context probe may have created an unowned runtime. Rebuild
    // it with the caller's epoch instead of adopting it or blocking /btw.
    if (epoch && !current.runtimeSessionEpoch && !isRuntimeActive(current) && !current.pendingSideQuestions) return null;
    assertSideQuestionEpoch(current, epoch);
    if (isRuntimeActive(current) || current.pendingSideQuestions) {
      assertSelectionCompatible(current);
      beginSideQuestion(current);
      return current;
    }
    if (shouldRecreateRuntimeForModel(current, modelId)
        || current.currentEffort !== targetEffort
        || shouldRecreateRuntimeForTrust(current, safeParams)
        || !runtimeMatchesSupplier(current, supplier)) return null;

    beginSideQuestion(current);
    if (modelId && targetModel !== (current.currentResolvedModel || current.currentModel)) {
      try {
        if (typeof current.query?.setModel !== 'function') throw new Error('Model switching unavailable');
        await withAbortTimeout(current.query.setModel(targetModel), 10_000, 'Model switch timed out');
        current.currentModel = targetModel;
        current.currentResolvedModel = targetModel;
        current.modelId = modelId;
      } catch {
        // A late acknowledgement can still change the child. Fence it before
        // releasing the lock so a subsequent main turn gets a known binding.
        endSideQuestion(current);
        void disposeRuntime(current, { removeSession });
        throw Object.assign(new Error('Could not switch the side question to the selected model.'), {
          code: 'side_question_model_failed',
        });
      }
    }
    return current;
  };

  if (findRuntimeForSideQuestion(sessionId)) {
    const reused = sessionId
      ? await withRuntimeAcquireLock(sessionRuntimeLockKey(sessionId), reuseUnderLock)
      : await reuseUnderLock();
    if (reused) return reused;
  }

  const requestContext = applyExactModelForContextUsage(
    await buildRequestContext(safeParams, false)
  );
  if (modelId) {
    requestContext.options = {
      ...requestContext.options,
      env: {
        ...requestContext.options.env,
        CLAUDE_CODE_DISABLE_1M_CONTEXT: /\[1m\]$/i.test(modelId) ? '' : '1',
      },
    };
  }
  requestContext.sideQuestion = true;
  // Reserve before releasing the lock, including when a concurrent main
  // send created the runtime while this request was building its context.
  return acquireRuntime(requestContext, { registerActiveQueryResult, removeSession, onAcquired: beginSideQuestion });
}

async function runSideQuestion(runtime, question, history, controller) {
  const { signal } = controller;
  let timer;
  let onAbort;
  try {
    signal.throwIfAborted();
    if (typeof runtime.query?.askSideQuestion !== 'function') {
      const error = new Error('Side questions (/btw) are not supported by the installed Claude Agent SDK. Update the SDK and try again.');
      error.code = 'side_question_unsupported';
      throw error;
    }
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    timer = setTimeout(() => controller.abort(Object.assign(new Error('Side question timed out.'), {
      code: 'side_question_timeout',
    })), SIDE_QUESTION_TIMEOUT_MS);
    timer.unref?.();
    const answer = await Promise.race([
      cancelled,
      runtime.query.askSideQuestion(question, { signal, ...(history.length ? { history } : {}) }),
    ]);
    if (!answer) {
      return { response: null, synthetic: false };
    }
    return {
      response: typeof answer.response === 'string' ? answer.response : null,
      synthetic: answer.synthetic === true,
      ...(answer.refusalFallback ? { refusalFallback: answer.refusalFallback } : {})
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err || 'Side question failed');
    console.error('[LIFECYCLE] askSideQuestion SDK error:', redactSecrets(message));
    const error = new Error(redactSecrets(message));
    if (typeof err?.code === 'string') {
      error.code = err.code;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
    endSideQuestion(runtime);
  }
}

/**
 * Ask a side question (/btw) about the current conversation without adding the
 * question or answer to the main transcript. Uses the SDK's control-protocol
 * side_question request, which the CLI answers without running tools and
 * without writing to the session history. Reuses the session's live runtime
 * when one exists (including during an active turn) and creates one otherwise.
 * Returns the answer payload instead of printing to stdout so the daemon can
 * deliver it out of band while another turn owns stdout.
 *
 * @param {object} params - { question, history?, sessionId?, cwd?, model?, runtimeSessionEpoch?, supplierId?, projectTrusted? }
 */
export async function askSideQuestionPersistent(params = {}, controller = new AbortController()) {
  controller.signal.throwIfAborted();
  const safeParams = params || {};
  const question = typeof safeParams.question === 'string' ? safeParams.question.trim() : '';
  if (!question) {
    throw new Error('Side question requires a non-empty question.');
  }
  const history = normalizeSideQuestionHistory(safeParams.history);
  const sessionId = typeof safeParams.sessionId === 'string' && safeParams.sessionId.trim()
    ? safeParams.sessionId.trim()
    : null;
  const epoch = typeof safeParams.runtimeSessionEpoch === 'string' && safeParams.runtimeSessionEpoch.trim()
    ? safeParams.runtimeSessionEpoch.trim()
    : null;
  const modelId = typeof safeParams.model === 'string' && safeParams.model.trim()
    ? safeParams.model.trim()
    : null;

  const runtime = await acquireSideQuestionRuntime(safeParams, { sessionId, epoch, modelId });
  return runSideQuestion(runtime, question, history, controller);
}

/**
 * "Test connection" for an SSH connection: connect, enter the remote folder and
 * read the remote CLI version. Prints one JSON line for Java.
 */
export async function testRemotePersistent(params = {}) {
  const result = await testRemoteConnection(params?.remoteTarget);
  console.log(JSON.stringify(result));
  return result;
}

export async function shutdownPersistentRuntimes() {
  const all = getAllRuntimes();
  for (const runtime of all) {
    await disposeRuntime(runtime, { removeSession });
  }
  resetRegistryState();
  resetCachedQueryFn();
}

// Lightweight lifecycle snapshot used by the outer daemon idle reaper.
export { getSnapshot };

export const __testing = {
  async resetState() {
    await shutdownPersistentRuntimes();
    clearActiveTurnRuntime();
  },
  setQueryFn(queryFn) {
    setCachedQueryFn(queryFn);
  },
  notifyExpiredResume,
  emitSendError,
  extractUserMessageText,
  async buildRequestContext(params = {}, withAttachments = false, overrides = {}) {
    return buildRequestContext(params, withAttachments, overrides);
  },
  resolveRequestModelState(modelId, settingsEnv) {
    return resolveRequestModelState(modelId, settingsEnv);
  },
  applyExactModelForContextUsage(requestContext) {
    return applyExactModelForContextUsage(requestContext);
  },
  async acquireRuntime(requestContext) {
    return acquireRuntime(requestContext, { registerActiveQueryResult, removeSession });
  },
  async executeTurn(runtime, requestContext, turnMeta = null) {
    return executeTurn(runtime, requestContext, turnMeta);
  },
  async cleanupAnonymousRuntimes() {
    return cleanupStaleAnonymousRuntimes({ registerActiveQueryResult, removeSession });
  },
  async cleanupSessionRuntimes() {
    return cleanupStaleSessionRuntimes({ registerActiveQueryResult, removeSession });
  },
  async resetRuntimePersistent(params = {}) {
    return resetRuntimePersistent(params);
  },
  async abortCurrentTurn() {
    return abortCurrentTurn();
  },
  abortTurnPersistent,
  setActiveTurnRuntime(runtime) {
    setActiveTurnRuntime(runtime);
  },
  getActiveTurnRuntime() {
    return getActiveTurnRuntime();
  },
  getRuntimeForSession(sessionId) {
    return getRuntimeForSession(sessionId);
  },
  getSnapshot() {
    return getSnapshot();
  }
};
