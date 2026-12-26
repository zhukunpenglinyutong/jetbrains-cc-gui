/**
 * Per-session ledger of steers that have been injected into running turns.
 *
 * The Java host rewrites CLI-persisted `queued_command` attachments into user
 * rows on history reload (review item R2-2). It needs to know which
 * `source_uuid` values belong to a steer rather than to a CLI-native prompt,
 * and that knowledge only exists in the daemon. This module persists it as a
 * capped JSONL file per session, under ~/.codemoss/steer-ledger/<session>.jsonl.
 *
 * Records are `{steerUuid, steerId, timestamp, sessionId}` — the full prompt
 * text is deliberately NOT stored (review item R4): the history reader needs
 * only the uuid to recognise an insertion, and a ledger file must not keep a
 * second copy of message text after the session is deleted. Records are kept
 * for as long as the chat history exists (the uuid is needed to badge any
 * insertion still present in history), so there is no eviction cap; each
 * record is a handful of bytes. Session deletion removes the whole file.
 */

import { mkdir, readFile, appendFile, rm } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { getCodemossDir } from '../../utils/path-utils.js';

// sessionId becomes a file name, so it must be a single safe path segment.
const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;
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
  // A fold may notify readers while its append is still queued.
  await appendChains.get(sessionId);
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
 * Append a steer record to a session's ledger.
 *
 * Appends ONE line (appendFile) instead of truncating and rewriting the whole
 * file: the history reader reads this file synchronously from another process,
 * and a reload landing inside a rewrite window would see an empty ledger and
 * drop every steered row from that reload (review round 2, item 9).
 *
 * @param {string} sessionId - Owning session (validated as a safe path segment).
 * @param {object} record - {steerUuid, steerId, timestamp, sessionId}. Any
 *   `text` field is ignored: the ledger stores ids only.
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
    const entry = {
      steerUuid: record.steerUuid,
      steerId: record.steerId,
      timestamp: record.timestamp,
      sessionId,
    };
    // No cap: history can hold far more than 500 insertions; evicting an id
    // makes an old steer row lose its badge on reload (review item R5).
    await mkdir(dirname(filePath), { recursive: true });
    await appendFile(filePath, JSON.stringify(entry) + '\n', 'utf8');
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

/**
 * Every recorded steer uuid of a session, oldest first.
 *
 * A reader that recognises several ids in one pass reads the ledger once
 * instead of calling `hasSteer` per candidate, which would re-read the file
 * for every row it checks.
 *
 * @param {string} sessionId - Owning session.
 * @returns {Promise<string[]>}
 */
export async function listSteerUuids(sessionId) {
  const records = await readRecords(sessionId);
  return records
    .map((record) => record.steerUuid)
    .filter((steerUuid) => typeof steerUuid === 'string' && steerUuid);
}

/** Remove a session's ledger file when the session history is deleted. */
export async function deleteSteerLedger(sessionId) {
  await withSessionLock(sessionId, () => rm(ledgerFilePath(sessionId), { force: true }));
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
