import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { recordCodexSteer, readCodexSteerIds, __testing } from './codex-steer-ledger.js';
import { projectCodexItemMessages } from './codex-item-projection.js';
import { readNativeHistoryPage } from './codex-native-history.js';

function withTempLedger(run) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-steer-ledger-'));
  __testing.setBaseDir(tempDir);
  return Promise.resolve()
    .then(run)
    .finally(() => {
      __testing.setBaseDir(null);
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
}

function userItem(id, clientId, text) {
  return { id, type: 'userMessage', clientId, content: [{ type: 'text', text }] };
}

test('a recorded Codex steer is recognised by its attempt id', () => withTempLedger(async () => {
  assert.equal(await recordCodexSteer({ threadId: 'thread-1', steerUuid: 'attempt-1' }), true);

  const ids = await readCodexSteerIds('thread-1');
  assert.equal(ids.has('attempt-1'), true, 'the recorded attempt must be found');
  assert.equal(ids.has('attempt-unknown'), false, 'an unrecorded attempt must not match');
  assert.equal((await readCodexSteerIds('thread-2')).has('attempt-1'), false,
    'another thread must not see the record');

  const file = __testing.ledgerPathFor('thread-1');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[0]);
  assert.equal(parsed.steerUuid, 'attempt-1');
  assert.equal(parsed.text, undefined, 'the prompt text must not be persisted');
}));

test('an immediate history read observes an in-flight append for this thread', () => withTempLedger(async () => {
  const writes = ['one', 'two'].map(steerUuid => recordCodexSteer({ threadId: 'thread', steerUuid }));
  const ids = await readCodexSteerIds('thread');
  await Promise.all(writes);
  assert.deepEqual([...ids], ['one', 'two']);
}));

test('an unusable thread or attempt id records nothing', () => withTempLedger(async () => {
  assert.equal(await recordCodexSteer({ threadId: '', steerUuid: 'attempt-1' }), false);
  assert.equal(await recordCodexSteer({ threadId: 'thread-1', steerUuid: '' }), false);
  assert.equal((await readCodexSteerIds('thread-1')).size, 0);
  assert.equal((await readCodexSteerIds(null)).size, 0);
}));

test('the projection badges a row whose client id is a recorded steer', () => {
  const steerIds = new Set(['attempt-1']);
  const [row] = projectCodexItemMessages(userItem('item-1', 'attempt-1', 'Use B'),
    { threadId: 'thread-1', turnId: 'turn-1', authoritative: true, steerIds });

  assert.equal(row.steered, true);
  assert.equal(row.steerId, 'attempt-1');
  assert.equal(row.clientMessageId, 'attempt-1');
});

test('the projection leaves an unknown or missing client id untouched', () => {
  const steerIds = new Set(['attempt-1']);

  const unknown = projectCodexItemMessages(userItem('item-2', 'attempt-other', 'Another prompt'),
    { threadId: 'thread-1', turnId: 'turn-1', authoritative: true, steerIds });
  assert.equal(unknown[0].steered, undefined, 'an unknown client id stays an ordinary prompt');
  assert.equal(unknown[0].steerId, undefined);
  assert.equal(unknown[0].clientMessageId, 'attempt-other');

  const missing = projectCodexItemMessages(userItem('item-3', null, 'Run the command'),
    { threadId: 'thread-1', turnId: 'turn-1', authoritative: true, steerIds });
  assert.equal(missing[0].steered, undefined, 'a missing client id stays an ordinary prompt');
  assert.equal(missing[0].steerId, undefined);
  assert.equal(missing[0].clientMessageId, null);

  // A runtime that ignores the attempt id persists no steer row at all, so the
  // replay must leave every row as it was before the steer existed.
  const plain = projectCodexItemMessages(userItem('item-4', 'attempt-1', 'Use B'),
    { threadId: 'thread-1', turnId: 'turn-1', authoritative: true });
  assert.equal(plain[0].steered, undefined);
  assert.equal(plain[0].steerId, undefined);
});

test('the history reader badges the persisted steer row of its own thread', () => withTempLedger(async () => {
  await recordCodexSteer({ threadId: 'thread-1', steerUuid: 'attempt-1' });
  await recordCodexSteer({ threadId: 'thread-1', steerUuid: 'attempt-2' });
  const turn = { id: 'turn-1', status: 'completed', items: [
    userItem('user-1', 'attempt-1', 'Use B'),
    userItem('user-2', null, 'Run the command'),
    userItem('user-3', 'attempt-other', 'Another prompt'),
    { id: 'user-4', type: 'user_message', client_id: 'attempt-2', content: [] },
  ] };
  const read = async (method) => method === 'thread/read'
    ? { thread: { id: 'thread-1', turns: [turn] } }
    : { data: [turn], nextCursor: null };

  const page = await readNativeHistoryPage(read, { threadId: 'thread-1', readMode: 'full' });
  const users = page.messages.filter((message) => message.type === 'user');
  assert.equal(users.length, 4);
  assert.equal(users[3].raw.steerId, 'attempt-2');
  assert.equal(users[3].raw.clientMessageId, 'attempt-2');
  assert.equal(users[0].raw.steered, true, 'the steered row carries the steer badge');
  assert.equal(users[0].raw.steerId, 'attempt-1');
  assert.equal(users[1].raw.steered, undefined, 'a row without a client id is untouched');
  assert.equal(users[2].raw.steered, undefined, 'an unrecorded client id is untouched');
}));

test('a steer of another thread is not recognised in this one', () => withTempLedger(async () => {
  await recordCodexSteer({ threadId: 'thread-2', steerUuid: 'attempt-1' });
  const turn = { id: 'turn-1', status: 'completed', items: [userItem('user-1', 'attempt-1', 'Use B')] };
  const read = async (method) => method === 'thread/read'
    ? { thread: { id: 'thread-1', turns: [turn] } }
    : { data: [turn], nextCursor: null };

  const page = await readNativeHistoryPage(read, { threadId: 'thread-1', readMode: 'full' });
  assert.equal(page.messages[0].raw.steered, undefined, 'the record of another thread must not match');
  assert.equal(page.messages[0].raw.steerId, undefined);
}));
