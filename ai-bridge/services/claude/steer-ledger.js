/**
 * Per-session ledger of steers that have been injected into running turns.
 *
 * The Java host rewrites CLI-persisted `queued_command` attachments into user
 * rows on history reload (review item R2-2). It needs to know which
 * `source_uuid` values belong to a steer rather than to a CLI-native prompt,
 * and that knowledge only exists in the daemon. This module persists it as a
 * capped JSONL file per session, under ~/.codemoss/steer-ledger/<session>.jsonl.
 *
 * Records are `{steerUuid, steerId, text, timestamp, sessionId}`. Each session
 * keeps at most MAX_ENTRIES_PER_SESSION records; appending past the cap drops
 * the oldest records so the file cannot grow without bound.
 */

import { mkdir, readFile, writeFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { getCodemossDir } from '../../utils/path-utils.js';

// sessionId becomes a file name, so it must be a single safe path segment.
const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;
const MAX_ENTRIES_PER_SESSION = 500;

// Test seam: replaces the ~/.codemoss root. Null means use the real path.
let baseDirOverride = null;

// Serialize read-modify-write per session. claude.steer bypasses the command
// queue and is fire-and-forget, so two appends for the same session can run
// concurrently; without this the second read happens before the first write
// lands and overwrites it, dropping a record (R2-2 regression for that steer).
const appendChains = new Map();

function withSessionLock(sessionId, task) {
  const previous = appendChains.get(sessionId) || Promise.resolve();
  const next = previous.then(task, task);
  // Keep the chain alive but never reject it (a failure must not poison later
  // appends); callers still observe their own task's rejection.
  const tail = next.catch(() => undefined);
  appendChains.set(sessionId, tail);
  tail.finally(() => {
    if (appendChains.get(sessionId) === tail) appendChains.delete(sessionId);
  });
  return next;
}

function ledgerRoot() {
  return baseDirOverride ?? join(getCodemossDir(), 'steer-ledger');
}

function ledgerFilePath(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throw new Error(`[steer-ledger] invalid sessionId: ${String(sessionId)}`);
  }
  return join(ledgerRoot(), `${sessionId}.jsonl`);
}

async function readRecords(sessionId) {
  let text;
  try {
    text = await readFile(ledgerFilePath(sessionId), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const records = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      // Ignore a truncated/torn line; a partial write must not hide the rest.
    }
  }
  return records;
}

/**
 * Append a steer record to a session's ledger, evicting the oldest entries
 * when the per-session cap is exceeded.
 *
 * @param {string} sessionId - Owning session (validated as a safe path segment).
 * @param {object} record - {steerUuid, steerId, text, timestamp, sessionId}.
 */
export async function appendSteer(sessionId, record) {
  const filePath = ledgerFilePath(sessionId);
  if (!record || typeof record !== 'object') {
    throw new Error('[steer-ledger] record must be an object');
  }
  if (typeof record.steerUuid !== 'string' || !record.steerUuid) {
    throw new Error('[steer-ledger] record.steerUuid must be a non-empty string');
  }

  return withSessionLock(sessionId, async () => {
    const existing = await readRecords(sessionId);
    const entry = {
      steerUuid: record.steerUuid,
      steerId: record.steerId,
      text: record.text,
      timestamp: record.timestamp,
      sessionId,
    };
    const records = [...existing, entry].slice(-MAX_ENTRIES_PER_SESSION);

    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, records.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
  });
}

/**
 * Whether a source_uuid from a CLI attachment belongs to a recorded steer.
 *
 * @param {string} sessionId - Owning session.
 * @param {string} sourceUuid - The attachment's source_uuid (the steerUuid).
 * @returns {Promise<boolean>}
 */
export async function hasSteer(sessionId, sourceUuid) {
  if (typeof sourceUuid !== 'string' || !sourceUuid) return false;
  const records = await readRecords(sessionId);
  return records.some((item) => item.steerUuid === sourceUuid);
}

export const __testing = {
  /** Override the ~/.codemoss root; pass null to restore the real path. */
  setBaseDir(baseDir) {
    baseDirOverride = typeof baseDir === 'string' && baseDir ? resolve(baseDir) : null;
  },
  /** Resolve the file path a session's ledger lives at (validation included). */
  ledgerPathFor(sessionId) {
    return ledgerFilePath(sessionId);
  },
};
