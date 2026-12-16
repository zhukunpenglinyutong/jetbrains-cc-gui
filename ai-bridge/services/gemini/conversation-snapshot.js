import fs from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

let sqliteResolved = false;
let cachedDatabaseSync = null;
let forceSqliteUnavailable = false;

/**
 * Resets the cached `node:sqlite` resolution state for testing.
 *
 * @param {{ unavailable?: boolean }} [options] Optional test override to simulate missing `node:sqlite`.
 */
export function _resetSqliteCache(options = {}) {
  sqliteResolved = false;
  cachedDatabaseSync = null;
  forceSqliteUnavailable = Boolean(options && options.unavailable);
}
export { _resetSqliteCache as resetSqliteCache };

function resolveDatabaseSync(convId) {
  if (sqliteResolved) {
    return cachedDatabaseSync;
  }
  sqliteResolved = true;
  try {
    if (forceSqliteUnavailable) {
      const err = new Error("Cannot find module 'node:sqlite'");
      err.code = 'ERR_MODULE_NOT_FOUND';
      throw err;
    }
    ({ DatabaseSync: cachedDatabaseSync } = require('node:sqlite'));
  } catch (err) {
    cachedDatabaseSync = null;
    console.error(
      `[gemini] failed to import node:sqlite (${err?.code || err?.name || 'Error'}): ${convId}`
    );
  }
  return cachedDatabaseSync;
}

export function withConversationSnapshot(convId, cliHome, purpose, read) {
  const DatabaseSync = resolveDatabaseSync(convId);
  if (!DatabaseSync) {
    return null;
  }

  const baseHome = cliHome || homedir();
  const dbPath = join(baseHome, '.gemini', 'antigravity-cli', 'conversations', `${convId}.db`);

  let tempDir = null;
  let db = null;
  try {
    // A read-only open of a live WAL database creates or rewrites -wal/-shm.
    // Copy the trio and open the copy so the conversation files stay untouched.
    const snapshot = copyConversationDbToTemp(dbPath);
    tempDir = snapshot.dir;
    db = new DatabaseSync(snapshot.dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 500;');
    return read(db);
  } catch (err) {
    console.error(
      `[gemini] ${purpose} (${err?.code || err?.name || 'Error'}): ${convId}`
    );
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}

// A checkpointed SQLite WAL is often larger than the reply we need, and a
// multi-hundred-megabyte synchronous copy would freeze the turn. Anything
// past this is skipped; the streamed text is already on screen.
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const SNAPSHOT_CHUNK_BYTES = 1024 * 1024;

/**
 * Copy src to dest, but stop when a read returns nothing.
 *
 * libuv's fs.copyFileSync (uv__fs_copyfile) records st_size once, then loops
 * on sendfile until that many bytes are copied. sendfile returns 0 once a
 * SQLite checkpoint truncates the WAL, bytes_to_send never reaches 0, and the
 * loop never ends. That call sits on the result path before STREAM_END, so
 * the chat keeps "generating" and the node process burns a core.
 * @param {string} src
 * @param {string} dest
 * @param {number} [maxBytes]
 */
export function copyBoundedFileSync(src, dest, maxBytes = MAX_SNAPSHOT_BYTES) {
  const srcFd = fs.openSync(src, 'r');
  try {
    const st = fs.fstatSync(srcFd);
    if (st.size > maxBytes) {
      const err = new Error('conversation snapshot is too large');
      err.code = 'EFBIG';
      throw err;
    }
    const destFd = fs.openSync(dest, 'w', st.mode);
    try {
      const buf = Buffer.allocUnsafe(SNAPSHOT_CHUNK_BYTES);
      let offset = 0;
      let remaining = st.size;
      while (remaining > 0) {
        const want = remaining < buf.length ? remaining : buf.length;
        const n = fs.readSync(srcFd, buf, 0, want, offset);
        if (n <= 0) break;
        fs.writeSync(destFd, buf, 0, n);
        offset += n;
        remaining -= n;
      }
    } finally {
      fs.closeSync(destFd);
    }
  } finally {
    fs.closeSync(srcFd);
  }
}

function copyConversationDbToTemp(dbPath) {
  if (!fs.existsSync(dbPath)) {
    const err = new Error('conversation database is missing');
    err.code = 'ENOENT';
    throw err;
  }
  const dir = fs.mkdtempSync(join(tmpdir(), 'gemini-reply-'));
  const dest = join(dir, 'conversation.db');
  try {
    copyBoundedFileSync(dbPath, dest);
    for (const suffix of ['-wal', '-shm']) {
      const side = dbPath + suffix;
      if (fs.existsSync(side)) {
        copyBoundedFileSync(side, dest + suffix);
      }
    }
    return { dir, dbPath: dest };
  } catch (err) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}
