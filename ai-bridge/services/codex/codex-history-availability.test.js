import assert from 'node:assert/strict';
import test from 'node:test';
import { filterAvailableCodexThreads } from './codex-history-availability.js';

test('only confirmed missing rollout files are hidden, including stale favorites', async () => {
  const threads = [
    { id: 'exists', path: '/exists' }, { id: 'missing', path: '/missing', isFavorited: true },
    { id: 'not-directory', path: '/not-directory' }, { id: 'denied', path: '/denied' },
    { id: 'legacy' }, { id: 'ephemeral', path: '/missing', ephemeral: true },
  ];
  const calls = [];
  const available = await filterAvailableCodexThreads(threads, { statFile: async path => {
    calls.push(path);
    if (path === '/exists') return {};
    throw Object.assign(new Error('filesystem error'), {
      code: path === '/missing' ? 'ENOENT' : path === '/not-directory' ? 'ENOTDIR' : 'EACCES',
    });
  } });
  assert.deepEqual(available.map(thread => thread.id), ['exists', 'denied', 'legacy', 'ephemeral']);
  assert.equal(calls.length, 4);
});

test('compressed rollouts remain visible with the original path across repeated history checks', async () => {
  const threads = [
    { id: 'plain', path: '/plain.jsonl' },
    { id: 'compressed', path: '/old.jsonl', isFavorited: true },
    { id: 'deleted', path: '/deleted.jsonl' },
    { id: 'native', path: '/native.jsonl.zst' },
  ];
  const calls = [];
  const statFile = async path => {
    calls.push(path);
    if (['/plain.jsonl', '/old.jsonl.zst', '/native.jsonl.zst'].includes(path)) return {};
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  };
  const available = await filterAvailableCodexThreads(threads, { statFile });
  assert.deepEqual(available.map(thread => thread.id), ['plain', 'compressed', 'native']);
  assert.equal(available[1].path, '/old.jsonl');
  assert.deepEqual(calls.sort(), [
    '/deleted.jsonl', '/deleted.jsonl.zst', '/native.jsonl.zst', '/old.jsonl', '/old.jsonl.zst', '/plain.jsonl',
  ]);
  assert.deepEqual(await filterAvailableCodexThreads(available, { statFile }), available);
});

test('an inaccessible compressed rollout is not evidence of deletion', async () => {
  const threads = [{ id: 'denied', path: '/denied.jsonl' }];
  const available = await filterAvailableCodexThreads(threads, { statFile: async path => {
    throw Object.assign(new Error('filesystem error'), { code: path.endsWith('.zst') ? 'EACCES' : 'ENOENT' });
  } });
  assert.deepEqual(available, threads);
});
