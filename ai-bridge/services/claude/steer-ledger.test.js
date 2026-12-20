import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendSteer, hasSteer, deleteSteerLedger, __testing } from './steer-ledger.js';

function withTempBaseDir(run) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-ledger-'));
  __testing.setBaseDir(tempDir);
  return Promise.resolve()
    .then(run)
    .finally(() => {
      __testing.setBaseDir(null);
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
}

function makeRecord(steerUuid, overrides = {}) {
  return {
    steerUuid,
    steerId: `attempt-${steerUuid}`,
    timestamp: 1700000000000,
    sessionId: 'session-1',
    ...overrides,
  };
}

test('appendSteer then hasSteer hits the steer uuid and misses unrelated ones', () => withTempBaseDir(async () => {
  await appendSteer('session-1', makeRecord('uuid-1'));
  await appendSteer('session-1', makeRecord('uuid-2'));

  assert.equal(await hasSteer('session-1', 'uuid-1'), true, 'first steer must be found');
  assert.equal(await hasSteer('session-1', 'uuid-2'), true, 'second steer must be found');
  assert.equal(await hasSteer('session-1', 'unrelated-uuid'), false, 'unrelated uuid must not match');

  const file = __testing.ledgerPathFor('session-1');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 2, 'one line per appended steer');
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(
    { steerUuid: parsed.steerUuid, steerId: parsed.steerId, timestamp: parsed.timestamp, sessionId: parsed.sessionId },
    makeRecord('uuid-1'),
    'stored record keeps the full contract fields'
  );
  assert.equal(parsed.text, undefined, 'the prompt text must not be persisted');
}));

test('hasSteer is scoped to the requested session', () => withTempBaseDir(async () => {
  await appendSteer('session-1', makeRecord('uuid-1'));

  assert.equal(await hasSteer('session-1', 'uuid-1'), true);
  assert.equal(await hasSteer('session-2', 'uuid-1'), false, 'another session must not see the record');
  assert.equal(await hasSteer('session-1', ''), false, 'empty uuid is simply a miss');
}));

test('R5: a 501st steer keeps the first id so both badges survive a history reload', () => withTempBaseDir(async () => {
  // A 500-entry cap evicted uuid-1 when uuid-501 arrived, so an old steer row
  // still present in history was read as a generic attachment and lost its
  // badge. Ids are tiny; keep every one while the history exists.
  const total = 501;
  for (let i = 1; i <= total; i += 1) {
    await appendSteer('session-1', makeRecord(`uuid-${i}`));
  }

  const file = __testing.ledgerPathFor('session-1');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, total, 'no eviction: every steer id is retained');
  assert.equal(await hasSteer('session-1', 'uuid-1'), true, 'the first insertion is still recognised');
  assert.equal(await hasSteer('session-1', `uuid-${total}`), true, 'the 501st insertion is recognised');
}));

test('R4: deleteSteerLedger removes the session file (including records written by this version)', () => withTempBaseDir(async () => {
  await appendSteer('session-1', makeRecord('uuid-1'));
  const file = __testing.ledgerPathFor('session-1');
  assert.equal(fs.existsSync(file), true);

  await deleteSteerLedger('session-1');
  assert.equal(fs.existsSync(file), false, 'ledger file is gone after session deletion');
  assert.equal(await hasSteer('session-1', 'uuid-1'), false);
  // Idempotent: a session that had no ledger is fine too.
  await deleteSteerLedger('session-1');
}));

test('C9: an append never truncates the file a concurrent reader may be reading', () => withTempBaseDir(async () => {
  await appendSteer('session-1', makeRecord('uuid-1'));
  const file = __testing.ledgerPathFor('session-1');
  const before = fs.readFileSync(file, 'utf8');

  // A read-modify-write rewrite would truncate first; a reader landing in that
  // window sees an empty ledger and drops every steered row from its reload.
  const firstLine = before.split('\n')[0];
  assert.ok(firstLine.includes('uuid-1'), 'existing content must survive the append');
  await appendSteer('session-1', makeRecord('uuid-2'));

  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.startsWith(before), 'the previous bytes are preserved verbatim');
  assert.equal(await hasSteer('session-1', 'uuid-1'), true);
  assert.equal(await hasSteer('session-1', 'uuid-2'), true);
}));

test('concurrent appends for one session all land (no lost update)', () => withTempBaseDir(async () => {
  // claude.steer is fire-and-forget, so two steers for one session can append
  // at the same time. Each append is a read-modify-write; without per-session
  // serialization the later write would clobber the earlier record.
  const total = 12;
  await Promise.all(
    Array.from({ length: total }, (_, i) => appendSteer('session-1', makeRecord(`uuid-${i}`)))
  );

  const file = __testing.ledgerPathFor('session-1');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, total, 'every concurrent append must be persisted');
  for (let i = 0; i < total; i += 1) {
    assert.equal(await hasSteer('session-1', `uuid-${i}`), true, `uuid-${i} must be recorded`);
  }
}));

test('a failed append does not poison later appends for the same session', () => withTempBaseDir(async () => {
  const exploding = {
    steerUuid: 'uuid-bad',
    get steerId() {
      throw new Error('boom');
    },
  };
  await assert.rejects(appendSteer('session-1', exploding), /boom/);

  await appendSteer('session-1', makeRecord('uuid-good'));
  assert.equal(await hasSteer('session-1', 'uuid-good'), true, 'append after a failure still lands');
  assert.equal(await hasSteer('session-1', 'uuid-bad'), false, 'failed append wrote nothing');
}));

test('invalid sessionId is rejected to prevent path traversal', () => withTempBaseDir(async () => {
  // Per the contract the only gate is /^[A-Za-z0-9._-]+$/; '.' and '..' match
  // it (and the .jsonl suffix keeps them inside the ledger dir), so they are
  // valid and deliberately not in this list.
  for (const bad of ['../escape', 'a/b', 'a\\b', '', 'bad id', 'a:b', null, undefined]) {
    await assert.rejects(
      appendSteer(bad, makeRecord('uuid-1')),
      /invalid sessionId/,
      `appendSteer must reject sessionId ${String(bad)}`
    );
    await assert.rejects(
      hasSteer(bad, 'uuid-1'),
      /invalid sessionId/,
      `hasSteer must reject sessionId ${String(bad)}`
    );
  }
}));
