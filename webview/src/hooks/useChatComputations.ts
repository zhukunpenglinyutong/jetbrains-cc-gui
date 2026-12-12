import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import type { TFunction } from 'i18next';
import type {
  ClaudeContentBlock,
  ClaudeMessage,
  ClaudeRawMessage,
  SubagentHistoryResponse,
  TodoItem,
  ToolResultBlock,
} from '../types';
import type { GetToolResultRawFn } from '../contexts/SubagentContext';
import type { RestoredSessionTitle } from '../contexts/SessionContext';
import type { RewindableMessage } from '../components/RewindSelectDialog';
import { formatTime } from '../utils/helpers';
import {
  containsAnyTag,
  hasTaskNotificationTag,
  INTERNAL_METADATA_TAGS,
} from '../utils/messageUtils';
import { extractTodosFromToolUse, extractAccumulatedTasks } from '../utils/todoToolNormalization';
import {
  computeStatusScopeMessages,
  finalizeSubagentsForSettledTurn,
  finalizeTodosForSettledTurn,
  isSteeredUserMessage,
  isToolResultOnlyUserMessage,
  selectLatestSubagentTurn,
  sliceLatestConversationTurn,
} from '../utils/turnScope';
import { FILE_MODIFY_TOOL_NAMES, isToolName, normalizeToolName } from '../utils/toolConstants';
import { extractSubagentsFromMessages, useSubagents } from './useSubagents';
import { useCodexSubagentStatusPolling } from './useCodexSubagentStatusPolling';
import { useFileChanges } from './useFileChanges';
import { useFileChangesManagement } from './useFileChangesManagement';
import { useCodexSessionEdits } from './useCodexSessionEdits';
import type { FileChangeSummary } from '../types';
import type { useMessageProcessing } from './useMessageProcessing';

interface UseChatComputationsParams {
  t: TFunction;
  messages: ClaudeMessage[];
  mergedMessages: ClaudeMessage[];
  subagentHistories: Record<string, SubagentHistoryResponse>;
  customSessionTitle: string | null;
  restoredSessionTitle: RestoredSessionTitle | null;
  streamingActive: boolean;
  currentProvider: string;
  currentSessionId: string | null;
  currentSessionIdRef: RefObject<string | null>;
  currentProviderRef?: RefObject<string>;
  getMessageText: ReturnType<typeof useMessageProcessing>['getMessageText'];
  getContentBlocks: ReturnType<typeof useMessageProcessing>['getContentBlocks'];
}

interface ToolResultEntry {
  result: ToolResultBlock;
  raw: ClaudeRawMessage;
}

interface ToolResultSnapshot {
  sessionId: string | null;
  entries: Map<string, ToolResultEntry>;
}

/**
 * Whether a message slice contains any assistant tool_use block. Used to decide
 * whether the latest-turn scope is carrying active tool work worth focusing on,
 * or is empty of tools (a reload snapshot / text-only turn) and should widen to
 * the full conversation so StatusPanel lists do not disappear.
 */
function sliceHasToolUse(
  messages: ClaudeMessage[],
  getContentBlocks: (message: ClaudeMessage) => ClaudeContentBlock[],
): boolean {
  for (const message of messages) {
    if (message.type !== 'assistant') continue;
    const blocks = getContentBlocks(message);
    for (const block of blocks) {
      if (block.type === 'tool_use') return true;
    }
  }
  return false;
}

/**
 * Resolve the title shown in the session header, in priority order: a
 * user-set custom title, the CLI-derived title carried by a history page,
 * then the first real prompt among the loaded messages. The CLI title matters
 * for paginated history: a page may not span the session's first prompt, so
 * prompt-derivation alone would surface a mid-conversation row.
 */
export function deriveSessionTitle(params: {
  customSessionTitle: string | null;
  restoredSessionTitle: RestoredSessionTitle | null;
  currentSessionId: string | null;
  messages: ClaudeMessage[];
  fallbackTitle: string;
  getMessageText: (message: ClaudeMessage) => string;
}): string {
  const {
    customSessionTitle,
    restoredSessionTitle,
    currentSessionId,
    messages,
    fallbackTitle,
    getMessageText,
  } = params;
  if (customSessionTitle) return customSessionTitle;
  // Only a title keyed to the session on screen may show; a stale entry from a
  // previously opened session falls through to the message-derived title.
  if (restoredSessionTitle && restoredSessionTitle.sessionId === currentSessionId) {
    return restoredSessionTitle.title;
  }
  if (messages.length === 0) return fallbackTitle;
  // Pick the first REAL prompt: skip meta/caveat messages and anything whose
  // text is raw internal XML (e.g. <local-command-caveat>) so the tag is
  // never leaked as the session title.
  let text = '';
  for (const message of messages) {
    if (message.type !== 'user') continue;
    const raw = message.raw;
    if (raw && typeof raw === 'object' && raw.isMeta === true) continue;
    // Tool-result carriers are CLI-injected rows, not user input; a paginated
    // page can start with one, and it must never become the session title.
    if (isToolResultOnlyUserMessage(message)) continue;
    const candidate = getMessageText(message).trim();
    if (!candidate) continue;
    if (candidate.startsWith('<')) continue;
    if (containsAnyTag(candidate, INTERNAL_METADATA_TAGS) || hasTaskNotificationTag(candidate)) continue;
    text = candidate;
    break;
  }
  if (!text) return fallbackTitle;
  return text.length > 15 ? `${text.substring(0, 15)}...` : text;
}

export function deriveTodosForTurn(
  turnMessages: ClaudeMessage[],
  getContentBlocks: (message: ClaudeMessage) => ClaudeContentBlock[],
  streamingActive: boolean,
  currentProvider: string,
  getToolResult?: (toolId: string) => ToolResultBlock | undefined,
): TodoItem[] {
  const scopedMessages = currentProvider === 'codex'
    ? sliceLatestConversationTurn(turnMessages)
    : turnMessages;
  let latestTodos: ReturnType<typeof extractTodosFromToolUse> = null;
  let sawEmptyClaudeSnapshot = false;
  for (let i = scopedMessages.length - 1; i >= 0; i--) {
    const msg = scopedMessages[i];
    if (msg.type !== 'assistant') continue;
    const blocks = getContentBlocks(msg);
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j];
      if (block.type !== 'tool_use') continue;
      const todos = extractTodosFromToolUse(block);
      if (!todos) continue;

      const input = block.input;
      const isAgySnapshot = normalizeToolName(block.name ?? '') === 'update_steps';
      if (isAgySnapshot) {
        if (getToolResult) {
          const result = block.id ? getToolResult(block.id) : undefined;
          if (!result || result.is_error) continue;
        }
        // A successful empty step list clears the plan, including across turns.
        if (Array.isArray(input?.steps) && input.steps.length === 0) return [];
      }
      if (todos.length > 0) {
        latestTodos = todos;
        break;
      }
      if (!isAgySnapshot && (
        (Array.isArray(input?.todos) && input.todos.length === 0)
        || (Array.isArray(input?.plan) && input.plan.length === 0)
      )) {
        if (currentProvider === 'codex') {
          latestTodos = todos;
          break;
        }
        sawEmptyClaudeSnapshot = true;
      }
    }
    if (latestTodos) break;
  }

  const accumulatedTasks = sawEmptyClaudeSnapshot
    ? extractAccumulatedTasks(scopedMessages, getContentBlocks)
    : null;
  if (accumulatedTasks && accumulatedTasks.length > 0) {
    return accumulatedTasks;
  }

  if (latestTodos !== null) {
    return finalizeTodosForSettledTurn(latestTodos, streamingActive, currentProvider);
  }

  return accumulatedTasks ?? extractAccumulatedTasks(scopedMessages, getContentBlocks);
}

/**
 * Bundles all chat-view derived computations: tool result lookup table,
 * subagent extraction, todos, rewindable messages, file change filtering,
 * and session title.
 *
 * Stage 5 of TASK-P1-01 — moves ~120 lines of computation out of App.tsx.
 */
export function useChatComputations({
  t,
  messages,
  mergedMessages,
  subagentHistories,
  customSessionTitle,
  restoredSessionTitle,
  streamingActive,
  currentProvider,
  currentSessionId,
  currentSessionIdRef,
  currentProviderRef,
  getMessageText,
  getContentBlocks,
}: UseChatComputationsParams) {
  const rawResults = useMemo(() => new WeakMap<ClaudeRawMessage, ToolResultEntry[]>(), [currentSessionId]);
  const previousSnapshot = useRef<ToolResultSnapshot | null>(null);
  const toolResults = useMemo(() => {
    const entries = new Map<string, ToolResultEntry>();
    for (const message of messages) {
      const raw = message.raw;
      if (!raw || typeof raw !== 'object') continue;
      let extracted = rawResults.get(raw);
      if (!extracted) {
        const content = raw.content ?? raw.message?.content;
        extracted = Array.isArray(content)
          ? content.filter((block): block is ToolResultBlock => block?.type === 'tool_result')
            .map((result) => ({ result, raw }))
          : [];
        rawResults.set(raw, extracted);
      }
      for (const entry of extracted) {
        const toolId = entry.result.tool_use_id;
        if (toolId) entries.set(toolId, entry);
      }
    }
    const previous = previousSnapshot.current;
    if (previous?.sessionId === currentSessionId && previous.entries.size === entries.size
      && Array.from(entries).every(([id, entry]) => previous.entries.get(id) === entry)) {
      return previous.entries;
    }
    previousSnapshot.current = { sessionId: currentSessionId, entries };
    return entries;
  }, [messages, currentSessionId, rawResults]);

  const findToolResult = useCallback((toolUseId?: string, messageIndex?: number): ToolResultBlock | null => (
    toolUseId && typeof messageIndex === 'number' ? toolResults.get(toolUseId)?.result ?? null : null
  ), [toolResults]);

  const getToolResultRaw = useCallback<GetToolResultRawFn>(
    (toolUseId: string) => toolResults.get(toolUseId)?.raw ?? null,
    [toolResults],
  );

  // File changes (depend on findToolResult which is now stable above).
  const editMessages = useCodexSessionEdits(currentProvider, currentSessionId, messages, streamingActive);
  const fileChangesRef = useRef<FileChangeSummary[]>([]);
  const fileChangeMgmt = useFileChangesManagement({
    currentSessionId, currentSessionIdRef, messages, currentProvider, currentProviderRef, fileChangesRef,
    getContentBlocks, findToolResult,
  });
  const fileChanges = useFileChanges({
    messages: editMessages, getContentBlocks, findToolResult,
    ignoredLedgerKeys: fileChangeMgmt.ignoredLedgerKeys,
    confirmedEditKeys: fileChangeMgmt.confirmedEditKeys,
    // Sidechain Edit/Write from Agent/Task tools must appear in the Edits tab too
    subagentHistories,
    currentSessionId,
    currentProvider,
  });
  // Bridge receipts can arrive during a concurrent render. Give them the committed ledger.
  useLayoutEffect(() => {
    fileChangesRef.current = fileChanges;
  }, [fileChanges]);

  const filteredFileChanges = useMemo(() => {
    if (fileChangeMgmt.processedFiles.length === 0) return fileChanges;
    const processedSet = new Set(fileChangeMgmt.processedFiles);
    return fileChanges.filter((fc) => !processedSet.has(fc.filePath));
  }, [fileChanges, fileChangeMgmt.processedFiles]);

  const latestTurnMessages = useMemo(() => sliceLatestConversationTurn(messages), [messages]);

  // A run_in_background agent outlives the turn that launched it: the main turn
  // settles while the sidechain keeps running, and its terminal report arrives
  // as a later turn's task-notification user message. The turn-scoped narrowing
  // below exists to focus sync tool progress on the current turn; if the
  // session contains any async agent, narrowing would drop the agent's card
  // from StatusPanel while the user waits for it to return — the reported
  // "subagent list disappears after the session ends" symptom. Keep the full
  // conversation in scope in that case. The check reuses the same extraction
  // as the list itself (isAsyncAgentInput on the raw tool input) so the two
  // can never disagree.
  const asyncAgentPresence = useMemo(
    () => extractSubagentsFromMessages(messages, getContentBlocks, findToolResult, getToolResultRaw, {})
      .some((subagent) => subagent.isAsync === true),
    [messages, getContentBlocks, findToolResult, getToolResultRaw],
  );

  // While streaming, focus on the current turn's task progress; once settled
  // (history replay or idle), widen the scope to the whole conversation -
  // otherwise a multi-turn history session whose last turn has no task tool
  // would lose its task and subagent lists entirely.
  //
  // Exception: if the latest-turn slice carries no tool_use at all (e.g. a
  // same-session reload snapshot whose latest turn predates the active work, or
  // a text-only turn), widen to the full conversation. Without this, the
  // StatusPanel subagent list can briefly disappear when a deferred
  // reload's message refresh lands at the frontend a moment before the
  // stream-end signal flips streamingActive back to false. Widening only adds
  // content (earlier turns' settled items) - it never drops the current turn's.
  // A session with any async agent likewise never narrows (see asyncAgentPresence).
  const statusScopeMessages = useMemo(() => {
    const latestTurnHasToolUse = latestTurnMessages.length > 0 && sliceHasToolUse(latestTurnMessages, getContentBlocks);
    return computeStatusScopeMessages(streamingActive, asyncAgentPresence, latestTurnMessages, messages, latestTurnHasToolUse);
  }, [streamingActive, asyncAgentPresence, latestTurnMessages, messages, getContentBlocks]);

  // agy replaces a session-wide checklist when an update succeeds. Other
  // providers focus on the current turn while streaming, and Codex keeps that
  // scope after the turn settles.
  const todoScopeMessages = streamingActive && currentProvider !== 'gemini' ? latestTurnMessages : messages;

  const extractedSubagents = useSubagents({
    messages: currentProvider === 'codex' ? messages : statusScopeMessages,
    getContentBlocks,
    findToolResult,
    getToolResultRaw,
    subagentHistories,
  });

  const latestTurnSubagents = useMemo(
    () => (currentProvider === 'codex'
      ? selectLatestSubagentTurn(messages, extractedSubagents)
      : extractedSubagents),
    [currentProvider, messages, extractedSubagents],
  );

  const subagents = useMemo(
    () => finalizeSubagentsForSettledTurn(latestTurnSubagents, streamingActive),
    [latestTurnSubagents, streamingActive],
  );

  useCodexSubagentStatusPolling({ subagents, currentSessionId, currentProvider });

  const globalTodos = useMemo(() => {
    return deriveTodosForTurn(todoScopeMessages, getContentBlocks, streamingActive, currentProvider,
      (id) => toolResults.get(id)?.result);
  }, [todoScopeMessages, getContentBlocks, streamingActive, currentProvider, toolResults]);

  const canRewindFromMessageIndex = useCallback(
    (userMessageIndex: number) => {
      if (userMessageIndex < 0 || userMessageIndex >= mergedMessages.length) return false;
      const current = mergedMessages[userMessageIndex];
      if (current.type !== 'user') return false;
      if ((current.content || '').trim() === '[tool_result]') return false;
      // A steered row is an insert into the running turn, not a turn start:
      // rewinding from it would cut the turn at the remark, not the question.
      if (isSteeredUserMessage(current)) return false;
      const raw = current.raw;
      if (raw && typeof raw !== 'string') {
        const content = raw.content ?? raw.message?.content;
        if (Array.isArray(content) && content.some((block) => block && block.type === 'tool_result')) {
          return false;
        }
      }
      for (let i = userMessageIndex + 1; i < mergedMessages.length; i += 1) {
        const msg = mergedMessages[i];
        // A steered row does not end the turn: the tool calls after it still
        // belong to the same turn, so keep scanning past it.
        if (msg.type === 'user' && !isSteeredUserMessage(msg)) break;
        const blocks = getContentBlocks(msg);
        for (const block of blocks) {
          if (block.type !== 'tool_use') continue;
          if (isToolName(block.name, FILE_MODIFY_TOOL_NAMES)) return true;
        }
      }
      return false;
    },
    [mergedMessages, getContentBlocks],
  );

  const rewindableMessages = useMemo((): RewindableMessage[] => {
    if (currentProvider !== 'claude') return [];
    const result: RewindableMessage[] = [];
    for (let i = 0; i < mergedMessages.length - 1; i++) {
      if (!canRewindFromMessageIndex(i)) continue;
      const message = mergedMessages[i];
      const content = message.content || getMessageText(message);
      const timestamp = message.timestamp ? formatTime(message.timestamp) : undefined;
      const messagesAfterCount = mergedMessages.length - i - 1;
      result.push({ messageIndex: i, message, displayContent: content, timestamp, messagesAfterCount });
    }
    return result;
  }, [mergedMessages, currentProvider, canRewindFromMessageIndex, getMessageText]);

  const sessionTitle = useMemo(() => deriveSessionTitle({
    customSessionTitle,
    restoredSessionTitle,
    currentSessionId,
    messages,
    fallbackTitle: t('common.newSession'),
    getMessageText,
  }), [customSessionTitle, restoredSessionTitle, currentSessionId, messages, t, getMessageText]);

  return {
    findToolResult,
    getToolResultRaw,
    fileChangeMgmt,
    filteredFileChanges,
    subagents,
    allSubagents: extractedSubagents,
    globalTodos,
    rewindableMessages,
    sessionTitle,
  };
}
