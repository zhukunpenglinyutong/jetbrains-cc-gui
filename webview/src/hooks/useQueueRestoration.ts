import { useCallback, useEffect, useState } from 'react';
import { invalidateRecoveryDraft } from '../contexts/draftStorage';
import type { DispatchState, LiveQueue } from './queueDispatch';
import { checkPendingRows } from './queueRecoveryPending';
import type { QueueBackup } from './queueRecoveryBridge';
import { rekeyRestoredQuotes, requeuedCopy } from './queueRows';
import type { QueuedMessage, UseMessageQueueReturn } from './useMessageQueue';

interface RestoreRequest {
  owner: string;
  generation: number;
  requestedIds: Set<string>;
  retryId?: string;
}

export interface RestoreState {
  restoredIds: Set<string>;
  unresolvedRestore: RestoreRequest | null;
}

function selectRestoreIds(candidates: QueueBackup[], before: QueuedMessage[], itemId?: string) {
  // Another page may have revoked a pending ID since the candidates were displayed.
  const requestedIds = new Set(itemId ? [itemId] : checkPendingRows(candidates).flatMap(candidate =>
    candidate.items.filter(item => !item.dispatching && !item.error).map(item => item.id)));
  for (const item of before) requestedIds.delete(item.id);
  return requestedIds;
}

function restoreRows(state: RestoreState, queue: QueuedMessage[], items: QueuedMessage[]) {
  const requestedIds = state.unresolvedRestore?.requestedIds;
  const liveIds = new Set(queue.map(item => item.id));
  const restored = items.filter(item => requestedIds?.has(item.id) && !liveIds.has(item.id));
  for (const item of restored) {
    state.restoredIds.add(item.id);
    rekeyRestoredQuotes(item);
    // An explicit single-row retry is already confirmed. Remove the saved
    // steer outcome and review marker so a second click is not needed.
    // Bulk restore preserves review state and the host's append order.
    if (item.id === state.unresolvedRestore?.retryId || (item.status === 'steering' && !item.dispatching)) {
      delete item.steerAttemptId;
      delete item.status;
      delete item.steerReason;
      delete item.dispatching;
    }
  }
  return restored;
}

/** Reconcile host acknowledgements with the live queue. Transport stays in useQueueRecovery. */
export function useQueueRestoration(
  { queueRef, latest, commitQueue, save, setQueue }: LiveQueue,
  state: RestoreState & DispatchState,
  sessionId?: string | null,
): UseMessageQueueReturn['recovery'] {
  const [busy, setBusy] = useState(false);
  const { backend, paused } = latest.current;
  useEffect(() => {
    // A rejected switch can return to an owner whose restore committed without a reply.
    state.restoring = state.unresolvedRestore !== null;
    state.dispatching = false;
    state.dispatchedAt = null;
    setBusy(false);
  }, [backend.token, state]);

  const recover = useCallback(async (action: 'restore' | 'retryItem' | 'discard' | 'list', owner?: string, itemId?: string) => {
    if (owner === '' && itemId) {
      if (action === 'retryItem') state.restoredIds.add(itemId);
      commitQueue(action === 'discard' ? queueRef.current.filter(item => item.id !== itemId)
        // A live row put back through the recovery surface is an explicit retry
        // behind its confirm dialog: clear the steer outcome AND the recovery
        // marker in one step so it becomes a plain queued row immediately
        // (one Requeue, not two), keeping id / attachments / quotes / position.
        : queueRef.current.map(item => item.id === itemId ? requeuedCopy(item) : item));
      return;
    }
    if ((state.restoring && action !== 'list') || state.dispatching) return;
    const current = latest.current.backend;
    if (!current.ready || !current.owner) return;
    const owners = owner ? [owner] : current.candidates.map(candidate => candidate.owner);
    const before = queueRef.current;
    let selection: string[] | undefined;
    if (action === 'restore' || action === 'retryItem') {
      const requestedIds = selectRestoreIds(current.candidates, before, itemId);
      if (action === 'restore') {
        if (!requestedIds.size) return;
        selection = [...requestedIds];
      }
      state.unresolvedRestore = {
        owner: current.owner, generation: current.generation, requestedIds, retryId: itemId,
      };
    }
    state.restoring = true;
    invalidateRecoveryDraft();
    setBusy(true);
    try {
      const reply = await current.request(action, before, owners, itemId, selection);
      if (latest.current.backend.token !== current.token) return;
      if (action !== 'discard') {
        const restored = restoreRows(state, queueRef.current, reply.items ?? []);
        commitQueue([...queueRef.current, ...restored], false);
      }
      state.unresolvedRestore = null;
      state.restoring = false;
      save(queueRef.current);
    } catch (error) {
      if (latest.current.backend.token !== current.token) return;
      // Only a lost merge acknowledgement needs reconciliation. A rejected
      // upload or discard never transferred ownership of any rows.
      if (action === 'list' || (error instanceof Error && error.message === 'QUEUE_RESTORE_UNCONFIRMED')) return;
      state.unresolvedRestore = null;
      state.restoring = false;
      if (before !== queueRef.current) save(queueRef.current);
    } finally {
      if (latest.current.backend.token === current.token) setBusy(false);
    }
  }, [commitQueue, save, state, latest, queueRef]);

  useEffect(() => {
    if (!backend.generation || !backend.ready) return;
    if (state.unresolvedRestore && state.unresolvedRestore.owner === backend.owner) {
      // The user can start a restore before this effect runs. Only reconcile
      // an earlier binding; a lost reply on this binding waits for Retry.
      if (state.unresolvedRestore.generation !== backend.generation) void recover('list');
      return;
    }
    state.unresolvedRestore = null;
    state.restoring = false;
    if (queueRef.current.length) save(queueRef.current);
  }, [backend.generation, backend.ready, backend.owner, recover, save, queueRef, state]);

  return {
    status: sessionId || backend.status === 'error' ? backend.status : 'unbound',
    candidates: backend.candidates,
    paused,
    busy,
    writeFailed: backend.writeFailed,
    unconfirmed: state.unresolvedRestore !== null,
    restore: (owner, itemId) => { void recover(itemId ? 'retryItem' : 'restore', owner, itemId); },
    discard: (owner, itemId) => { void recover('discard', owner, itemId); },
    resume: () => {
      state.restoredIds.clear();
      setQueue([...queueRef.current]);
    },
    retry: () => {
      if (!backend.ready) backend.retry();
      else if (state.unresolvedRestore) void recover('list');
      else save(queueRef.current);
    },
  };
}
