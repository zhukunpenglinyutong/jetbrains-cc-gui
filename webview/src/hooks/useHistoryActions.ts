import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { HistoryData } from '../types';
import { sendBridgeEvent } from '../utils/bridge';
import type { UseSessionManagementOptions } from './sessionManagementTypes';

// Backend title regeneration times out after 90s; this fallback clears the
// spinner state a bit later so the UI never gets stuck without a result.
const TITLE_REGENERATION_TIMEOUT_MS = 100000;

function withoutTitleRequest(previous: Set<string>, sessionId: string) {
  if (!previous.has(sessionId)) return previous;
  const next = new Set(previous);
  next.delete(sessionId);
  return next;
}

type TitleOptions = Pick<UseSessionManagementOptions, 'setRegeneratingTitleSessionIds' | 'addToast' | 't'>;

function useTitleRegeneration({ setRegeneratingTitleSessionIds, addToast, t }: TitleOptions) {
  // Request AI regeneration of a session title from its conversation content.
  // The backend relays the outcome via window.onTitleRegenerated (registered
  // once in sessionCallbacks), which applies the new title, clears the shared
  // spinner state, and shows the result toast.
  // Safety net: if the backend never answers (daemon lost, callback dropped),
  // the fallback timer removes the spinner so it cannot spin forever. The
  // backend timeout (90s) plus relay margin fits comfortably below it.
  const titleRegenerationTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  useEffect(() => {
    const timers = titleRegenerationTimeoutsRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  // Clears the in-flight bookkeeping (timeout map + spinner set) when the
  // result callback arrives. The fallback timer calls the same cleanup, so
  // both completion paths keep the map and set in agreement.
  const settleTitleRegeneration = useCallback((sessionId: string) => {
    const timer = titleRegenerationTimeoutsRef.current.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      titleRegenerationTimeoutsRef.current.delete(sessionId);
    }
    setRegeneratingTitleSessionIds(prev => withoutTitleRequest(prev, sessionId));
  }, [setRegeneratingTitleSessionIds]);

  const regenerateHistoryTitle = useCallback((sessionId: string) => {
    // The timeout map is the source of truth for in-flight regenerations: an
    // entry exists until the result callback (or the fallback timer) removes
    // it, so a second trigger while one is running is a no-op.
    if (titleRegenerationTimeoutsRef.current.has(sessionId)) return;

    setRegeneratingTitleSessionIds(prev => new Set(prev).add(sessionId));
    const timer = setTimeout(() => {
      titleRegenerationTimeoutsRef.current.delete(sessionId);
      setRegeneratingTitleSessionIds(prev => withoutTitleRequest(prev, sessionId));
      addToast(t('history.titleRegenerateFailed.generic'), 'error');
    }, TITLE_REGENERATION_TIMEOUT_MS);
    titleRegenerationTimeoutsRef.current.set(sessionId, timer);

    sendBridgeEvent('regenerate_session_title', JSON.stringify({ sessionId }));
  }, [setRegeneratingTitleSessionIds, addToast, t]);

  return { regenerateHistoryTitle, settleTitleRegeneration };
}

type HistoryOptions = TitleOptions & Pick<UseSessionManagementOptions,
  'historyData' | 'currentSessionId' | 'currentProvider' | 'setHistoryData' | 'setCustomSessionTitle'
>;

function useHistoryTitles(options: HistoryOptions) {
  const { historyData, currentSessionId, setHistoryData, setCustomSessionTitle, addToast, t } = options;
  const { regenerateHistoryTitle, settleTitleRegeneration } = useTitleRegeneration(options);

  // Update session title
  const updateHistoryTitle = useCallback((sessionId: string, newTitle: string) => {
    // Send update title request to backend
    const updateData = JSON.stringify({ sessionId, customTitle: newTitle });
    sendBridgeEvent('update_title', updateData);

    // The chat header derives its title from customSessionTitle, which only the
    // header editor used to update. Retitle the session on screen when the edit
    // comes from the history list.
    if (sessionId === currentSessionId) {
      setCustomSessionTitle(newTitle);
    }

    // Immediately update frontend state. Marking hasCustomTitle here hides the
    // refresh-title buttons right away (a manual title now wins over any AI
    // title), matching what HistoryLoadService reports after the next reload.
    if (historyData && historyData.sessions) {
      setHistoryData(previous => previous?.sessions ? {
        ...previous,
        sessions: previous.sessions.map(session => session.sessionId === sessionId
          ? { ...session, title: newTitle, hasCustomTitle: true }
          : session),
      } : previous);

      // Show success toast
      addToast(t('history.titleUpdated'), 'success');
    }
  }, [historyData, setHistoryData, addToast, t, currentSessionId, setCustomSessionTitle]);

  // AI-generated titles are already persisted by saveAiTitle to the JSONL
  // session file. This skips the round-trip through the customTitle endpoint,
  // which would otherwise reject titles over its length limit.
  const applyHistoryTitleLocal = useCallback((sessionId: string, newTitle: string) => {
    setHistoryData(previous => previous?.sessions ? {
      ...previous,
      sessions: previous.sessions.map(session => session.sessionId === sessionId ? { ...session, title: newTitle } : session),
    } : previous);
  }, [setHistoryData]);

  return { updateHistoryTitle, applyHistoryTitleLocal, regenerateHistoryTitle, settleTitleRegeneration };
}

export function useHistoryActions(options: HistoryOptions, historyDataRef: RefObject<HistoryData | null>) {
  const { historyData, currentProvider, setHistoryData, addToast, t } = options;
  const titles = useHistoryTitles(options);

  // Export history session
  const exportHistorySession = useCallback((sessionId: string, title: string) => {
    const session = historyDataRef.current?.sessions?.find(s => s.sessionId === sessionId);
    const exportData = JSON.stringify({
      sessionId,
      title,
      provider: session?.provider || currentProvider || 'claude',
    });
    sendBridgeEvent('export_session', exportData);
  }, [currentProvider, historyDataRef]);

  // Toggle favorite status
  const toggleFavoriteSession = useCallback((sessionId: string) => {
    // Send favorite toggle request to backend
    sendBridgeEvent('toggle_favorite', sessionId);

    // Immediately update frontend state
    if (historyData && historyData.sessions) {
      // Counts may arrive before React commits another render, so edit the latest rows.
      setHistoryData(previous => {
        if (!previous?.sessions) return previous;
        const sessions = previous.sessions.map(session => {
          if (session.sessionId !== sessionId) return session;
          const isFavorited = !session.isFavorited;
          return { ...session, isFavorited, favoritedAt: isFavorited ? Date.now() : undefined };
        });
        return { ...previous, sessions };
      });

      // Show toast
      const session = historyData.sessions.find(s => s.sessionId === sessionId);
      if (session?.isFavorited) {
        addToast(t('history.unfavorited'), 'success');
      } else {
        addToast(t('history.favorited'), 'success');
      }
    }
  }, [historyData, setHistoryData, addToast, t]);

  // Convert SDK-created session to CLI-recognizable session.
  // The backend sends an onConversionResult callback with success/failure;
  // the registered handler in sessionCallbacks shows the appropriate toast
  // and triggers a deep-search reload on failure to restore the correct state.
  // We optimistically change the entrypoint from 'sdk-cli' to 'cli' so the badge disappears
  // immediately.  Functional update avoids depending on historyData directly,
  // keeping the callback reference stable across renders.
  const convertToCliSession = useCallback((sessionId: string) => {
    sendBridgeEvent('convert_to_cli_session', sessionId);

    // Optimistically change entrypoint while the backend works.
    setHistoryData(prev => {
      if (!prev?.sessions) return prev;
      return {
        ...prev,
        sessions: prev.sessions.map(s =>
          s.sessionId === sessionId ? { ...s, entrypoint: 'cli' } : s
        ),
      };
    });
  }, [setHistoryData]);

  return {
    exportHistorySession,
    toggleFavoriteSession,
    ...titles,
    convertToCliSession,
  };
}
