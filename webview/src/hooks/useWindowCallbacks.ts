import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import type { ToastAction } from '../components/Toast';
import type { MutableRefObject, RefObject } from 'react';
import type { ReplaySnapshotState } from './useStreamingMessages';
import type { CodexCollaborationMode } from './modelProviderStateHelpers';
import type { ClaudeMessage, ClaudeRawMessage, HistoryData, SubagentHistoryResponse, TaskEventMap } from '../types';
import type {
  CodexFastMode,
  PermissionMode,
  ReasoningEffort,
  SelectedAgent,
} from '../components/ChatInputBox/types';
import type { ProviderConfig } from '../types/provider';
import type { PermissionRequest } from '../components/PermissionDialog';
import type { AskUserQuestionRequest } from '../components/AskUserQuestionDialog';
import type { PlanApprovalRequest } from '../components/PlanApprovalDialog';
import type { RewindRequest } from '../components/RewindDialog';
import type { RestoredSessionTitle } from '../contexts/SessionContext';
import { cancelSettingsRequests } from './windowCallbacks/settingsBootstrap';
import { registerWindowCallbacks } from './windowCallbacks/registerCallbacks';
import type {
  SteerCallbacksApi,
  SteerQueueApi,
  SteerTurn,
  SteerSenderApi,
} from './windowCallbacks/registerCallbacks/steerCallbacks';
import { sendBridgeEvent } from '../utils/bridge';
import type { StartupHistoryLoadState } from '../types/startupHistory';

// Re-export from messageSync to avoid duplicate definition
export { OPTIMISTIC_MESSAGE_TIME_WINDOW } from './windowCallbacks/messageSync';

// Steer types are part of this hook's options; re-export them so callers can
// wire the queue/sender refs without reaching into the callback module.
export type { SteerCallbacksApi, SteerQueueApi, SteerSenderApi, SteerTurn };

export interface ContextInfo {
  file: string;
  startLine?: number;
  endLine?: number;
  raw: string;
}

export interface UseWindowCallbacksOptions {
  t: TFunction;
  addToast: (message: string, type?: 'info' | 'success' | 'warning' | 'error', action?: ToastAction) => void;
  clearToasts: () => void;

  /** Schedule history cleanup after the provider commits its queued messages. */
  historyTools?: { schedule: () => void; request?: object; afterCommit: () => 'ready' | 'pending' | 'stale' };

  // State setters
  setMessages: React.Dispatch<React.SetStateAction<ClaudeMessage[]>>;
  setStatus: React.Dispatch<React.SetStateAction<string>>;
  setLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setLoadingStartTime: React.Dispatch<React.SetStateAction<number | null>>;
  setIsThinking: React.Dispatch<React.SetStateAction<boolean>>;
  setExpandedThinking?: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setStreamingActive: React.Dispatch<React.SetStateAction<boolean>>;
  setHistoryData: React.Dispatch<React.SetStateAction<HistoryData | null>>;
  setCurrentSessionId: React.Dispatch<React.SetStateAction<string | null>>;
  setUsagePercentage: React.Dispatch<React.SetStateAction<number>>;
  setUsageUsedTokens: React.Dispatch<React.SetStateAction<number | undefined>>;
  setUsageMaxTokens: React.Dispatch<React.SetStateAction<number | undefined>>;
  setPermissionMode: React.Dispatch<React.SetStateAction<PermissionMode>>;
  setCurrentProvider: React.Dispatch<React.SetStateAction<string>>;
  setTabRecoveryApplied?: (applied: boolean) => void;
  setCodexCollaborationMode?: (mode: CodexCollaborationMode) => void;
  setClaudePermissionMode: React.Dispatch<React.SetStateAction<PermissionMode>>;
  setCodexPermissionMode: React.Dispatch<React.SetStateAction<PermissionMode>>;
  setSelectedClaudeModel: React.Dispatch<React.SetStateAction<string>>;
  setSelectedCodexModel: React.Dispatch<React.SetStateAction<string>>;
  /** Receives Gemini model confirmations and authoritative tab recovery state. */
  setSelectedGeminiModel?: React.Dispatch<React.SetStateAction<string>>;
  setGeminiPermissionMode?: React.Dispatch<React.SetStateAction<PermissionMode>>;
  /** Java replay must update the CLI's own slots without echoing a user selection. */
  cliStateSetters?: Partial<Record<string, {
    setSelectedModel: (model: string) => void;
    setPermissionMode: (mode: PermissionMode) => void;
  }>>;
  setLongContextEnabled: React.Dispatch<React.SetStateAction<boolean>>;
  setReasoningEffort: React.Dispatch<React.SetStateAction<ReasoningEffort>>;
  setClaudeUltracode?: React.Dispatch<React.SetStateAction<boolean>>;
  setGeminiSandbox?: React.Dispatch<React.SetStateAction<boolean>>;
  setCodexFastMode: React.Dispatch<React.SetStateAction<CodexFastMode>>;
  setProviderConfigVersion: React.Dispatch<React.SetStateAction<number>>;
  setActiveProviderConfig: React.Dispatch<React.SetStateAction<ProviderConfig | null>>;
  setClaudeSettingsAlwaysThinkingEnabled: React.Dispatch<React.SetStateAction<boolean>>;
  setStreamingEnabledSetting: React.Dispatch<React.SetStateAction<boolean>>;
  setSendShortcut: React.Dispatch<React.SetStateAction<'enter' | 'cmdEnter'>>;
  setAutoOpenFileEnabled: React.Dispatch<React.SetStateAction<boolean>>;
  setPermissionDialogTimeoutSeconds: React.Dispatch<React.SetStateAction<number>>;
  setStartupHistoryLoadState: React.Dispatch<React.SetStateAction<StartupHistoryLoadState | null>>;
  setSdkStatus: React.Dispatch<React.SetStateAction<Record<string, { installed?: boolean; status?: string }>>>;
  setSdkStatusLoaded: React.Dispatch<React.SetStateAction<boolean>>;
  setSdkStatusError: React.Dispatch<React.SetStateAction<string | null>>;
  setIsRewinding: (loading: boolean) => void;
  setRewindDialogOpen: (open: boolean) => void;
  setCurrentRewindRequest: (request: RewindRequest | null) => void;
  setContextInfo: React.Dispatch<React.SetStateAction<ContextInfo | null>>;
  setSelectedAgent: React.Dispatch<React.SetStateAction<SelectedAgent | null>>;
  setSubagentHistories?: React.Dispatch<React.SetStateAction<Record<string, SubagentHistoryResponse>>>;
  setTaskEvents?: React.Dispatch<React.SetStateAction<TaskEventMap>>;

  // Refs
  currentProviderRef: MutableRefObject<string>;
  messagesContainerRef: RefObject<HTMLDivElement | null>;
  isUserAtBottomRef: MutableRefObject<boolean>;
  userPausedRef: MutableRefObject<boolean>;
  suppressNextStatusToastRef: MutableRefObject<boolean>;

  // Streaming refs from useStreamingMessages
  streamingContentRef: MutableRefObject<string>;
  streamingThinkingRef: MutableRefObject<string>;
  isStreamingRef: MutableRefObject<boolean>;
  autoExpandedThinkingKeysRef: MutableRefObject<Set<string>>;
  streamingMessageIndexRef: MutableRefObject<number>;
  streamingTurnIdRef: MutableRefObject<number>;
  turnIdCounterRef: MutableRefObject<number>;
  recordStreamingBlockReset?: () => void;
  clearStreamingBlockResets?: () => void;
  replaySnapshotStateRef?: MutableRefObject<ReplaySnapshotState>;
  seedReplayStreamingBaseline?: (baselineJson: string) => void;
  lastContentUpdateRef: MutableRefObject<number>;
  contentUpdateTimeoutRef: MutableRefObject<number | null>;
  lastThinkingUpdateRef: MutableRefObject<number>;
  thinkingUpdateTimeoutRef: MutableRefObject<number | null>;

  // Functions from useStreamingMessages
  findLastAssistantIndex: (messages: ClaudeMessage[]) => number;
  extractRawBlocks: (raw: ClaudeRawMessage | string | undefined) => Array<Record<string, unknown>>;
  getOrCreateStreamingAssistantIndex: (messages: ClaudeMessage[]) => number;
  patchAssistantForStreaming: (msg: ClaudeMessage) => ClaudeMessage;
  captureStreamingAssistantPatch?: () => (msg: ClaudeMessage) => ClaudeMessage;

  // Other functions
  syncActiveProviderModelMapping: (provider: ProviderConfig) => void;

  // Permission dialog handlers from useDialogManagement
  openPermissionDialog: (request: PermissionRequest) => void;
  openAskUserQuestionDialog: (request: AskUserQuestionRequest) => void;
  openPlanApprovalDialog: (request: PlanApprovalRequest) => void;
  forceClosePermissionDialog: (channelId?: string | null, dialogToken?: string) => void;
  forceCloseAskUserQuestionDialog: (requestId?: string | null, dialogToken?: string) => void;
  forceClosePlanApprovalDialog: (requestId?: string | null, dialogToken?: string) => void;
  openContextUsageDialog: (requestId?: string | null, loading?: boolean) => void;
  updateContextUsageData: (
    requestId: string | null | undefined,
    data: import('../components/ContextUsageDialog').ContextUsageData,
  ) => boolean;
  closeContextUsageDialog: (requestId?: string | null) => boolean;

  // B-011: Title migration on session ID change
  customSessionTitleRef: MutableRefObject<string | null>;
  currentSessionIdRef: MutableRefObject<string | null>;
  /** Latest history snapshot without re-registering callbacks (manual-title checks). */
  historyDataRef: MutableRefObject<HistoryData | null>;
  updateHistoryTitle: (sessionId: string, newTitle: string) => void;
  applyHistoryTitleLocal: (sessionId: string, newTitle: string) => void;

  /**
   * Discards messages waiting in the send queue; wired into
   * resetTransientUiState so every session-reset path (beginSessionTransition
   * and the Java-driven clearMessages callback) drops them. Resolved through a
   * ref by the caller because registration happens once on mount, before the
   * message queue hook has been created.
   */
  clearQueuedMessages?: () => void;

  // AI title generation: update the displayed session title when backend generates one
  setCustomSessionTitle: React.Dispatch<React.SetStateAction<string | null>>;

  /** Shared spinner state for on-demand AI title regeneration (refresh buttons). */
  setRegeneratingTitleSessionIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  /** Ends an in-flight regeneration: clears the spinner state and its fallback timer. */
  settleTitleRegeneration: (sessionId: string) => void;

  /** Stores the CLI-derived title carried by a Claude history page payload. */
  setRestoredSessionTitle: React.Dispatch<React.SetStateAction<RestoredSessionTitle | null>>;

  // ── Steer (all optional: providers and builds without steer wiring) ──
  /**
   * Queue API for steer rows, resolved through a ref because callbacks are
   * registered once on mount, before the message queue hook exists.
   */
  steerQueueRef?: MutableRefObject<SteerQueueApi | null>;
  /** Sender API (`steerMessage`), resolved through a ref for the same reason. */
  steerSenderRef?: MutableRefObject<SteerSenderApi | null>;
  /** Filled with the registered state machine so callers can settle/steer. */
  steerCallbacksRef?: MutableRefObject<SteerCallbacksApi | null>;
  /** Applies a capability answer from `onSteerCapabilities`. */
  applySteerCapabilities?: (capabilities: { steer: boolean }) => void;
  /**
   * Native thread/turn the latest capability probe answered for, written by
   * `onSteerCapabilities` and read when a steer is dispatched (opinion 1).
   */
  steerTurnRef?: MutableRefObject<SteerTurn>;
  /** Resets the capability on session/provider switch (no stale `steer:true`). */
  resetSteerCapabilities?: () => void;
}

export function useWindowCallbacks(options: UseWindowCallbacksOptions): void {
  const { t } = options;
  const [historyRenderCommitEpoch, setHistoryRenderCommitEpoch] = useState(0);

  const historyRequest = options.historyTools?.request;
  const finishHistoryTools = useEffectEvent(() => options.historyTools?.afterCommit() ?? 'ready');
  const processedEpoch = useRef(0);

  // Store t in ref to avoid stale closures
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    // Callbacks are registered once on mount; re-registration would cause duplicate handlers.
    // Options object reference is intentionally excluded from deps.
    const disposeCallbacks = registerWindowCallbacks(options, tRef, setHistoryRenderCommitEpoch);
    return () => {
      cancelSettingsRequests();
      disposeCallbacks();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // This signal means only that React committed the restored message tree. Native OSR
  // publication is fenced separately by Java using real OnPaint callbacks.
  useLayoutEffect(() => {
    const state = finishHistoryTools();
    if (
      state !== 'pending' && historyRenderCommitEpoch > processedEpoch.current
      && window.__historySurfaceRefreshEpoch === historyRenderCommitEpoch
    ) {
      processedEpoch.current = historyRenderCommitEpoch;
      if (state === 'ready') sendBridgeEvent('history_dom_committed', String(historyRenderCommitEpoch));
    }
    return undefined;
  }, [historyRenderCommitEpoch, historyRequest]);
}
