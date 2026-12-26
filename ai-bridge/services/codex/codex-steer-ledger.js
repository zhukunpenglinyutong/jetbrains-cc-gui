/**
 * Ledger of the steer attempts injected into native Codex turns.
 *
 * A Codex steer is injected into a turn that is already running. Codex
 * persists the injected text as a user row and carries the attempt id the
 * plugin sent as `clientUserMessageId` back in that row's `clientId`, so a
 * later history replay can recognise the row by the id and badge it as a
 * steer instead of rendering it next to the optimistic bubble it duplicates.
 *
 * The ids live in the shared, provider-agnostic steer ledger
 * (~/.codemoss/steer-ledger/<key>.jsonl). The key is prefixed with `codex-`
 * so a Codex thread ledger can never be read as a Claude session ledger. Only
 * ids are stored — never the prompt text.
 */

import { appendSteer, listSteerUuids, __testing as ledgerTesting } from '../claude/steer-ledger.js';

const LEDGER_KEY_PREFIX = 'codex-';

/** Ledger key of one Codex thread; null when the thread id is unusable. */
function ledgerKey(threadId) {
  if (typeof threadId !== 'string') return null;
  const trimmed = threadId.trim();
  return trimmed ? `${LEDGER_KEY_PREFIX}${trimmed}` : null;
}

/**
 * Record a steer attempt so the persisted row can be recognised later.
 *
 * Best effort by design: the ledger is a badge cache, not the steer receipt,
 * so a missing or unwritable ledger must never fail the steer itself.
 *
 * @param {{threadId: string, steerUuid: string, steerId?: string, timestamp?: number}} steer
 * @returns {Promise<boolean>} whether the record was written.
 */
export async function recordCodexSteer({ threadId, steerUuid, steerId, timestamp } = {}) {
  const key = ledgerKey(threadId);
  if (!key || typeof steerUuid !== 'string' || !steerUuid) return false;
  try {
    await appendSteer(key, {
      steerUuid,
      steerId: typeof steerId === 'string' && steerId ? steerId : steerUuid,
      timestamp: typeof timestamp === 'number' ? timestamp : Date.now(),
      sessionId: key,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Every steer attempt id recorded for a thread.
 *
 * @param {string} threadId - The Codex thread the steered rows live in.
 * @returns {Promise<Set<string>>} the recorded attempt ids.
 */
export async function readCodexSteerIds(threadId) {
  const key = ledgerKey(threadId);
  if (!key) return new Set();
  try {
    return new Set(await listSteerUuids(key));
  } catch {
    return new Set();
  }
}

export const __testing = {
  /** Override the ledger root; pass null to restore the real path. */
  setBaseDir(baseDir) {
    ledgerTesting.setBaseDir(baseDir);
  },
  /** Resolve the file path a thread's ledger lives at. */
  ledgerPathFor(threadId) {
    const key = ledgerKey(threadId);
    return key ? ledgerTesting.ledgerPathFor(key) : null;
  },
};
