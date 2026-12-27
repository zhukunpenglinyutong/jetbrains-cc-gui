import type { RefObject } from 'react';
import { restoreQuotes } from '../components/ChatInputBox/utils/quoteRegistry';
import { invalidateRecoveryDraft } from '../contexts/draftStorage';
import { setQueuePending } from './queueRecoveryPending';
import type { QueuedMessage, UseMessageQueueOptions } from './useMessageQueue';
import type { useQueueRecovery } from './useQueueRecovery';

export interface LiveQueue {
  queueRef: RefObject<QueuedMessage[]>;
  latest: RefObject<{
    backend: ReturnType<typeof useQueueRecovery>;
    isLoading: boolean;
    onExecute: UseMessageQueueOptions['onExecute'];
    paused: boolean;
    retryKey: unknown;
  }>;
  commitQueue: (items: QueuedMessage[], persist?: boolean) => void;
  save: (items: QueuedMessage[]) => void;
  setQueue: (items: QueuedMessage[]) => void;
  trackSubmission: (item: QueuedMessage) => void;
}

export interface DispatchState {
  dispatching: boolean;
  restoring: boolean;
  // Timestamp of the last dispatch. The drain effect re-runs synchronously after
  // its own dequeue (queue state change) while `isLoading` is still false — the
  // execute path flips it only in the next render. Without a gate the effect
  // drained the whole queue in one idle period, overlapping multiple sends on
  // the same Codex thread (writer-lock conflict).
  dispatchedAt: number | null;
  // A drag can expose several refused heads within one idle period. Each
  // must wait for a readiness change or a new turn before retrying.
  queuedRefusals: WeakMap<QueuedMessage, unknown>;
  // A catalog refresh may change even the selected model. No readiness
  // transition confirms delivery of a request the bridge already refused.
  bridgeRefusals: WeakSet<QueuedMessage>;
  // Several direct submissions can be refused before the queue drains.
  // Moving or removing one must not trigger another attempt for its neighbor.
  directRefusals: WeakMap<QueuedMessage, { retryKey: unknown; epoch: number }>;
  // Bumped by each accepted direct send. A refusal from an older epoch was overtaken
  // by newer input, so auto-sending it later would reorder or duplicate the user's turns.
  directSendEpoch: number;
}

// A refused direct submission can be bypassed. An ordinary held queue head
// must keep its place until the next eligibility change.
function selectNextMessage(pending: QueuedMessage[], state: DispatchState, retryKey: unknown) {
  const candidate = pending.find(item => {
    if (item.status && item.status !== 'queued') return false;
    const refusal = state.directRefusals.get(item);
    return !refusal || (!state.bridgeRefusals.has(item)
      && refusal.epoch === state.directSendEpoch && !Object.is(refusal.retryKey, retryKey));
  });
  if (!candidate || candidate.dispatching || state.bridgeRefusals.has(candidate)) return;
  if (state.queuedRefusals.has(candidate) && Object.is(state.queuedRefusals.get(candidate), retryKey)) return;
  return candidate;
}

// A dispatch without recovery stays synchronous. A durable dispatch must
// recheck both the binding and the exact queue after waiting for the host.
export function dispatchNextMessage(live: LiveQueue, state: DispatchState, retryKey: unknown, persist: boolean) {
  const { queueRef, latest, commitQueue, save, setQueue } = live;
  const pending = queueRef.current;
  const item = selectNextMessage(pending, state, retryKey);
  if (!item) return;

  // Ownership transfers only after synchronous acceptance. Refused items keep
  // their ID, attachments, quotes and position until a permitted retry.
  const execute = () => {
    restoreQuotes(item.quotes);
    if (persist) setQueuePending(item.id, false);
    const result = latest.current.onExecute(
      item.content, item.attachments, item.fileReferences ?? {},
      ...(item.skills || item.fileTags ? [item] : []),
    );
    if (result !== 'started' && result !== 'handled') {
      if (persist) setQueuePending(item.id, true);
      if (result === 'refused') state.bridgeRefusals.add(item);
      const refusal = state.directRefusals.get(item);
      if (refusal) {
        state.directRefusals.set(item, { retryKey, epoch: refusal.epoch });
        if (!persist && pending === queueRef.current) setQueue([...pending]);
      } else {
        state.queuedRefusals.set(item, retryKey);
      }
      return;
    }
    // Only a started turn needs a loading cycle to open the gate again.
    if (result === 'started') {
      state.dispatchedAt = Date.now();
      live.trackSubmission(item);
    }
    commitQueue(queueRef.current.filter(row => row !== item), !persist);
  };

  if (!persist) {
    execute();
    return;
  }
  const binding = latest.current.backend;
  state.dispatching = true;
  invalidateRecoveryDraft();
  void (async () => {
    if (binding.ready) await binding.request('markDispatch', undefined, undefined, item.id).catch(() => {});
    if (latest.current.backend.token !== binding.token) return;
    if (!latest.current.isLoading && !latest.current.paused && !state.restoring
        && pending === queueRef.current && Object.is(latest.current.retryKey, retryKey)) {
      try {
        execute();
      } catch {
        commitQueue(queueRef.current.map(row => row === item ? { ...row, dispatching: true } : row), false);
      }
    }
    if (latest.current.backend.token !== binding.token) return;
    state.dispatching = false;
    // Later edits enqueue their own ordered snapshots. Do not hold up the next turn for this acknowledgement.
    save(queueRef.current);
    setQueue([...queueRef.current]);
  })();
}
