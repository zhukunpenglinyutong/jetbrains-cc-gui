import type { QueueBackup } from './queueRecoveryBridge';

// The IDE cache can become read-only after a successful save. Keep an independent,
// revocable record of pending IDs only. Missing browser storage requires review.
const prefix = 'ccgui.queue.pending.';
const maxAge = 7 * 24 * 60 * 60 * 1000;

export function setQueuePending(id: string, pending: boolean) {
  try {
    if (pending) localStorage.setItem(prefix + id, String(Date.now()));
    else localStorage.removeItem(prefix + id);
  } catch {
    // The IDE dispatch marker remains authoritative when browser storage is disabled.
  }
}

export function pruneQueuePending() {
  try {
    const cutoff = Date.now() - maxAge;
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const key = localStorage.key(index);
      if (key?.startsWith(prefix) && Number(localStorage.getItem(key)) < cutoff) localStorage.removeItem(key);
    }
  } catch {
    // Cleanup can wait until the next page opens.
  }
}

function stillPending(id: string) {
  try {
    return localStorage.getItem(prefix + id) !== null;
  } catch {
    return false;
  }
}

export function checkPendingRows(candidates: QueueBackup[]): QueueBackup[] {
  return candidates.map(candidate => ({
    ...candidate,
    // A row that already carries a delivery status (steering, steered,
    // steered-unconfirmed, steered-failed) states its own outcome: it is never
    // handed to the idle dispatcher, so the pending marker must not re-mark it
    // as possibly sent.
    items: candidate.items.map(item => item.verifyPending && !item.dispatching && !stillPending(item.id)
      && (item.status === undefined || item.status === 'queued')
      ? { ...item, dispatching: true }
      : item),
  }));
}
