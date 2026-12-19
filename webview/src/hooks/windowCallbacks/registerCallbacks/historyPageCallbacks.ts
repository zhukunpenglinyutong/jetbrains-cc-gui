import i18next from 'i18next';
import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage, CodexHistoryPageInfo } from '../../../types';
import { mergeCodexHistory } from '../../codexHistoryMerge';
import {
  deferSessionHistoryTitle, isCurrentSessionTransitionCallback, isSessionTransitionPreparing,
} from '../../../utils/sessionTransitionState';
import { appendOptimisticMessageIfMissing } from '../messageSync';

const transferError = (key: string, fallback: string) =>
  i18next.t('codexHistoryTransfer.' + key, { defaultValue: fallback }) || fallback;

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
    indexed: Map<number, string>;
    chunkInfo: Map<string, { batch: string; count: number; received: number }>;
    numbered?: boolean;
    serializedChars?: number;
    receivedChars: number;
    completed: Map<string, { batch: string; offsets: number[] }>;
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
        serializedChars?: number;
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
      if (info.serializedChars !== undefined && (!Number.isSafeInteger(info.serializedChars) || info.serializedChars < 0)) {
        failCodexHistoryPage(info.pageId, 'Invalid Codex history page metadata');
        return;
      }
      pendingCodexHistoryPages.set(info.pageId, {
        serializedChars: info.serializedChars,
        completed: new Map(),
        sessionId: info.sessionId,
        mode: info.mode,
        transitionToken: info.transitionToken,
        turnAtStart: turnIdCounterRef.current,
        sequenceAtStart: window.__minAcceptedUpdateSequence ?? 0,
        batches: [],
        indexed: new Map(),
        chunkInfo: new Map(),
        receivedChars: 0,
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

  window.appendCodexHistoryPageBatch = (pageId, json, batchIndex) => {
    const pending = pendingCodexHistoryPages.get(pageId);
    if (!pending) return;
    const numbered = batchIndex !== undefined;
    if (pending.numbered !== undefined && pending.numbered !== numbered) {
      failCodexHistoryPage(pageId, transferError('mixed', 'Mixed Codex history fragment formats'));
      return;
    }
    pending.numbered = numbered;
    const index = batchIndex === undefined ? pending.batches.length : Number(batchIndex);
    if (!Number.isSafeInteger(index) || index < 0 || index >= 100000) {
      failCodexHistoryPage(pageId, transferError('invalidIndex', 'Invalid Codex history batch index'));
      return;
    }
    const previous = pending.indexed.get(index);
    if (previous !== undefined) {
      if (previous !== json) failCodexHistoryPage(pageId, transferError('conflict', 'Conflicting Codex history batch'));
      return;
    }
    pending.receivedChars += json.length;
    if (pending.receivedChars > (pending.serializedChars ?? 64 * 1024 * 1024)) {
      failCodexHistoryPage(pageId, transferError('tooLarge', 'Codex history page too large'));
      return;
    }
    try {
      const batch = JSON.parse(json) as ClaudeMessage[];
      if (!Array.isArray(batch)) throw new Error('Invalid batch');
      pending.batches[index] = batch;
      pending.indexed.set(index, json);
    } catch {
      failCodexHistoryPage(pageId, transferError('parse', 'Failed to parse the Codex history page'));
    }
  };

  window.appendCodexHistoryPageChunk = (pageId, chunk, transferId, isFinal, batchIndex, chunkIndex, chunkCount) => {
    const pending = pendingCodexHistoryPages.get(pageId);
    if (!pending || !transferId) return;
    const numbered = batchIndex !== undefined;
    if ((pending.numbered !== undefined && pending.numbered !== numbered)
      || numbered !== (chunkIndex !== undefined) || numbered !== (chunkCount !== undefined)) {
      failCodexHistoryPage(pageId, transferError('mixed', 'Mixed Codex history fragment formats'));
      return;
    }
    pending.numbered = numbered;
    const chunks = pending.chunks.get(transferId) ?? [];
    const index = chunkIndex === undefined ? chunks.length : Number(chunkIndex);
    const count = Number(chunkCount);
    let info = pending.chunkInfo.get(transferId);
    if (batchIndex !== undefined) {
      if (!Number.isSafeInteger(count) || count <= 0 || count > 100000 || !Number.isSafeInteger(index)
        || index < 0 || index >= count || (isFinal === true || isFinal === 'true') !== (index === count - 1)
        || (info && (info.batch !== batchIndex || info.count !== count))) {
        failCodexHistoryPage(pageId, transferError('invalidFragment', 'Invalid Codex history fragment'));
        return;
      }
      // Keep only offsets into the canonical batch after assembly. A replay must not
      // consume the page budget again, or create another unfinished transfer.
      const completed = pending.completed.get(transferId);
      if (completed) {
        const json = pending.indexed.get(Number(completed.batch));
        if (completed.batch !== batchIndex || completed.offsets.length !== count + 1
          || json?.slice(completed.offsets[index], completed.offsets[index + 1]) !== chunk) {
          failCodexHistoryPage(pageId, transferError('fragmentConflict', 'Conflicting Codex history fragment'));
        }
        return;
      }
      info ??= { batch: batchIndex, count, received: 0 };
      pending.chunkInfo.set(transferId, info);
    } else if (info) {
      failCodexHistoryPage(pageId, transferError('mixed', 'Mixed Codex history fragment formats'));
      return;
    }
    if (chunks[index] !== undefined) {
      if (chunks[index] !== chunk) failCodexHistoryPage(pageId, transferError('fragmentConflict', 'Conflicting Codex history fragment'));
      return;
    }
    pending.receivedChars += chunk.length;
    if (pending.receivedChars > (pending.serializedChars ?? 64 * 1024 * 1024)) {
      failCodexHistoryPage(pageId, transferError('tooLarge', 'Codex history page too large'));
      return;
    }
    chunks[index] = chunk;
    pending.chunks.set(transferId, chunks);
    if (info) info.received++;
    if (info ? info.received !== count : !(isFinal === true || isFinal === 'true')) return;
    if (info) {
      const offsets = [0];
      for (const part of chunks) offsets.push(offsets[offsets.length - 1] + part.length);
      pending.completed.set(transferId, { batch: info.batch, offsets });
    }
    const json = chunks.join('');
    pending.receivedChars -= json.length;
    pending.chunks.delete(transferId);
    pending.chunkInfo.delete(transferId);
    window.appendCodexHistoryPageBatch?.(pageId, json, batchIndex);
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

      const { batchCount } = info;
      if ((pending.numbered && batchCount === undefined)
        || (pending.serializedChars !== undefined && pending.receivedChars !== pending.serializedChars)
        || (batchCount !== undefined && (batchCount !== pending.indexed.size || batchCount !== pending.batches.length))) {
        failCodexHistoryPage(info.pageId, transferError('missing', 'Incomplete Codex history page. Please retry.'));
        return;
      }
      const pageMessages = pending.batches.flat();
      if (pending.chunks.size > 0 || (info.loadedMessageCount != null && pageMessages.length !== info.loadedMessageCount)) {
        failCodexHistoryPage(info.pageId, transferError('missing', 'Incomplete Codex history page. Please retry.'));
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
      const { sessionId, sessionTitle } = info;
      if (!sessionId) return;
      const restoreTitle = typeof sessionTitle === 'string' && sessionTitle.trim()
        ? () => setRestoredSessionTitle(prev => (
          prev && prev.sessionId === sessionId && prev.title === sessionTitle
            ? prev
            : { sessionId, title: sessionTitle }
        ))
        : undefined;
      if (isSessionTransitionPreparing()) {
        if (restoreTitle) deferSessionHistoryTitle(sessionId, restoreTitle);
        return;
      }
      // Auto-restore can deliver the title before setSessionId. Once bound,
      // a late page must not evict the current title from the shared slot.
      if (currentSessionIdRef.current && currentSessionIdRef.current !== info.sessionId) return;
      restoreTitle?.();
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
