import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readStoredThinkingSteps, resetSqliteCache } from './message-service.js';

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'gemini-snapshot-test-'));
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'e1180000-0000-4000-8000-000000000003';
  const path = join(dir, id + '.db');
  t.after(() => {
    resetSqliteCache();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const dirs = t.mock.method(fs, 'mkdtempSync');
  const closes = t.mock.method(DatabaseSync.prototype, 'close');
  return {
    path,
    read: () => readStoredThinkingSteps(id, home),
    verify(copies, connections) {
      const snapshots = dirs.mock.calls.filter(c => c.arguments[0].endsWith('gemini-reply-'));
      assert.equal(snapshots.length, copies);
      for (const call of snapshots) assert.equal(fs.existsSync(call.result), false);
      assert.equal(closes.mock.callCount(), connections);
    },
  };
}

for (const mode of ['DELETE', 'WAL']) {
  test('reads one temporary snapshot and preserves the live ' + mode + ' database', t => {
    const { path, read, verify } = fixture(t);
    const writer = new DatabaseSync(path);
    try {
      writer.exec('PRAGMA journal_mode=' + mode);
      writer.exec('CREATE TABLE steps(idx, step_type, step_payload); INSERT INTO steps VALUES (1, 14, NULL)');
      const paths = mode === 'WAL' ? [path, path + '-wal', path + '-shm'] : [path];
      const before = paths.map(file => fs.readFileSync(file));
      assert.deepEqual(read(), { steps: [], hasUserSteps: true });
      assert.deepEqual(paths.map(file => fs.readFileSync(file)), before);
      verify(1, 1);
    } finally {
      writer.close();
    }
  });
}

test('query failure closes the snapshot and removes its directory', t => {
  const { path, read, verify } = fixture(t);
  fs.writeFileSync(path, '');
  assert.equal(read(), null);
  verify(1, 1);
});

test('unavailable SQLite and disappeared databases create no snapshot', t => {
  const { path, read, verify } = fixture(t);
  fs.writeFileSync(path, '');
  resetSqliteCache({ unavailable: true });
  assert.equal(read(), null);
  resetSqliteCache();
  fs.unlinkSync(path);
  assert.equal(read(), null);
  verify(0, 0);
});

test('an oversized WAL removes the partial copy before opening SQLite', t => {
  const { path, read, verify } = fixture(t);
  fs.writeFileSync(path, 'fixture');
  fs.writeFileSync(path + '-wal', '');
  fs.truncateSync(path + '-wal', 64 * 1024 * 1024 + 1);
  assert.equal(read(), null);
  assert.equal(fs.readFileSync(path, 'utf8'), 'fixture');
  verify(1, 0);
});
