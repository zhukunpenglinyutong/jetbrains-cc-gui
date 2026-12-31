import { useCallback, useRef, useState } from 'react';
import type { GetToolResultRawFn } from '../../contexts/SubagentContext';
import type { ClaudeMessage } from '../../types';
import { getTranscriptIdentity, getTranscriptSnapshot } from '../../utils/sessionTransitionState';
import { isPendingStreamStartActive } from '../../utils/streamLifecycle';
import type { UseWindowCallbacksOptions } from '../useWindowCallbacks';
import { findUnresolvedToolUseIds } from './unresolvedToolUses';

type HistoryOptions = Pick<UseWindowCallbacksOptions, 'setMessages' | 'isStreamingRef' | 'currentSessionIdRef'>;

interface HistoryReview {
  owner: string;
  session: string | null;
}

interface InferredDenials extends HistoryReview {
  denied: Set<string>;
  ids: Set<string>;
}

function ownsTranscript(review: HistoryReview, session: string | null) {
  const firstBinding = review.session ?? getTranscriptSnapshot().firstSessionId;
  return review.owner === getTranscriptIdentity() && (!firstBinding || firstBinding === session);
}

function refreshRows(rows: ClaudeMessage[]) {
  return rows.length ? rows.map(row => ({ ...row })) : rows;
}

/**
 * A history page and its completion can arrive in one bridge batch. Only
 * settle interrupted calls against committed rows. Refresh memoized Markdown
 * and tool cards before acknowledging the native paint request.
 */
export function useHistoryToolCompletion(
  messages: ClaudeMessage[],
  { setMessages, isStreamingRef, currentSessionIdRef }: HistoryOptions,
  codexTurnActive: boolean,
) {
  const [request, setRequest] = useState<HistoryReview>();
  const inferred = useRef<InferredDenials | null>(null);

  const schedule = useCallback(() => {
    setRequest({ owner: getTranscriptIdentity(), session: currentSessionIdRef.current });
    setMessages(refreshRows);
  }, [currentSessionIdRef, setMessages]);

  const active = () => isStreamingRef.current || codexTurnActive || isPendingStreamStartActive();

  // A clear can reuse the Set itself. Never touch flags inserted by the new
  // transcript, or explicit denials that were already present during replay.
  function retract(matches: (id: string) => boolean) {
    const previous = inferred.current;
    if (!previous) return false;
    if (previous.owner !== getTranscriptIdentity() || previous.denied !== window.__deniedToolIds) {
      inferred.current = null;
      return false;
    }
    const changedSession = !ownsTranscript(previous, currentSessionIdRef.current);
    let changed = false;
    for (const id of previous.ids) {
      if (!changedSession && !matches(id)) continue;
      previous.ids.delete(id);
      if (previous.denied.delete(id)) changed = true;
    }
    if (!previous.ids.size) inferred.current = null;
    return changed;
  }

  // The layout effect runs only for a new request or a matching native epoch.
  function afterCommit(): 'ready' | 'pending' | 'stale' {
    if (!request) return 'ready';
    if (!ownsTranscript(request, currentSessionIdRef.current)) return 'stale';
    if (window.__pendingHistoryRefreshMessageCount != null) return 'pending';

    const denied = window.__deniedToolIds ??= new Set<string>();
    const missing = new Set(findUnresolvedToolUseIds(messages, active() ? 'previousTurns' : 'all', undefined));
    let changed = retract(id => !missing.has(id));
    for (const id of missing) {
      if (denied.has(id)) continue;
      denied.add(id);
      inferred.current ??= { ...request, denied, ids: new Set() };
      inferred.current.ids.add(id);
      changed = true;
    }
    if (!changed) return 'ready';
    setRequest(undefined);
    setMessages(refreshRows);
    return 'pending';
  }

  // Late receipts reuse the result index. Only an ID collision with an
  // inferred flag warrants inspecting the current live prompt.
  function resolve(lookup: GetToolResultRawFn, repeated?: ReadonlySet<string>) {
    if (!inferred.current) return;
    let live: Set<string> | undefined;
    const changed = retract(id => {
      if (lookup(id)) return true;
      if (!repeated?.has(id) || !active()) return false;
      live ??= new Set(findUnresolvedToolUseIds(messages, 'lastTurn', undefined));
      return live.has(id);
    });
    if (changed) setMessages(refreshRows);
  }

  return { schedule, request, afterCommit, resolve };
}
