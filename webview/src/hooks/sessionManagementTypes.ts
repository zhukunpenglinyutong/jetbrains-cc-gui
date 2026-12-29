import type { TFunction } from 'i18next';
import type { ClaudeMessage, HistoryData, SubagentHistoryResponse, TaskEventMap } from '../types';

type ViewMode = 'chat' | 'history' | 'settings';

type ToastType = 'info' | 'success' | 'warning' | 'error';

export interface UseSessionManagementOptions {
  messages: ClaudeMessage[];
  loading: boolean;
  historyData: HistoryData | null;
  currentSessionId: string | null;
  currentSessionIdRef?: React.MutableRefObject<string | null>;
  currentProvider?: string;
  setHistoryData: React.Dispatch<React.SetStateAction<HistoryData | null>>;
  /** Shared AI-title regeneration spinners (history list + chat header refresh buttons). */
  setRegeneratingTitleSessionIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setMessages: React.Dispatch<React.SetStateAction<ClaudeMessage[]>>;
  setCurrentView: (view: ViewMode) => void;
  setCurrentSessionId: (id: string | null) => void;
  setCustomSessionTitle: (title: string | null) => void;
  setUsagePercentage: (percent: number) => void;
  setUsageUsedTokens: (tokens: number | undefined) => void;
  setUsageMaxTokens: (tokens: number | undefined) => void;
  setStatus: (status: string) => void;
  setLoading: (loading: boolean) => void;
  setIsThinking: (thinking: boolean) => void;
  setStreamingActive: (active: boolean) => void;
  /** Clears async subagent task events so stale completions cannot leak across sessions. */
  setTaskEvents?: React.Dispatch<React.SetStateAction<TaskEventMap>>;
  /** Clears polled sidechain histories so stale transcripts cannot leak across sessions. */
  setSubagentHistories?: React.Dispatch<React.SetStateAction<Record<string, SubagentHistoryResponse>>>;
  clearToasts: () => void;
  addToast: (message: string, type?: ToastType) => void;
  t: TFunction;
  /**
   * Apply model (and optional agent) from a history row so the input bar
   * matches the session being opened.
   */
  applyHistoryModel?: (provider: string, model: string, agent?: string | null) => void;
  /**
   * Discards messages still waiting in the send queue. Queued messages belong
   * to the session they were typed in, so they must not leak into the next
   * session when the user switches away.
   */
  clearQueuedMessages?: () => void;
}
