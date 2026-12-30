import { FALLBACK_SLOT, RequestRecords, useRequestRecords } from './RequestJournal';
import { Fragment, memo, useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, forwardRef, useImperativeHandle, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import type { ClaudeMessage, ClaudeContentBlock, CodexHistoryPageInfo, ToolResultBlock } from '../types';
import { getBackgroundSnapshot, subscribeBackgroundTasks } from '../utils/backgroundTasks';
import { sendBridgeEvent } from '../utils/bridge';
import { linkAddressForCopy } from '../utils/linkify';
import { hasSameMessagePrefix } from '../utils/messageTail';
import { MessageItem } from './MessageItem';
import type { DirectoryPage } from '../hooks/useHistoryDirectory';
import { ActivityChoices, activityTimeline, assistantLayout, type AssistantLayout } from './MessageItem/activityTimeline';
import type { ToolBlock } from './MessageItem/groupBlocks';
import WaitingIndicator from './WaitingIndicator';
import { ContextMenu } from './ContextMenu';
import { useContextMenu, copySelection } from '../hooks/useContextMenu.js';
import { quoteToChatInput } from '../utils/quoteUtils';
import type { MessageListRevealHandle } from './ConversationSearch/types';
import {
  DETAILED_OUTPUT_ENABLED_EVENT,
  getDetailedOutputEnabled,
  type DetailedOutputEnabledChangedDetail,
} from '../utils/detailedOutputPreference';

/** Keep pagination aligned to complete user turns so assistant/tool chains are never split. */
const INITIAL_VISIBLE_TURNS = 5;
const REVEAL_TURN_PAGE_SIZE = 5;
const HISTORY_DISK_PAGE_SIZE = 30;

function isHumanUserMessage(message: ClaudeMessage): boolean {
  if (message.type !== 'user') return false;

  const raw = typeof message.raw === 'object' && message.raw !== null ? message.raw : null;
  const nestedMessage = raw?.message;
  const rawContent = raw?.content ?? (
    typeof nestedMessage === 'object' && nestedMessage !== null ? nestedMessage.content : undefined
  );

  // A steer correction continues the turn it was injected into. Counting it as
  // a human turn start would split one turn at the steer boundary, so the
  // directory preview of that turn shows the prompt and corrections without
  // the answer (the paging boundary hides everything before it). Every row
  // carrying a steer identity — live bubble, pending badge, unconfirmed
  // backstop, or the persisted copy — stays inside its original turn. A
  // deferred steer is the exception: the CLI ran it as a separate turn, so it
  // starts that turn (mirrors turnScope's continuesTurn rule).
  // A row the history already marks as deferred (Java writes raw.steered =
  // false beside the attempt id) ran as its own turn, exactly like the live
  // steerDeferred flag.
  const steerDeferredRow = message.steerDeferred === true || raw?.steered === false;
  const steerContinuesTurn = !steerDeferredRow && (message.steered === true
    || raw?.steered === true
    || !!message.steerId || !!raw?.steerId || message.steerPending === true || message.steerUnconfirmed === true);
  if (steerContinuesTurn || raw?.isCompactSummary || raw?.isMeta || raw?.toolUseResult) return false;
  if (Array.isArray(rawContent)) {
    return rawContent.some((block) => block
      && typeof block === 'object'
      && (block.type === 'text' || block.type === 'image' || block.type === 'attachment'));
  }

  return message.content !== '[tool_result]';
}

function getFirstMessageBoundaryKey(message: ClaudeMessage | undefined): string | undefined {
  if (!message) return undefined;
  if (typeof message.id === 'string') return `id:${message.id}`;
  if (typeof message.raw === 'object' && message.raw !== null && typeof message.raw.uuid === 'string') {
    return `uuid:${message.raw.uuid}`;
  }
  if (message.timestamp) return `timestamp:${message.type}:${message.timestamp}`;
  return `content:${message.type}:${message.content ?? ''}`;
}

function extractToolResultPreview(result: ToolResultBlock | null | undefined): string {
  if (!result) return 'pending';

  let text = '';
  if (typeof result.content === 'string') {
    text = result.content;
  } else if (Array.isArray(result.content)) {
    text = result.content
      .flatMap((item) => (item && typeof item.text === 'string' && item.text ? [item.text] : []))
      .join('\n');
  }

  const preview = text.length > 200 ? text.slice(0, 200) : text;
  return `${result.is_error === true ? 'error' : 'ok'}:${text.length}:${preview}`;
}

function getMessageToolResultSignature(
  blocks: ClaudeContentBlock[],
  messageIndex: number,
  findToolResult: (toolId: string | undefined, messageIndex: number) => ToolResultBlock | null | undefined,
): string {
  const toolUses = blocks.filter(
    (block): block is Extract<ClaudeContentBlock, { type: 'tool_use' }> => block.type === 'tool_use',
  );
  if (toolUses.length === 0) return '';

  return toolUses
    .map((block) => `${block.id ?? 'unknown'}:${extractToolResultPreview(findToolResult(block.id, messageIndex))}`)
    .join('|');
}

export interface TurnWindow {
  startIndexes: readonly number[];
  hiddenTurns: number;
  page?: DirectoryPage;
}

interface MessageListProps {
  messages: ClaudeMessage[];
  messageKeys: readonly string[];
  messageScope?: string;
  streamingActive: boolean;
  isThinking: boolean;
  loading: boolean;
  loadingStartTime: number | null;
  waitingLabel?: string;
  t: TFunction;
  getMessageText: (message: ClaudeMessage) => string;
  getContentBlocks: (message: ClaudeMessage) => ClaudeContentBlock[];
  findToolResult: (toolId: string | undefined, messageIndex: number, block?: ToolBlock) => ToolResultBlock | null | undefined;
  extractMarkdownContent: (message: ClaudeMessage) => string;
  messagesEndRef: React.RefObject<HTMLDivElement | null>;
  onMessageNodeRef?: (id: string, node: HTMLDivElement | null) => void;
  historyTurn?: React.ReactNode;
  earlierPromptCount?: number;
  onTurnWindowChange?: (turns: TurnWindow) => void;
  onNavigateToProviderSettings?: () => void;
  onNavigateToDependencySettings?: () => void;
  /** Current active provider id; forwarded to MessageItem for streaming-connect label. */
  currentProvider?: string;
  currentSessionId?: string | null;
}

export const MessageList = memo(forwardRef<MessageListRevealHandle, MessageListProps>(function MessageList({
  messages,
  messageKeys,
  messageScope,
  streamingActive,
  isThinking,
  loading,
  loadingStartTime,
  waitingLabel,
  t,
  getMessageText,
  getContentBlocks,
  findToolResult,
  extractMarkdownContent,
  messagesEndRef,
  onMessageNodeRef,
  historyTurn,
  earlierPromptCount,
  onTurnWindowChange,
  onNavigateToProviderSettings,
  onNavigateToDependencySettings,
  currentProvider,
  currentSessionId,
}, ref) {
  const [revealedTurnCount, setRevealedTurnCount] = useState(0);
  const [historyPageInfo, setHistoryPageInfo] = useState<CodexHistoryPageInfo | null>(null);
  const [directoryRevision, setDirectoryRevision] = useState(0);
  const [loadingEarlierHistory, setLoadingEarlierHistory] = useState(false);
  const loadingEarlierHistoryRef = useRef(false);

  const [detailedOutputEnabled, setDetailedOutputEnabled] = useState(() =>
    getDetailedOutputEnabled()
  );

  // Context menu for message list (copy link address / copy + quote selection)
  const ctxMenu = useContextMenu();
  const containerRef = useRef<HTMLDivElement | null>(null);

  const handleMessageContextMenu = useCallback((e: React.MouseEvent) => {
    const target = e.target as HTMLElement | null;
    const onLink = Boolean(target?.closest?.('a[href]'));
    const hasSelection = (window.getSelection()?.toString() ?? '').trim().length > 0;
    if (onLink || hasSelection) {
      ctxMenu.open(e);
    }
  }, [ctxMenu.open]);

  // Hotkey (Ctrl/Cmd+Shift+Q): quote the current selection when it lives inside the message list.
  useEffect(() => {
    const handleQuoteHotkey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'q' || !event.shiftKey || !(event.ctrlKey || event.metaKey)) return;
      const sel = window.getSelection();
      const selectedText = sel?.toString() ?? '';
      if (!selectedText.trim()) return;
      const anchor = sel?.anchorNode ?? null;
      const anchorElement = anchor instanceof Element ? anchor : anchor?.parentElement ?? null;
      if (!containerRef.current || !anchorElement || !containerRef.current.contains(anchorElement)) return;
      event.preventDefault();
      quoteToChatInput(selectedText);
    };
    window.addEventListener('keydown', handleQuoteHotkey);
    return () => window.removeEventListener('keydown', handleQuoteHotkey);
  }, []);

  // A provider switch can reuse a session ID. Reset both the visible window
  // and the disk cursor before rendering a different conversation.
  const sessionIdentity = messageScope ?? (currentSessionId != null
    ? `session:${currentProvider}:${currentSessionId}`
    : `boundary:${currentProvider}:${getFirstMessageBoundaryKey(messages[0]) ?? ''}`);
  const [prevSessionIdentity, setPrevSessionIdentity] = useState(sessionIdentity);
  if (prevSessionIdentity !== sessionIdentity) {
    setPrevSessionIdentity(sessionIdentity);
    setRevealedTurnCount(0);
    setLoadingEarlierHistory(false);
    setHistoryPageInfo(null);
  }

  const historyProvider = currentProvider === 'codex' || currentProvider === 'claude' ? currentProvider : null;
  useLayoutEffect(() => {
    loadingEarlierHistoryRef.current = false;
    if (!historyProvider || !currentSessionId) return;

    // Page info can arrive before the list mounts. Read only the active
    // provider's cache and subscribe to its events before the first paint.
    const cached = historyProvider === 'codex' ? window.__codexHistoryPageInfo : window.__claudeHistoryPageInfo;
    if (cached?.sessionId === currentSessionId) setHistoryPageInfo(cached);

    const finishPage = () => {
      setLoadingEarlierHistory(false);
      loadingEarlierHistoryRef.current = false;
    };
    let previous = cached?.sessionId === currentSessionId ? cached : undefined;
    const clearPages = () => {
      previous = undefined;
      setHistoryPageInfo(null);
      setRevealedTurnCount(0);
      setDirectoryRevision(value => value + 1);
      finishPage();
    };
    const handlePageInfo = (event: Event) => {
      const info = (event as CustomEvent<CodexHistoryPageInfo>).detail;
      if (info?.sessionId !== currentSessionId) return;
      if (info.cursorReset || info.mode === 'replace' || (previous && info.fromTurn > previous.fromTurn)) {
        setDirectoryRevision(value => value + 1);
      }
      previous = info;
      setHistoryPageInfo(info);
      finishPage();
    };
    const handlePageError = (event: Event) => {
      const error = (event as CustomEvent<{ sessionId?: string }>).detail;
      if (!error?.sessionId || error.sessionId === currentSessionId) finishPage();
    };
    const infoEvent = `${historyProvider}-history-page-info`;
    const errorEvent = `${historyProvider}-history-page-error`;
    window.addEventListener('history-pages-cleared', clearPages);
    window.addEventListener(infoEvent, handlePageInfo);
    window.addEventListener(errorEvent, handlePageError);
    return () => {
      window.removeEventListener('history-pages-cleared', clearPages);
      window.removeEventListener(infoEvent, handlePageInfo);
      window.removeEventListener(errorEvent, handlePageError);
    };
  }, [historyProvider, currentSessionId]);

  const committedTurns = useRef<{ sessionIdentity: string; messages: ClaudeMessage[]; indexes: number[] } | null>(null);
  const userTurnStartIndexes = useMemo(() => {
    // Revising an assistant reply cannot move a human turn boundary.
    const previous = committedTurns.current;
    if (previous?.sessionIdentity === sessionIdentity && messages.at(-1)?.type === 'assistant'
      && hasSameMessagePrefix(previous.messages, messages)) return previous.indexes;
    return messages.reduce<number[]>((indexes, message, index) => {
      if (isHumanUserMessage(message)) indexes.push(index);
      return indexes;
    }, []);
  }, [messages, sessionIdentity]);
  useLayoutEffect(() => {
    committedTurns.current = messages.at(-1)?.type === 'assistant'
      ? { sessionIdentity, messages, indexes: userTurnStartIndexes }
      : null;
  }, [messages, sessionIdentity, userTurnStartIndexes]);
  const visibleTurnCount = Math.min(
    userTurnStartIndexes.length,
    INITIAL_VISIBLE_TURNS + revealedTurnCount,
  );
  const hiddenTurnCount = userTurnStartIndexes.length - visibleTurnCount;
  const collapsedCount = hiddenTurnCount > 0 ? userTurnStartIndexes[hiddenTurnCount] : 0;
  const shouldCollapse = collapsedCount > 0;
  const nextTurnCount = Math.min(REVEAL_TURN_PAGE_SIZE, hiddenTurnCount);

  const canLoadEarlierFromDisk = historyPageInfo?.hasMore === true;
  const nativePage = historyPageInfo?.source === 'native';
  const remaining = (nativePage ? earlierPromptCount : undefined) ?? historyPageInfo?.fromTurn ?? 0;
  const handleRevealMore = useCallback(() => {
    if (hiddenTurnCount > 0) {
      setRevealedTurnCount((prev) => prev + REVEAL_TURN_PAGE_SIZE);
      return;
    }
    if (!historyProvider || !currentSessionId || !historyPageInfo?.hasMore || loadingEarlierHistoryRef.current) {
      return;
    }

    loadingEarlierHistoryRef.current = true;
    setLoadingEarlierHistory(true);
    const eventName = `load_${historyProvider}_history_page`;
    const sent = sendBridgeEvent(eventName, JSON.stringify({
      sessionId: currentSessionId,
      ...(historyProvider === 'codex' && historyPageInfo.source === 'native'
        ? { cursor: historyPageInfo.cursor }
        : { beforeTurn: historyPageInfo.fromTurn }),
      // File-backed Codex pagination can reset the cursor and replace the whole transcript.
      ...(historyProvider === 'codex' && historyPageInfo.source !== 'native'
        ? { sequenceAtRequest: window.__minAcceptedUpdateSequence ?? 0 }
        : {}),
    }));
    if (!sent) {
      loadingEarlierHistoryRef.current = false;
      setLoadingEarlierHistory(false);
    }
  }, [currentSessionId, hiddenTurnCount, historyPageInfo, historyProvider]);

  // Imperative API so the in-page search can expand everything before scanning.
  // Returns the number of messages that were just revealed (0 when nothing
  // was collapsed). This lets the search panel surface "Expanded N earlier
  // messages" exactly once per panel-open, per the agreed design.
  useImperativeHandle(ref, (): MessageListRevealHandle => ({
    revealTurn: (turn) => {
      // Mount only the missing prefix through the requested turn, keeping the rest collapsed.
      const needed = userTurnStartIndexes.length - INITIAL_VISIBLE_TURNS - turn;
      setRevealedTurnCount(previous => Math.max(previous, needed));
    },
    revealAll: () => {
      const previouslyHidden = collapsedCount;
      if (previouslyHidden === 0) return 0;
      setRevealedTurnCount(userTurnStartIndexes.length);
      return previouslyHidden;
    },
  }), [collapsedCount, userTurnStartIndexes.length]);

  const directoryPage = useMemo<DirectoryPage | undefined>(() => {
    if (!historyProvider || !historyPageInfo?.hasMore) return;
    const loadedIds = historyPageInfo.source === 'native' ? new Set<string>() : undefined;
    if (loadedIds) {
      for (const index of userTurnStartIndexes) {
        const raw = messages[index].raw;
        if (typeof raw === 'object' && typeof raw?.uuid === 'string') loadedIds.add(raw.uuid);
      }
    }
    return { provider: historyProvider, info: historyPageInfo, loadedIds, revision: directoryRevision };
    // Stable indexes mean only the final assistant message changed.
  }, [historyProvider, historyPageInfo, userTurnStartIndexes, directoryRevision]);

  // Pagination and the directory must agree on human turns, including image-only prompts.
  useLayoutEffect(() => {
    onTurnWindowChange?.({ startIndexes: userTurnStartIndexes, hiddenTurns: hiddenTurnCount, page: directoryPage });
  }, [userTurnStartIndexes, hiddenTurnCount, onTurnWindowChange, directoryPage]);

  useEffect(() => {
    const handler = (event: Event) => {
      const custom = event as CustomEvent<DetailedOutputEnabledChangedDetail>;
      if (custom.detail && typeof custom.detail.enabled === 'boolean') {
        setDetailedOutputEnabled(custom.detail.enabled);
      }
    };
    window.addEventListener(DETAILED_OUTPUT_ENABLED_EVENT, handler);
    return () => window.removeEventListener(DETAILED_OUTPUT_ENABLED_EVENT, handler);
  }, []);

  const visibleMessages = useMemo(
    () => (shouldCollapse ? messages.slice(collapsedCount) : messages),
    [messages, shouldCollapse, collapsedCount]
  );
  const activityChoices = useMemo(() => new Map<string, boolean>(), [sessionIdentity]);
  const liveTasks = useSyncExternalStore(subscribeBackgroundTasks,
    () => currentProvider === 'gemini' ? getBackgroundSnapshot('gemini', currentSessionId).tasks : undefined);
  const taskStatuses = useMemo(() => liveTasks?.length
    ? new Map(liveTasks.map(task => [task.taskId, task.status])) : undefined, [liveTasks]);
  const taskResults = currentProvider === 'gemini' ? findToolResult : undefined;
  const layoutCache = useMemo(() => new WeakMap<ClaudeMessage, { streaming: boolean; layout: AssistantLayout }>(),
    [getContentBlocks, sessionIdentity, currentProvider]);
  const timeline = useMemo(() => activityTimeline(visibleMessages, collapsedCount, (message, index) => {
    const streaming = streamingActive && index === messages.length - 1;
    const cached = layoutCache.get(message);
    if (cached?.streaming === streaming) return cached.layout;
    // Only task checks depend on a later receipt or a changing live list.
    let dependsOnReceipt = false;
    const layout = assistantLayout(cached?.layout.blocks ?? getContentBlocks(message), streaming, currentProvider, block => {
      dependsOnReceipt = true;
      return taskResults?.(block.id, index, block);
    }, taskStatuses);
    if (!dependsOnReceipt) layoutCache.set(message, { streaming, layout });
    return layout;
  }), [visibleMessages, collapsedCount, streamingActive, messages.length, layoutCache, getContentBlocks, currentProvider, taskResults, taskStatuses]);
  const toolSignatureCache = useMemo(
    () => new WeakMap<ClaudeMessage, { messageIndex: number; signature: string }>(),
    [getContentBlocks, findToolResult, currentSessionId, taskStatuses],
  );
  const requests = useRequestRecords(
    sessionIdentity, messageKeys, userTurnStartIndexes, timeline.layouts, messages,
  );
  let turnAnchor = '';
  return (
    // The root carries the conversation zoom so Ctrl+wheel scales messages only, never the input area.
    <div ref={containerRef} className="conversation-zoom" onContextMenu={handleMessageContextMenu}>
      {ctxMenu.visible && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={ctxMenu.close}
          items={[
            // Link action first (browser convention), and independent of any
            // text selection so right-clicking a link alone still offers it.
            ...(ctxMenu.linkHref ? [{
              label: t('contextMenu.copyLink', 'Copy Link Address'),
              action: () => copySelection(null, linkAddressForCopy(ctxMenu.linkHref ?? '')),
            }] : []),
            ...(ctxMenu.selectedText ? [
              { label: t('contextMenu.quote', 'Quote'), action: () => quoteToChatInput(ctxMenu.selectedText) },
              { label: t('contextMenu.copy', 'Copy'), action: () => copySelection(ctxMenu.savedRange, ctxMenu.selectedText) },
            ] : []),
          ]}
        />
      )}
      {historyTurn}
      {(shouldCollapse || canLoadEarlierFromDisk) && (
        <div
          className="collapsed-messages-indicator"
          onClick={handleRevealMore}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleRevealMore();
            }
          }}
        >
          {loadingEarlierHistory
            ? t('chat.loadingEarlierTurns')
            : shouldCollapse
              ? t('chat.showEarlierTurns', {
                count: nextTurnCount,
                remaining: hiddenTurnCount,
                total: historyPageInfo?.totalTurns,
              })
              : remaining === 0 ? t('chat.directory.earlier') : t('chat.loadEarlierTurns', {
                count: Math.min(HISTORY_DISK_PAGE_SIZE, remaining),
                remaining,
                total: nativePage ? remaining + userTurnStartIndexes.length : historyPageInfo?.totalTurns ?? 0,
              })}
        </div>
      )}

      <ActivityChoices.Provider value={activityChoices}>
      {visibleMessages.map((message, visibleIndex) => {
        const messageIndex = shouldCollapse ? visibleIndex + collapsedCount : visibleIndex;
        const messageKey = messageKeys[messageIndex];
        const rowRequests = requests.get(messageKey);
        const fallback = rowRequests?.get(FALLBACK_SLOT);
        if (message.type === 'user') turnAnchor = messageKey;
        const layout = timeline.layouts.get(messageIndex);
        let cachedSignature = toolSignatureCache.get(message);
        if (!cachedSignature || cachedSignature.messageIndex !== messageIndex) {
          cachedSignature = {
            messageIndex,
            signature: getMessageToolResultSignature(layout?.visible ?? getContentBlocks(message), messageIndex, findToolResult),
          };
          toolSignatureCache.set(message, cachedSignature);
        }
        const toolResultSignature = cachedSignature.signature;

        return (
          <Fragment key={messageKey}>
          <MessageItem
            layout={layout}
            activityScope={JSON.stringify([sessionIdentity, turnAnchor])}
            followActivity={messageIndex === timeline.latest}
            liveActivity={streamingActive && timeline.live !== undefined && messageIndex >= timeline.live}
            message={message}
            messageIndex={messageIndex}
            messageKey={messageKey}
            requests={rowRequests}
            isLast={messageIndex === messages.length - 1}
            streamingActive={streamingActive}
            isThinking={isThinking}
            t={t}
            getMessageText={getMessageText}
            getContentBlocks={getContentBlocks}
            findToolResult={findToolResult}
            extractMarkdownContent={extractMarkdownContent}
            onNodeRef={onMessageNodeRef}
            onNavigateToProviderSettings={onNavigateToProviderSettings}
            onNavigateToDependencySettings={onNavigateToDependencySettings}
            toolResultSignature={toolResultSignature}
            currentProvider={currentProvider}
            detailedOutputEnabled={detailedOutputEnabled}
          />
          {fallback && <RequestRecords {...fallback} />}
          </Fragment>
        );
      })}

      </ActivityChoices.Provider>

      {/* Loading indicator */}
      {loading && <WaitingIndicator startTime={loadingStartTime ?? undefined} label={waitingLabel} />}
      <div ref={messagesEndRef} />
    </div>
  );
}));
