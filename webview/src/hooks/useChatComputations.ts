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
import { displayTimestampMs } from '../utils/chatTimestamp';
import { displayToolResults, keepDisplayedLookup, type DisplayedLookup } from '../utils/displayToolResults';
import { parseRawMessage } from '../utils/rawMessage';
import { hasSameMessagePrefix } from '../utils/messageTail';
import {
  containsAnyTag,
  isTaskNotificationOnlyMessage,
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

type ToolScope = Pick<UseChatComputationsParams, 'currentProvider' | 'currentSessionId' | 'getContentBlocks'>;

function textOnly(content: unknown): boolean {
  return content == null || typeof content === 'string'
    || (Array.isArray(content) && content.every(block => block?.type === 'text'));
}

/** Only tool-derived state may reuse this array. Its last reply can contain older text. */
function useToolMessages(messages: ClaudeMessage[], scope: ToolScope | null): ClaudeMessage[] {
  const committed = useRef<{ scope: ToolScope; messages: ClaudeMessage[] } | null>(null);
  const snapshot = useMemo(() => {
    const tail = messages.at(-1);
    if (!scope || tail?.type !== 'assistant') return null;
    // Normalization drops tool results. The result index and native edit
    // ledger also read the two raw content fields in opposite orders.
    const raw = typeof tail.raw === 'object' ? tail.raw : undefined;
    if (!textOnly(raw?.content) || !textOnly(raw?.message?.content)
      || !textOnly(scope.getContentBlocks(tail))) return null;
    const previous = committed.current;
    if (previous?.scope === scope && hasSameMessagePrefix(previous.messages, messages)) return previous;
    return { scope, messages };
  }, [messages, scope]);
  useLayoutEffect(() => { committed.current = snapshot; }, [snapshot]);
  return snapshot?.messages ?? messages;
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
    // Display formatting removes the XML markers from task notifications.
    if (isTaskNotificationOnlyMessage(message)) continue;
    // Tool-result carriers are CLI-injected rows, not user input; a paginated
    // page can start with one, and it must never become the session title.
    if (isToolResultOnlyUserMessage(message)) continue;
    const candidate = getMessageText(message).trim();
    if (!candidate) continue;
    if (candidate.startsWith('<')) continue;
    if (containsAnyTag(candidate, INTERNAL_METADATA_TAGS)) continue;
    text = candidate;
    break;
  }
  if (!text) return fallbackTitle;
  // Keep surrogate pairs intact when truncating to the header budget.
  const prefix = /^(.{15})./su.exec(text);
  return prefix ? `${prefix[1]}...` : text;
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
  const toolScope = useMemo(() => streamingActive ? { currentProvider, currentSessionId, getContentBlocks } : null,
    [streamingActive, currentProvider, currentSessionId, getContentBlocks]);
  const toolMessages = useToolMessages(messages, toolScope);
  const rawResults = useMemo(() => new WeakMap<ClaudeRawMessage | ClaudeMessage, { results: ToolResultEntry[]; ids: string[] }>(), [currentSessionId]);
  const previousSnapshot = useRef<ToolResultSnapshot | null>(null);
  const { toolResults, repeated } = useMemo(() => {
    const repeated = new Set<string>();
    const seen = new Set<string>();
    const entries = new Map<string, ToolResultEntry>();
    for (const message of toolMessages) {
      // Older snapshots serialize user receipts. Cache their parsed blocks
      // by immutable row so a text delta cannot repeatedly decode them.
      const key = typeof message.raw === 'string' && message.type === 'user' ? message : message.raw;
      if (!key || typeof key !== 'object') continue;
      let extracted = rawResults.get(key);
      if (!extracted) {
        const raw = parseRawMessage(message.raw) as ClaudeRawMessage | null;
        if (!raw) continue;
        const content = raw.content ?? raw.message?.content;
        extracted = { results: [], ids: [] };
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === 'tool_result') extracted.results.push({ result: block, raw });
            if (block?.type === 'tool_use' && block.id) extracted.ids.push(block.id);
          }
        }
        rawResults.set(key, extracted);
      }
      for (const id of extracted.ids) {
        if (seen.has(id)) repeated.add(id);
        seen.add(id);
      }
      for (const entry of extracted.results) {
        const toolId = entry.result.tool_use_id;
        if (toolId) entries.set(toolId, entry);
      }
    }
    const previous = previousSnapshot.current;
    if (previous?.sessionId === currentSessionId && previous.entries.size === entries.size
      && Array.from(entries).every(([id, entry]) => previous.entries.get(id) === entry)) {
      return { toolResults: previous.entries, repeated };
    }
    previousSnapshot.current = { sessionId: currentSessionId, entries };
    return { toolResults: entries, repeated };
  }, [toolMessages, currentSessionId, rawResults]);

  const findToolResult = useCallback((toolUseId?: string, messageIndex?: number): ToolResultBlock | null => (
    toolUseId && typeof messageIndex === 'number' ? toolResults.get(toolUseId)?.result ?? null : null
  ), [toolResults]);

  const getToolResultRaw = useCallback<GetToolResultRawFn>(
    (toolUseId: string) => toolResults.get(toolUseId)?.raw ?? null,
    [toolResults],
  );

  // Resolve edits from their own ordered transcript, which may include native history outside the visible page.
  const editMessages = useCodexSessionEdits(currentProvider, currentSessionId, toolMessages, streamingActive);
  const fileChangesRef = useRef<FileChangeSummary[]>([]);
  const fileChangeMgmt = useFileChangesManagement({
    currentSessionId, currentSessionIdRef, messages, currentProvider, currentProviderRef, fileChangesRef,
    getContentBlocks, findToolResult,
  });
  const fileChanges = useFileChanges({
    messages: editMessages, getContentBlocks,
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

  const latestTurnMessages = useMemo(() => sliceLatestConversationTurn(toolMessages), [toolMessages]);

  const statusScopeMessages = useMemo(() => {
    // Codex needs all turns to track agent updates. Settled conversations
    // and text-only turns also show the full list, regardless of async work.
    if (currentProvider === 'codex' || !streamingActive) return toolMessages;
    const latestTurnHasToolUse = sliceHasToolUse(latestTurnMessages, getContentBlocks);
    // An async agent launched in an earlier turn can finish during this one.
    // Check for it only when the panel would otherwise narrow to this turn.
    const hasAsyncAgents = latestTurnHasToolUse
      && extractSubagentsFromMessages(toolMessages, getContentBlocks, findToolResult, getToolResultRaw, {})
        .some(subagent => subagent.isAsync === true);
    return computeStatusScopeMessages(streamingActive, hasAsyncAgents, latestTurnMessages, toolMessages, latestTurnHasToolUse);
  }, [currentProvider, streamingActive, latestTurnMessages, toolMessages, getContentBlocks, findToolResult, getToolResultRaw]);

  // agy replaces a session-wide checklist when an update succeeds. Other
  // providers focus on the current turn while streaming, and Codex keeps that
  // scope after the turn settles.
  const todoScopeMessages = streamingActive && currentProvider !== 'gemini' ? latestTurnMessages : toolMessages;

  const extractedSubagents = useSubagents({
    messages: statusScopeMessages,
    getContentBlocks,
    findToolResult,
    getToolResultRaw,
    subagentHistories,
  });

  const latestTurnSubagents = useMemo(
    () => (currentProvider === 'codex'
      ? selectLatestSubagentTurn(toolMessages, extractedSubagents)
      : extractedSubagents),
    [currentProvider, toolMessages, extractedSubagents],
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

  // The visible row map is independent of the raw receipt index. Reuse it
  // only when its own immutable prefix and tool-free tail are unchanged.
  const visibleToolMessages = useToolMessages(mergedMessages,
    currentProvider === 'claude' || repeated.size ? toolScope : null);
  const canRewindFromMessageIndex = useCallback(
    (userMessageIndex: number) => {
      if (userMessageIndex < 0 || userMessageIndex >= visibleToolMessages.length) return false;
      const current = visibleToolMessages[userMessageIndex];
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
      for (let i = userMessageIndex + 1; i < visibleToolMessages.length; i += 1) {
        const msg = visibleToolMessages[i];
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
    [visibleToolMessages, getContentBlocks],
  );

  const rewindableMessages = useMemo((): RewindableMessage[] => {
    if (currentProvider !== 'claude') return [];
    const result: RewindableMessage[] = [];
    for (let i = 0; i < visibleToolMessages.length - 1; i++) {
      if (!canRewindFromMessageIndex(i)) continue;
      const message = visibleToolMessages[i];
      const content = message.content || getMessageText(message);
      const timestamp = displayTimestampMs(message);
      const messagesAfterCount = visibleToolMessages.length - i - 1;
      result.push({ messageIndex: i, message, displayContent: content, timestamp, messagesAfterCount });
    }
    return result;
  }, [visibleToolMessages, currentProvider, canRewindFromMessageIndex, getMessageText]);

  const resolvedSessionTitle = useMemo(() => deriveSessionTitle({
    customSessionTitle,
    restoredSessionTitle,
    currentSessionId,
    messages,
    fallbackTitle: '',
    getMessageText,
  }), [customSessionTitle, restoredSessionTitle, currentSessionId, messages, getMessageText]);

  // Only chat rendering indexes merged rows. Edits and agents index their own
  // source arrays and must not inherit the display projection's row numbers.
  const displayedLookup = useRef<DisplayedLookup | null>(null);
  const findDisplayedResult = useMemo(() => {
    const lookup = displayToolResults(repeated, toolMessages, visibleToolMessages, getContentBlocks, findToolResult);
    if (lookup === findToolResult) {
      displayedLookup.current = null;
      return lookup;
    }
    displayedLookup.current = keepDisplayedLookup(
      displayedLookup.current, lookup, findToolResult, repeated, visibleToolMessages, getContentBlocks,
    );
    return displayedLookup.current.lookup;
  }, [repeated, toolMessages, visibleToolMessages, getContentBlocks, findToolResult]);

  return {
    findToolResult: findDisplayedResult,
    repeatedToolIds: repeated.size ? repeated : undefined,
    getToolResultRaw,
    fileChangeMgmt,
    filteredFileChanges,
    subagents,
    allSubagents: extractedSubagents,
    globalTodos,
    rewindableMessages,
    sessionTitle: resolvedSessionTitle || t('common.newSession'),
    resolvedSessionTitle,
  };
}
