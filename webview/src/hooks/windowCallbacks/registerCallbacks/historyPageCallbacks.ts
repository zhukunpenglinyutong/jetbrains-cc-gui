import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage, CodexHistoryPageInfo } from '../../../types';
import { mergeCodexHistory } from '../../codexHistoryMerge';
import { isCurrentSessionTransitionCallback, isSessionTransitionPreparing } from '../../../utils/sessionTransitionState';
import { appendOptimisticMessageIfMissing } from '../messageSync';

type PageOptions = Pick<UseWindowCallbacksOptions,
  'currentProviderRef' | 'currentSessionIdRef' | 'turnIdCounterRef' | 'isStreamingRef' | 'streamingMessageIndexRef'
  | 'messagesContainerRef' | 'setMessages' | 'setRestoredSessionTitle' | 'addToast'>;

/** Buffer each transfer until completion. Only an accepted clear retires all pending pages. */
export function registerHistoryPageCallbacks({
  currentProviderRef, currentSessionIdRef, turnIdCounterRef, isStreamingRef, streamingMessageIndexRef,
  messagesContainerRef, setMessages, setRestoredSessionTitle, addToast,
}: PageOptions): () => void {
  const pendingCodexHistoryPages = new Map<string, {
    sessionId: string;
    mode: 'replace' | 'prepend';
    transitionToken?: string;
    turnAtStart: number;
    sequenceAtStart: number;
    batches: ClaudeMessage[][];
    chunks: Map<string, string[]>;
    timeoutId: ReturnType<typeof setTimeout>;
  }>();
  // An accepted IDE restore can precede the provider update. Normal pages
  // and cursor resets have no transition token and belong to Codex only.
  const isCurrentCodexPage = (page: { mode?: string; transitionToken?: string }) =>
    isCurrentSessionTransitionCallback(page.transitionToken) && !isSessionTransitionPreparing()
    && (currentProviderRef.current === 'codex' || (page.mode === 'replace' && !!page.transitionToken));

  const failCodexHistoryPage = (pageId: string | undefined, message: string) => {
    const pending = pageId ? pendingCodexHistoryPages.get(pageId) : undefined;
    if (pending) clearTimeout(pending.timeoutId);
    if (pageId) pendingCodexHistoryPages.delete(pageId);
    if (pending ? !isCurrentCodexPage(pending) || pending.sessionId !== currentSessionIdRef.current
      : currentProviderRef.current !== 'codex') return;
    const detail = { sessionId: pending?.sessionId, message };
    window.dispatchEvent(new CustomEvent('codex-history-page-error', { detail }));
    addToast(message, 'error');
  };

  window.beginCodexHistoryPage = (json: string) => {
    try {
      const info = JSON.parse(json) as {
        pageId?: string;
        sessionId?: string;
        mode?: 'replace' | 'prepend';
        transitionToken?: string;
      };
      if (!isCurrentCodexPage(info)) return;
      if (!info.pageId || !info.sessionId || (info.mode !== 'replace' && info.mode !== 'prepend')) {
        failCodexHistoryPage(info.pageId, 'Invalid Codex history page metadata');
        return;
      }
      // A duplicate start must not discard received chunks or leave two timers.
      if (pendingCodexHistoryPages.has(info.pageId)) return;
      pendingCodexHistoryPages.set(info.pageId, {
        sessionId: info.sessionId,
        mode: info.mode,
        transitionToken: info.transitionToken,
        turnAtStart: turnIdCounterRef.current,
        sequenceAtStart: window.__minAcceptedUpdateSequence ?? 0,
        batches: [],
        chunks: new Map(),
        timeoutId: setTimeout(() => {
          failCodexHistoryPage(info.pageId, 'Timed out while loading the Codex history page');
        }, 30_000),
      });
    } catch (error) {
      console.error('[Frontend] Failed to begin Codex history page:', error);
      failCodexHistoryPage(undefined, 'Failed to initialize the Codex history page');
    }
  };

  window.appendCodexHistoryPageBatch = (pageId: string, json: string) => {
    const pending = pendingCodexHistoryPages.get(pageId);
    if (!pending) return;
    try {
      const batch = JSON.parse(json) as ClaudeMessage[];
      if (Array.isArray(batch) && batch.length > 0) {
        pending.batches.push(batch);
      }
    } catch (error) {
      console.error('[Frontend] Failed to parse Codex history page batch:', error);
      failCodexHistoryPage(pageId, 'Failed to parse the Codex history page');
    }
  };

  window.appendCodexHistoryPageChunk = (pageId, chunk, transferId, isFinal) => {
    const pending = pendingCodexHistoryPages.get(pageId);
    if (!pending || !transferId) return;
    const chunks = pending.chunks.get(transferId) ?? [];
    chunks.push(chunk);
    if (isFinal !== true && isFinal !== 'true') {
      pending.chunks.set(transferId, chunks);
      return;
    }
    pending.chunks.delete(transferId);
    window.appendCodexHistoryPageBatch?.(pageId, chunks.join(''));
  };

  window.completeCodexHistoryPage = (json: string) => {
    try {
      const info = JSON.parse(json) as CodexHistoryPageInfo;
      const pending = pendingCodexHistoryPages.get(info.pageId);
      if (!pending || pending.sessionId !== info.sessionId) return;
      if (!isCurrentCodexPage(pending) || pending.transitionToken !== info.transitionToken
        || currentSessionIdRef.current !== info.sessionId) {
        clearTimeout(pending.timeoutId);
        pendingCodexHistoryPages.delete(info.pageId);
        return;
      }
      const currentPageInfo = window.__codexHistoryPageInfo;
      // Prepends merge into the current transcript. A replacement would
      // discard a turn or live update received while this page was in flight.
      if (pending.mode === 'replace' && (turnIdCounterRef.current !== pending.turnAtStart
        || (window.__minAcceptedUpdateSequence ?? 0) > pending.sequenceAtStart
        || (info.cursorReset && (isStreamingRef.current || window.__pendingStreamClientMessageId)))) {
        failCodexHistoryPage(info.pageId, 'Codex history changed while loading; please retry');
        return;
      }
      if (pending.mode === 'prepend'
        && (!currentPageInfo
          || currentPageInfo.sessionId !== info.sessionId
          || (info.source === 'native'
            ? currentPageInfo.source !== 'native' || JSON.stringify(info.requestCursor) !== JSON.stringify(currentPageInfo.cursor)
            : info.toTurn !== currentPageInfo.fromTurn))) {
        failCodexHistoryPage(info.pageId, 'Codex history changed while loading; please retry');
        return;
      }

      const pageMessages = pending.batches.flat();
      if (pending.chunks.size > 0 || (info.loadedMessageCount != null && pageMessages.length !== info.loadedMessageCount)) {
        failCodexHistoryPage(info.pageId, 'Incomplete Codex history page. Please retry.');
        return;
      }
      clearTimeout(pending.timeoutId);
      pendingCodexHistoryPages.delete(info.pageId);
      const container = messagesContainerRef.current;
      const oldScrollHeight = container?.scrollHeight ?? 0;
      const oldScrollTop = container?.scrollTop ?? 0;
      const storedPrependedCount = window.__prependedHistoryMessageCount;
      const prependedCount = typeof storedPrependedCount === 'number'
        && Number.isSafeInteger(storedPrependedCount)
        && storedPrependedCount >= 0
        ? storedPrependedCount
        : 0;
      const streamingIndexBeforePage = streamingMessageIndexRef.current;
      if (pending.mode === 'replace') window.__messageBaseIndex = 0;
      setMessages((prev) => {
        const next = pending.mode === 'replace'
          ? appendOptimisticMessageIfMissing(prev, pageMessages)
          : mergeCodexHistory(pageMessages, prev);
        const added = pending.mode === 'prepend' ? next.length - prev.length : 0;
        window.__prependedHistoryMessageCount = pending.mode === 'replace' ? 0 : prependedCount + added;
        if (pending.mode === 'prepend' && isStreamingRef.current && streamingMessageIndexRef.current >= 0) {
          streamingMessageIndexRef.current = streamingIndexBeforePage + added;
        }
        return next;
      });

      window.__codexHistoryPageInfo = info;
      if (info.sessionTitle) setRestoredSessionTitle({ sessionId: info.sessionId, title: info.sessionTitle });
      window.dispatchEvent(new CustomEvent<CodexHistoryPageInfo>('codex-history-page-info', {
        detail: info,
      }));

      if (pending.mode === 'prepend' && container) {
        requestAnimationFrame(() => {
          if (messagesContainerRef.current !== container || currentSessionIdRef.current !== info.sessionId
            || currentProviderRef.current !== 'codex') return;
          container.scrollTop = oldScrollTop + container.scrollHeight - oldScrollHeight;
        });
      }
    } catch (error) {
      console.error('[Frontend] Failed to complete Codex history page:', error);
      failCodexHistoryPage(undefined, 'Failed to complete the Codex history page');
    }
  };

  const onHistoryPageError = (provider: 'codex' | 'claude') => (json: string) => {
    if (currentProviderRef.current !== provider) return;
    const name = provider === 'codex' ? 'Codex' : 'Claude';
    try {
      const error = JSON.parse(json) as { sessionId?: string; message?: string };
      if (error.sessionId && currentSessionIdRef.current !== error.sessionId) return;
      window.dispatchEvent(new CustomEvent(`${provider}-history-page-error`, { detail: error }));
      addToast(error.message || `Failed to load earlier ${name} history`, 'error');
    } catch (parseError) {
      console.error(`[Frontend] Failed to parse ${name} history page error:`, parseError);
    }
  };
  window.codexHistoryPageError = onHistoryPageError('codex');
  window.claudeHistoryPageError = onHistoryPageError('claude');

  window.codexHistoryFullyLoaded = (sessionId: string) => {
    const info = window.__codexHistoryPageInfo;
    if (!info || info.sessionId !== sessionId) return;
    const complete = { ...info, hasMore: false, cursor: null };
    window.__codexHistoryPageInfo = complete;
    window.dispatchEvent(new CustomEvent<CodexHistoryPageInfo>('codex-history-page-info', { detail: complete }));
  };

  // Claude history pagination callbacks
  window.claudeHistoryPageInfo = (json: string) => {
    try {
      const info = JSON.parse(json) as CodexHistoryPageInfo;
      // The page's CLI-derived title keeps the session header stable even when
      // the loaded span does not include the session's first prompt. It is
      // stored ahead of the session guard because the guard only protects the
      // on-screen pagination state: during a Java-driven auto-restore the page
      // info can beat the setSessionId that the ready replay pushes, and a
      // title dropped here would never be re-sent. The entry is keyed by
      // session and re-validated at read time, so storing it early is safe.
      // Same-content no-op keeps the context value stable across earlier-page
      // loads, sparing every SessionContext consumer a re-render.
      const { sessionId, sessionTitle } = info;
      if (sessionTitle) {
        setRestoredSessionTitle(prev => (
          prev && prev.sessionId === sessionId && prev.title === sessionTitle
            ? prev
            : { sessionId, title: sessionTitle }
        ));
      }
      if (currentSessionIdRef.current !== info.sessionId) return;
      // Cache so a MessageList that mounts after this callback (e.g. provider
      // switch remount) can still restore the pagination state.
      // The Java bridge sends a slimmer payload than the codex one; fill the
      // CodexHistoryPageInfo fields it lacks so both caches share one shape.
      window.__claudeHistoryPageInfo = {
        pageId: '',
        sessionId: info.sessionId,
        mode: info.cursorReset ? 'replace' : 'prepend',
        fromTurn: info.fromTurn,
        toTurn: info.fromTurn,
        totalTurns: info.totalTurns,
        hasMore: info.hasMore,
        loadedMessageCount: 0,
        cursorReset: info.cursorReset,
      };
      window.dispatchEvent(new CustomEvent<CodexHistoryPageInfo>('claude-history-page-info', {
        detail: info,
      }));
    } catch (error) {
      console.error('[Frontend] Failed to parse Claude history page info:', error);
    }
  };

  return () => {
    window.__codexHistoryPageInfo = undefined;
    window.__claudeHistoryPageInfo = undefined;
    window.dispatchEvent(new Event('history-pages-cleared'));
    for (const pending of pendingCodexHistoryPages.values()) {
      clearTimeout(pending.timeoutId);
    }
    pendingCodexHistoryPages.clear();
    window.__prependedHistoryMessageCount = 0;
  };
}
