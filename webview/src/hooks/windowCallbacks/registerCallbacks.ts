/**
 * registerCallbacks.ts
 *
 * Single entry point that mounts all window bridge callbacks.  Called once
 * inside useWindowCallbacks' useEffect.  Receives the full options bag from
 * the hook rather than individual parameters to keep the call-site tidy.
 *
 * Pure functions have been extracted to messageSync.ts / sessionTransition.ts /
 * settingsBootstrap.ts; callback groups are further split into dedicated
 * sub-modules under registerCallbacks/ for easier navigation and maintenance.
 */

import type { MutableRefObject } from 'react';
import type { UseWindowCallbacksOptions } from '../useWindowCallbacks';
import type {
  SubagentHistoryResponse,
  SubagentStatusesResponse,
} from '../../types';
import { parseTaskNotification } from '../../utils/taskEventParser';
import { receiveClaudeBackgroundTasks } from '../../utils/claudeBackgroundTasks';
import { deepEqual } from '../../utils/deepEqual';
import { CODEX_SUBAGENT_STATUS_SETTLED_EVENT, isLatestCodexStatusRequest, isCurrentCodexSubagentTask } from '../../utils/codexStatusRequestTracker';
import {
  setupSlashCommandsCallback,
  resetSlashCommandsState,
  resetFileReferenceState,
  setupDollarCommandsCallback,
  resetDollarCommandsState,
} from '../../components/ChatInputBox/providers';
import { buildResetTransientUiState } from './sessionTransition';
import {
  startActiveProviderRequest,
  startModeRequest,
  startThinkingEnabledRequest,
} from './settingsBootstrap';
import { registerMessageCallbacks } from './registerCallbacks/messageCallbacks';
import { registerStreamingCallbacks } from './registerCallbacks/streamingCallbacks';
import { registerSessionAndSdkCallbacks } from './registerCallbacks/sessionCallbacks';
import { registerUsageModeCallbacks } from './registerCallbacks/usageModeCallbacks';
import { registerPermissionCallbacks } from './registerCallbacks/permissionCallbacks';
import { registerAgentAndSelectionCallbacks } from './registerCallbacks/agentCallbacks';
import { registerSteerCallbacks } from './registerCallbacks/steerCallbacks';
import { sendBridgeEvent } from '../../utils/bridge';
import {
  isCurrentSubagentResponse,
  mergeSubagentHistory,
  toSubagentHistoryResponse,
} from './subagentHistoryMerge';

const pendingSubagentHistoryChunks = new Map<string, string[]>();
const MAX_PENDING_SUBAGENT_HISTORY_TRANSFERS = 16;

function appendSubagentHistoryChunk(transferId: string, chunk: string, isFinal: string | boolean): void {
  if (!transferId) return;
  const chunks = pendingSubagentHistoryChunks.get(transferId) ?? [];
  chunks.push(chunk);
  if (isFinal === true || isFinal === 'true') {
    pendingSubagentHistoryChunks.delete(transferId);
    window.onSubagentHistoryLoaded?.(chunks.join(''));
    return;
  }
  if (pendingSubagentHistoryChunks.size >= MAX_PENDING_SUBAGENT_HISTORY_TRANSFERS) {
    const oldestTransferId = pendingSubagentHistoryChunks.keys().next().value;
    if (oldestTransferId) pendingSubagentHistoryChunks.delete(oldestTransferId);
  }
  pendingSubagentHistoryChunks.set(transferId, chunks);
}

export function registerWindowCallbacks(
  options: UseWindowCallbacksOptions,
  tRef: MutableRefObject<UseWindowCallbacksOptions['t']>,
  requestHistoryRenderCommit: (refreshEpoch: number) => void,
): () => void {
  // -------------------------------------------------------------------------
  // Session transition helpers
  // -------------------------------------------------------------------------

  // The steer state machine is created below (after the reset closure needs it),
  // so the reset reaches it through this holder. Null until registration, which
  // keeps a reset that lands during mount harmless.
  let steerCallbacks: ReturnType<typeof registerSteerCallbacks> | null = null;

  const resetTransientUiState = buildResetTransientUiState({
    clearToasts: options.clearToasts,
    setStatus: options.setStatus,
    setLoading: options.setLoading,
    setLoadingStartTime: options.setLoadingStartTime,
    setIsThinking: options.setIsThinking,
    setStreamingActive: options.setStreamingActive,
    isStreamingRef: options.isStreamingRef,
    streamingMessageIndexRef: options.streamingMessageIndexRef,
    streamingContentRef: options.streamingContentRef,
    streamingThinkingRef: options.streamingThinkingRef,
    clearStreamingBlockResets: options.clearStreamingBlockResets,
    replaySnapshotStateRef: options.replaySnapshotStateRef,
    autoExpandedThinkingKeysRef: options.autoExpandedThinkingKeysRef,
    contentUpdateTimeoutRef: options.contentUpdateTimeoutRef,
    thinkingUpdateTimeoutRef: options.thinkingUpdateTimeoutRef,
    streamingTurnIdRef: options.streamingTurnIdRef,
    clearQueuedMessages: options.clearQueuedMessages,
    setStartupHistoryLoadState: options.setStartupHistoryLoadState,
    // Only the accepted transition path runs this reset, so a failed swap keeps
    // its attempts for the session that is still on screen.
    resetSteerState: () => steerCallbacks?.resetSteerState(),
    resetSteerCapabilities: options.resetSteerCapabilities,
  });

  // Expose as single entry point for session transition cleanup.
  // beginSessionTransition (useSessionManagement) calls this to synchronously
  // clear both React state AND internal refs in one shot.
  window.__resetTransientUiState = resetTransientUiState;

  // =========================================================================
  // Register callback groups
  // =========================================================================

  const flushDeferredInterTurnOutput = registerMessageCallbacks(options, resetTransientUiState, requestHistoryRenderCommit);
  const disposeStreamingReplay = registerStreamingCallbacks(options, flushDeferredInterTurnOutput);

  // Steer capability probe (design §2.1): once per foreground turn, on
  // `onStreamStart`. The answer is the only source of `capabilities.steer`, so
  // nothing is cached here and a turn with no live runtime answers false. A
  // replay re-establishes a turn whose page was reloaded, so it probes too —
  // the capability state died with the old page.
  const streamStartHandler = window.onStreamStart;
  if (streamStartHandler) {
    window.onStreamStart = (...args) => {
      streamStartHandler(...args);
      if (window.__sessionTransitioning) return;
      const provider = options.currentProviderRef.current;
      if (provider !== 'claude' && provider !== 'codex' && provider !== 'pi') return;
      // A new turn invalidates the previous turn's native binding, so the probe
      // is re-armed from empty below. Clearing first means a late answer for the
      // turn that just ended cannot be mistaken for this turn's binding, and a
      // binding left over from a session/provider switch never survives here.
      const requestId = provider === 'claude' ? '' : `probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      if (options.steerTurnRef) {
        options.steerTurnRef.current = provider === 'claude'
          ? { threadId: '', turnId: '' }
          : { threadId: '', turnId: '', provider, requestId, sessionId: options.currentSessionIdRef.current };
      }
      options.applySteerCapabilities?.({ steer: provider === 'claude' });
      sendBridgeEvent('steerCapabilitiesRequest', requestId);
    };
  }
  registerSessionAndSdkCallbacks(options, tRef);
  registerUsageModeCallbacks(options);
  registerPermissionCallbacks(options, () => tRef.current);
  const pageGeneration = (window.__codexFrontendPageGeneration ?? 0) + 1;
  window.__codexFrontendPageGeneration = pageGeneration;
  sendBridgeEvent('codex_runtime_frontend_ready', JSON.stringify({ pageGeneration }));
  registerAgentAndSelectionCallbacks(options);

  window.onSubagentHistoryChunk = appendSubagentHistoryChunk;

  // Steer receipts and capability answers. The state machine is registered once
  // here; its queue/sender dependencies reach it through refs because the queue
  // hook is created after this mount. Every steer option is optional so a build
  // without steer wiring still registers the handlers (a missing handler would
  // make every receipt vanish at runtime).
  if (options.steerQueueRef && options.steerSenderRef) {
    steerCallbacks = registerSteerCallbacks({
      addToast: options.addToast,
      setMessages: options.setMessages,
      currentSessionIdRef: options.currentSessionIdRef,
      currentProviderRef: options.currentProviderRef,
      steerTurnRef: options.steerTurnRef,
      streamingTurnIdRef: options.streamingTurnIdRef,
      captureStreamingAssistantPatch: options.captureStreamingAssistantPatch,
      steerQueueRef: options.steerQueueRef,
      steerSenderRef: options.steerSenderRef,
    }, tRef);
    if (options.steerCallbacksRef) {
      options.steerCallbacksRef.current = steerCallbacks;
    }
  } else {
    // No queue wiring (e.g. an early mount before the queue hook exists): keep
    // the receipt reachable instead of letting it vanish at runtime.
    window.onSteerReceipt = (json: string) => {
      try {
        window.dispatchEvent(new CustomEvent('steer-receipt', { detail: JSON.parse(json) }));
      } catch {
        // Ignore malformed receipts; the authoritative one may still arrive.
      }
    };
  }
  window.onSteerCapabilities = (json: string) => {
    try {
      const capabilities = JSON.parse(json);
      const provider = options.currentProviderRef.current;
      if (provider !== 'claude' && provider !== 'codex' && provider !== 'pi') return;
      if (capabilities.provider && provider !== capabilities.provider) return;
      const sessionId = options.currentSessionIdRef.current;
      if (sessionId && capabilities.sessionId && capabilities.sessionId !== sessionId) return;
      if (provider === 'codex' || provider === 'pi') {
        const probe = options.steerTurnRef?.current;
        if (!probe?.requestId || capabilities.requestId !== probe.requestId || !sessionId
            || capabilities.sessionId !== sessionId || (probe.sessionId && probe.sessionId !== sessionId)) return;
        const { threadId, turnId, runtimeSessionEpoch } = capabilities;
        const epochValid = typeof runtimeSessionEpoch === 'string' && !!runtimeSessionEpoch.trim();
        if (provider === 'codex') {
          const enabled = capabilities.steer === true && threadId === sessionId
            && typeof turnId === 'string' && !!turnId.trim() && epochValid;
          options.steerTurnRef!.current = enabled
            ? { threadId, turnId, provider: 'codex', runtimeSessionEpoch }
            : { threadId: '', turnId: '' };
          options.applySteerCapabilities?.({ steer: enabled });
          return;
        }
        const enabled = capabilities.steer === true && epochValid && typeof turnId === 'string' && !!turnId.trim();
        options.steerTurnRef!.current = enabled
          ? { threadId: '', turnId, provider: 'pi', runtimeSessionEpoch, sessionId }
          : { threadId: '', turnId: '' };
        options.applySteerCapabilities?.({ steer: enabled });
        return;
      }
      if (capabilities.requestId) return;
      options.applySteerCapabilities?.({ steer: capabilities.steer === true });
    } catch {
      // Ignore malformed capability answers; the probe runs again next turn.
    }
  };

  window.onCodexWorkspaceDiff = (json: string) => {
    try {
      window.dispatchEvent(new CustomEvent('codex-workspace-diff', { detail: JSON.parse(json) }));
    } catch {
      // Ignore malformed diff snapshots; a later /diff can refresh the view.
    }
  };
  if (typeof window.__pendingCodexWorkspaceDiff === 'string') {
    const pending = window.__pendingCodexWorkspaceDiff;
    delete window.__pendingCodexWorkspaceDiff;
    window.onCodexWorkspaceDiff(pending);
  }

  // A save can complete after the Settings page has already unmounted.
  let previousDirectory: string | undefined;
  window.updateWorkingDirectory = (json: string) => {
    try {
      const data = JSON.parse(json);
      const directory = data.customWorkingDir || '';
      window.dispatchEvent(new CustomEvent('working-directory-updated', { detail: directory }));
      if (data.saved || (previousDirectory !== undefined && previousDirectory !== directory)) {
        // The IDE resolves relative paths and dot segments before adopting the directory.
        const savedCwd = data.saved ? data.effectiveWorkingDir || directory || data.projectPath : undefined;
        window.dispatchEvent(new CustomEvent('codex-working-directory-changed', { detail: savedCwd }));
      }
      previousDirectory = directory;
    } catch {
      // Release the save button without discarding the current directory or catalog.
      window.dispatchEvent(new Event('working-directory-updated'));
    }
  };

  window.onCodexNativeData = (json: string) => {
    try {
      const payload = JSON.parse(json);
      window.dispatchEvent(new CustomEvent('codex-native-data', { detail: payload }));
    } catch {
      // Ignore malformed native catalog/history responses; callers can retry.
    }
  };
  if (Array.isArray(window.__pendingCodexNativeData)) {
    const pending = window.__pendingCodexNativeData.splice(0);
    for (const payload of pending) {
      window.onCodexNativeData(payload);
    }
  }

  window.onSubagentHistoryLoaded = (json: string) => {
    try {
      if (!options.setSubagentHistories) return;
      const result = JSON.parse(json) as SubagentHistoryResponse;
      if (result.provider === 'codex' && !isCurrentCodexSubagentTask(result)) return;
      if (!isCurrentSubagentResponse(
        result,
        options.currentSessionIdRef.current,
        options.currentProviderRef.current,
      )) return;
      const key = result.toolUseId || result.agentId;
      if (!key) return;
      options.setSubagentHistories((prev) => {
        const existing = prev[key];
        const merged = mergeSubagentHistory(existing, result);
        // Skip state update when the payload is structurally identical.
        // This prevents cascading re-renders and scroll jumps caused by
        // periodic subagent polling (every 2 s) returning unchanged data.
        if (existing && deepEqual(existing, merged)) {
          return prev;
        }
        return { ...prev, [key]: merged };
      });
    } catch {
      // Ignore malformed callback payloads; the request can be retried by reopening the Agent row.
    }
  };

  window.onSubagentStatusesLoaded = (json: string) => {
    try {
      const result = JSON.parse(json) as SubagentStatusesResponse;
      // Busy/error responses also finish an observation request. Acknowledge
      // before filtering snapshots so a bounded poll can advance its cursor.
      window.dispatchEvent(new CustomEvent(CODEX_SUBAGENT_STATUS_SETTLED_EVENT, { detail: result }));
      if (!options.setSubagentHistories) return;
      if (!isCurrentSubagentResponse(
        result,
        options.currentSessionIdRef.current,
        options.currentProviderRef.current,
      ) || !Array.isArray(result.statuses)) return;

      options.setSubagentHistories((prev) => {
        let next = prev;
        for (const snapshot of result.statuses ?? []) {
          if (!isCurrentCodexSubagentTask({ ...snapshot, sessionId: result.sessionId })) continue;
          const key = snapshot.toolUseId || snapshot.agentId;
          if (!key || !isLatestCodexStatusRequest(result.requestId, key)) continue;
          const existing = next[key];
          const merged = mergeSubagentHistory(
            existing,
            toSubagentHistoryResponse(snapshot, result),
          );
          if (existing && deepEqual(existing, merged)) continue;
          if (next === prev) next = { ...prev };
          next[key] = merged;
        }
        return next;
      });
    } catch {
      // Ignore malformed status batches; the next bounded poll will retry.
    }
  };

  // task_* SDK system events signal the lifecycle of a background Agent
  // (Agent/Task tool invoked with run_in_background:true). Only
  // task_notification carries a terminal status; task_started / task_progress
  // merely announce progress and must not flip the running state. Without
  // this, the StatusPanel cannot tell a launched async agent from a finished
  // one, and the completion summary never surfaces.
  //
  // Cross-session safety is enforced by three layers, so this handler does
  // not re-check sessionId (which is not part of the taskEvent payload):
  //   1. Java ClaudeChatWindow.titleEventListener drops events whose sessionId
  //      does not match the active session.
  //   2. beginSessionTransition (useSessionManagement) clears taskEvents on
  //      session switch, so stale entries from the prior session cannot linger.
  //   3. tool_use_ids are globally unique, so even a delayed event can only
  //      update the agent it was emitted for, never mislabel another.
  window.onTaskEvent = (eventJson: string) => {
    try {
      const raw = JSON.parse(eventJson);
      // A selected provider controls visibility, not the lifetime of Claude's
      // work. In particular, keep the final empty snapshot while another
      // provider is selected so old tasks cannot reappear on switching back.
      if (receiveClaudeBackgroundTasks(raw, options.currentSessionIdRef.current)) return;
      if (!options.setTaskEvents) return;
      const taskEvent = parseTaskNotification(raw);
      if (!taskEvent) return;
      const { toolUseId } = taskEvent;
      options.setTaskEvents((prev) => {
        const existing = prev[toolUseId];
        // Dedup: skip the state update when no observable field changed. Include
        // agentId/outputFilePath so a follow-up event that adds the sidechain
        // transcript path still lands (task_notification is terminal, but a
        // late output_file attachment would otherwise be swallowed).
        if (existing
          && existing.status === taskEvent.status
          && existing.summary === taskEvent.summary
          && existing.totalTokens === taskEvent.totalTokens
          && existing.totalToolUseCount === taskEvent.totalToolUseCount
          && existing.totalDurationMs === taskEvent.totalDurationMs
          && existing.agentId === taskEvent.agentId
          && existing.outputFilePath === taskEvent.outputFilePath) {
          return prev;
        }
        return { ...prev, [toolUseId]: taskEvent };
      });
    } catch {
      // Ignore malformed task event payloads. A task_notification is terminal,
      // so a dropped event is not retried - but a later task_progress /
      // task_notification for the same tool_use_id will still land and update
      // the entry, so the subagent list is not permanently stuck.
    }
  };

  // Codex native approvals, plan updates, and runtime state use a separate
  // typed event channel so they never enter the legacy permission IPC.

  // =========================================================================
  // Slash Commands Setup
  // =========================================================================

  resetSlashCommandsState();
  resetDollarCommandsState();
  resetFileReferenceState();
  setupSlashCommandsCallback();
  setupDollarCommandsCallback();

  // =========================================================================
  // Request Initial States
  // =========================================================================

  startActiveProviderRequest();
  startModeRequest();
  startThinkingEnabledRequest();

  return disposeStreamingReplay;
}
