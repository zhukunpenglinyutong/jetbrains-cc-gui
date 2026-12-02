import type { TodoItem, FileChangeSummary, SubagentInfo, SubagentHistoryResponse } from '../../types';

export type TabType = 'todo' | 'subagent' | 'files';

export interface StatusPanelProps {
  todos: TodoItem[];
  fileChanges: FileChangeSummary[];
  subagents: SubagentInfo[];
  subagentHistories?: Record<string, SubagentHistoryResponse>;
  currentSessionId?: string | null;
  currentProvider: string;
  /** Whether the panel is expanded */
  expanded?: boolean;
  /** Whether the conversation is currently streaming (active) */
  isStreaming?: boolean;
  /** Callback when a file is successfully undone */
  onUndoFile?: (filePath: string, reviewedKeys?: string[], origin?: { sessionId: string | null; provider: string }) => void;
  /** Callback with the submitted files after a successful discard. */
  onDiscardAll?: (files: FileChangeSummary[]) => void;
  /** Callback when user clicks Keep All (accept changes as new baseline) */
  onKeepAll?: () => void;
}

export const statusClassMap: Record<TodoItem['status'], string> = {
  pending: 'status-pending',
  in_progress: 'status-in-progress',
  completed: 'status-completed',
  skipped: 'status-skipped',
  failed: 'status-failed',
};

export const statusIconMap: Record<TodoItem['status'], string> = {
  pending: 'codicon-circle-outline',
  in_progress: 'codicon-loading',
  completed: 'codicon-check',
  skipped: 'codicon-circle-slash',
  failed: 'codicon-error',
};

/**
 * A plan step the provider will not change again. `failed` and `skipped` are
 * terminal as well, so the tab progress must count them or a plan that ends in
 * one of them looks stuck below N/N after the turn settles.
 */
export const isSettledTodoStatus = (status: TodoItem['status']): boolean =>
  status === 'completed' || status === 'failed' || status === 'skipped';

export const subagentStatusIconMap: Record<SubagentInfo['status'], string> = {
  running: 'codicon-loading',
  completed: 'codicon-check',
  error: 'codicon-error',
};
