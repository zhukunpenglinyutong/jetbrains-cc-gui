export type ClaudeRole = 'user' | 'assistant' | 'error' | 'task_notification' | 'notification' | 'compact_notification' | string;

export type ToolInput = Record<string, unknown>;

export interface CompactNotificationItem {
  type: 'stdout';
  text: string;
}

/**
 * Metadata for compact summary messages.
 * Contains information about the compaction operation.
 * The real transcript shape lives on a separate `type: 'system',
 * subtype: 'compact_boundary'` line under `compactMetadata`
 * ({ trigger, preTokens, postTokens, durationMs, … }).
 */
export interface CompactSummaryMetadata {
  messagesSummarized?: number;
  direction?: 'up_to' | 'from';
  userContext?: string;
  /** What initiated the compaction ('manual' | 'auto'). */
  trigger?: string;
  /** Context tokens before compaction. */
  preTokens?: number;
  /** Context tokens after compaction. */
  postTokens?: number;
  /** How long the compaction took, in milliseconds. */
  durationMs?: number;
  /** Native compaction boundary, including items with no readable summary. */
  native?: boolean;
  status?: string;
  timestamp?: string | number;
  /** Turn time is approximate; only item time identifies the actual boundary. */
  timestampSource?: 'item' | 'turn' | 'received';
}

/**
 * Type guard for CompactSummaryMetadata.
 */
export function isCompactSummaryMetadata(obj: unknown): obj is CompactSummaryMetadata {
  if (!obj || typeof obj !== 'object') return false;
  const m = obj as Record<string, unknown>;
  if (m.messagesSummarized !== undefined && typeof m.messagesSummarized !== 'number') return false;
  if (m.direction !== undefined && m.direction !== 'up_to' && m.direction !== 'from') return false;
  if (m.userContext !== undefined && typeof m.userContext !== 'string') return false;
  if (m.trigger !== undefined && typeof m.trigger !== 'string') return false;
  if (m.preTokens !== undefined && typeof m.preTokens !== 'number') return false;
  if (m.postTokens !== undefined && typeof m.postTokens !== 'number') return false;
  if (m.durationMs !== undefined && typeof m.durationMs !== 'number') return false;
  if (m.native !== undefined && typeof m.native !== 'boolean') return false;
  if (m.status !== undefined && typeof m.status !== 'string') return false;
  if (m.timestamp !== undefined && typeof m.timestamp !== 'string' && typeof m.timestamp !== 'number') return false;
  if (m.timestampSource !== undefined && !['item', 'turn', 'received'].includes(m.timestampSource as string)) return false;
  return true;
}

export type ClaudeContentBlock =
  | { type: 'text'; text?: string }
  | { type: 'thinking'; thinking?: string; text?: string; native?: boolean; status?: string }
  | { type: 'tool_use'; id?: string; name?: string; input?: ToolInput; timestamp?: string | number }
  | { type: 'image'; src?: string; mediaType?: string; alt?: string }
  | { type: 'attachment'; fileName?: string; mediaType?: string }
  | { type: 'task_notification'; icon: string; summary: string; status: string; detail?: string }
  | { type: 'compact_notification'; headerText: string; items: CompactNotificationItem[] }
  | { type: 'compact_summary'; title: string; content: string; metadata?: CompactSummaryMetadata };

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id?: string;
  content?: string | Array<{ type?: string; text?: string; source?: {
    type?: string; url?: string; data?: string; media_type?: string;
  } }>;
  is_error?: boolean;
  [key: string]: unknown;
}

export type ClaudeContentOrResultBlock = ClaudeContentBlock | ToolResultBlock;

/** Native identity used only to position requests in the current transcript. */
export interface CodexRequestOrigin {
  threadId?: string;
  turnId?: string;
}

export interface ClaudeRawMessage {
  content?: string | ClaudeContentOrResultBlock[];
  message?: { content?: string | ClaudeContentOrResultBlock[]; stop_reason?: string | null };
  type?: string;
  /** Origin indicates message source - used to filter synthetic messages */
  origin?: { kind: string };
  isMeta?: boolean;
  toolUseResult?: unknown;
  isCompactSummary?: boolean;
  [key: string]: unknown;
}

/** Represents a single message in the chat conversation. */
export interface ClaudeMessage {
  type: ClaudeRole;
  content?: string;
  raw?: ClaudeRawMessage | string;
  timestamp?: string | number;
  isStreaming?: boolean;
  isOptimistic?: boolean;
  /**
   * Runtime-only: numeric turn identifier for streaming assistant isolation.
   * Set by frontend during streaming to distinguish messages from different
   * conversation turns. Messages with different __turnId values should never
   * be merged. Undefined for history messages loaded from JSONL files.
   */
  __turnId?: number;
  /** Runtime-only: the last assistant row before a Claude compaction boundary. */
  __compactClosed?: boolean;
  /**
   * Runtime-only: marks assistant fragments received via window.onInterTurnMessage
   * during a background follow-up turn so multi-step tool loops share one bubble
   * across text/tool_use transitions without merging into adjacent turns.
   */
  __interTurn?: boolean;
  /** True on a user row the CLI persisted for a steer (`raw.steered` mirrors it). */
  steered?: boolean;
  /** Frontend steer attempt id; receipts are matched on this value. */
  steerId?: string;
  /** True while the CLI has not folded the steer into the running turn yet. */
  steerPending?: boolean;
  /**
   * Settled by a backstop (TTL / turn end) rather than by a fold receipt, so
   * delivery is still unconfirmed and the badge must stay neutral.
   */
  steerUnconfirmed?: boolean;
  /** The CLI started a separate turn for this queued message. */
  steerDeferred?: boolean;
  /**
   * Webview-only position inside the assistant row for this steer. Captured at
   * dispatch and re-anchored to the fold receipt for a live tool-boundary fold.
   */
  steerBoundary?: { text: string; blockCount: number; afterClosed?: boolean };
  [key: string]: unknown;
}

export interface CodexHistoryPageInfo {
  batchCount?: number;
  transitionToken?: string;
  pageId: string;
  sessionId: string;
  mode: 'replace' | 'prepend';
  fromTurn: number;
  toTurn: number;
  totalTurns: number;
  hasMore: boolean;
  loadedMessageCount: number;
  cursorReset?: boolean;
  source?: 'native' | 'legacy';
  cursor?: unknown;
  requestCursor?: unknown;
  partial?: boolean;
    /** CLI or native thread title carried with the page payload. */
  sessionTitle?: string | null;
}

export interface TodoItem {
  id?: string;
  content: string;
  /** agy's `update_steps` can leave a step in the terminal states `skipped` or `failed`. */
  status: 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed';
  /** IDs of tasks that block this task (numeric string format from TaskCreate/TaskUpdate, e.g., "1", "2") */
  blockedBy?: string[];
}

export interface HistorySessionSummary {
  cwd?: string;
  requiresCwdConfirmation?: boolean;
  sessionId: string;
  title: string;
  /** Running targets cannot be selected or deleted from history. */
  running?: boolean;
  /** Another chat window holds this thread's native writer; it outlives local turns. */
  ownedElsewhere?: boolean;
  /**
   * Absent when unknown: native thread metadata has no count until history has been read,
   * and a DSH count is left out when its history could not be read in time.
   */
  messageCount?: number;
  /** Scopes asynchronous counts to the metadata revision displayed by this list. */
  nativeRevision?: string;
  lastTimestamp?: string;
  isFavorited?: boolean;
  favoritedAt?: number;
  provider?: string; // 'claude' | 'codex' | 'grok' | 'opencode' | …
  /** Model used by this session when known (restored on open). */
  model?: string;
  /** Agent name when known (OpenCode / Claude). */
  agent?: string;
  fileSize?: number;
  entrypoint?: string; // Session entrypoint: 'cli', 'sdk-cli', 'claude-vscode', etc.
  /** Set by HistoryLoadService when session-titles.json carries a manual title. */
  hasCustomTitle?: boolean;
}

export interface HistoryData {
  provider?: string;
  success: boolean;
  error?: string;
  sessions?: HistorySessionSummary[];
  /** Message total; omitted while any listed session has an unknown count. */
  total?: number;
  favorites?: Record<string, { favoritedAt: number }>;
  /** Native Codex history source and opaque pagination state. */
  source?: 'native' | 'legacy';
  /** Prevents responses from an earlier list from changing the current history. */
  nativeRequestId?: string;
  cursor?: unknown;
  partial?: boolean;
  pageStatus?: 'loading' | 'error';
}

// File changes types
export type { FileChangeStatus, EditOperation, FileChangeSummary } from './fileChanges';

// Subagent types
export type {
  SubagentStatus,
  SubagentInfo,
  SubagentHistoryResponse,
  SubagentStatusSnapshot,
  SubagentStatusesResponse,
  TaskEvent,
  TaskEventMap,
  TaskEventStatus,
} from './subagent';
