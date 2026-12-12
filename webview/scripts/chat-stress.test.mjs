import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeDelivery } from './chat-stress.mjs';

const sample = {
  sentAt: [0, 20, 56],
  visibleAt: [32, 32, 70],
  text: 'part-0. part-1. part-2.',
};
const config = { updates: 3, intervalMs: 20 };

test('counts batched DOM updates and includes delayed sends in scheduled latency', () => {
  const result = analyzeDelivery(sample, config);
  assert.deepEqual(result.callbackMs, [32, 12, 14]);
  assert.deepEqual(result.scheduledMs, [32, 12, 30]);
  assert.equal(result.catchUpMs, 14);
});

test('rejects missing, out-of-order and extra output even around an intact answer', () => {
  for (const text of ['part-0. part-2.', 'part-1. part-0. part-2.', sample.text + ' part-2.', 'part-0. ' + sample.text]) {
    assert.throws(() => analyzeDelivery({ ...sample, text }, config), /response/i);
  }
});

test('a missing or impossible observation cannot produce a valid latency report', () => {
  for (const visibleAt of [[32, 32], [32, 32, null], [32, 32, 41], [45, 32, 70]]) {
    assert.throws(() => analyzeDelivery({ ...sample, visibleAt }, config), /timing/i);
  }
});
