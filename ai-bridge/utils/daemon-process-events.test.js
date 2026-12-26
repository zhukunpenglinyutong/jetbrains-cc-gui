import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { DaemonOutputWriter } from './daemon-output-writer.js';
import {
  PROCESS_EVENT_MAX_PENDING_EVENTS,
  deliverProcessEvent,
  getProcessEventQueueStats,
  resetProcessEventQueueForTests,
  setProcessEventMaxAgeForTests,
} from './daemon-process-events.js';

function installControlledWriter(buffered = 0) {
  const chunks = [];
  const stream = new EventEmitter();
  stream.write = (text, _encoding, callback) => {
    chunks.push(text);
    callback?.();
    return true;
  };
  let bufferedBytes = buffered;
  const writer = new DaemonOutputWriter(stream, {
    write: stream.write,
    getWritableLength: () => bufferedBytes,
  });
  const original = process.stdout._safeWriteLine;
  process.stdout._safeWriteLine = (payload, options) => writer.writeObject(payload, options);
  return {
    chunks,
    writer,
    setBuffered: (bytes) => { bufferedBytes = bytes; },
    restore: () => {
      resetProcessEventQueueForTests();
      writer.close();
      if (original === undefined) delete process.stdout._safeWriteLine;
      else process.stdout._safeWriteLine = original;
    },
  };
}

test('process events keep producer order, coalesce state updates, and dedupe terminal receipts', async () => {
  const fixture = installControlledWriter(65 * 1024 * 1024);
  try {
    const delivered = [];
    const events = [
      [{ type: 'daemon', event: 'session_updated', sessionId: 'claude-1', runtimeSessionEpoch: 'epoch-1', revision: 1 },
        { coalesceKey: 'session_updated:claude-1:epoch-1', onDelivered: () => delivered.push('session-1') }],
      [{ type: 'daemon', event: 'session_updated', sessionId: 'claude-1', runtimeSessionEpoch: 'epoch-1', revision: 2 },
        { coalesceKey: 'session_updated:claude-1:epoch-1', onDelivered: () => delivered.push('session-2') }],
      [{ type: 'daemon', event: 'inter_turn_message', sessionId: 'claude-1', runtimeSessionEpoch: 'epoch-1', message: 'answer' },
        { onDelivered: () => delivered.push('inter-turn') }],
      [{ type: 'daemon', event: 'steer_result', sessionId: 'claude-1', runtimeSessionEpoch: 'epoch-1', steerUuid: 'steer-1', status: 'folded' },
        { dedupeKey: 'steer_result:claude-1:epoch-1:steer-1', onDelivered: () => delivered.push('steer') }],
      [{ type: 'daemon', event: 'steer_result', sessionId: 'claude-1', runtimeSessionEpoch: 'epoch-1', steerUuid: 'steer-1', status: 'folded' },
        { dedupeKey: 'steer_result:claude-1:epoch-1:steer-1', onDelivered: () => delivered.push('steer-duplicate') }],
      [{ type: 'daemon', event: 'codex_event', provider: 'codex', kind: 'interactionRequested', channelId: 'codex-1', sessionEpoch: 'epoch-1', payload: { rpcId: 'rpc-1' } },
        { dedupeKey: 'codex_interaction:codex-1:epoch-1:0:interactionRequested:rpc-1', onDelivered: () => delivered.push('requested') }],
      [{ type: 'daemon', event: 'codex_event', provider: 'codex', kind: 'interactionResolved', channelId: 'codex-1', sessionEpoch: 'epoch-1', payload: { rpcId: 'rpc-1' } },
        { dedupeKey: 'codex_interaction:codex-1:epoch-1:0:interactionResolved:rpc-1', onDelivered: () => delivered.push('resolved') }],
    ];
    for (const [payload, options] of events) {
      const result = deliverProcessEvent(payload, options);
      assert.equal(result.accepted, true);
      assert.equal(result.queued, true);
    }
    assert.equal(fixture.chunks.length, 0, 'nothing is written while both output budgets are full');
    assert.equal(getProcessEventQueueStats().pending, 5,
      'the state update coalesces and the duplicate receipt reuses the queued one');

    fixture.setBuffered(0);
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.chunks.map(chunk => JSON.parse(chunk)), [
      { type: 'daemon', event: 'session_updated', sessionId: 'claude-1', runtimeSessionEpoch: 'epoch-1', revision: 2 },
      { type: 'daemon', event: 'inter_turn_message', sessionId: 'claude-1', runtimeSessionEpoch: 'epoch-1', message: 'answer' },
      { type: 'daemon', event: 'steer_result', sessionId: 'claude-1', runtimeSessionEpoch: 'epoch-1', steerUuid: 'steer-1', status: 'folded' },
      { type: 'daemon', event: 'codex_event', provider: 'codex', kind: 'interactionRequested', channelId: 'codex-1', sessionEpoch: 'epoch-1', payload: { rpcId: 'rpc-1' } },
      { type: 'daemon', event: 'codex_event', provider: 'codex', kind: 'interactionResolved', channelId: 'codex-1', sessionEpoch: 'epoch-1', payload: { rpcId: 'rpc-1' } },
    ]);
    assert.ok(delivered.includes('steer'));
    assert.ok(delivered.includes('requested'));
    assert.ok(delivered.includes('resolved'));
    assert.equal(getProcessEventQueueStats().pending, 0);
    assert.equal(getProcessEventQueueStats().listenersBound, false);
  } finally {
    fixture.restore();
  }
});

test('transport errors fail every queued process event once and release listeners', () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'stdout');
  const fakeStdout = new EventEmitter();
  fakeStdout._safeWriteLine = () => ({ accepted: false, reason: 'queue_full' });
  Object.defineProperty(process, 'stdout', { configurable: true, value: fakeStdout });
  try {
    const dropped = [];
    for (const id of ['one', 'two']) {
      deliverProcessEvent({ type: 'daemon', event: 'task_event', sessionId: 's', id }, {
        onDropped: reason => dropped.push([id, reason]),
      });
    }
    process.stdout.emit('error', new Error('stdout broken'));
    assert.deepEqual(dropped, [['one', 'closed'], ['two', 'closed']]);
    assert.equal(getProcessEventQueueStats().pending, 0);
    assert.equal(getProcessEventQueueStats().listenersBound, false);
  } finally {
    resetProcessEventQueueForTests();
    Object.defineProperty(process, 'stdout', originalDescriptor);
  }
});

test('the bounded process event queue rejects overflow with an explicit drop callback', () => {
  const fixture = installControlledWriter(65 * 1024 * 1024);
  try {
    for (let index = 0; index < PROCESS_EVENT_MAX_PENDING_EVENTS; index += 1) {
      const result = deliverProcessEvent({ type: 'daemon', event: 'task_event', sessionId: 's', index });
      assert.equal(result.accepted, true);
    }
    const dropped = [];
    const overflow = deliverProcessEvent({ type: 'daemon', event: 'task_event', sessionId: 's', index: 'overflow' }, {
      onDropped: reason => dropped.push(reason),
    });
    assert.equal(overflow.accepted, false);
    assert.equal(overflow.reason, 'event_queue_full');
    assert.deepEqual(dropped, ['event_queue_full']);
    assert.equal(getProcessEventQueueStats().pending, PROCESS_EVENT_MAX_PENDING_EVENTS);
  } finally {
    fixture.restore();
  }
});

test('invalid events are dropped before send without queued or delayed callbacks', async () => {
  const fixture = installControlledWriter(65 * 1024 * 1024);
  try {
    let valid = true;
    const callbacks = [];
    const stale = deliverProcessEvent({ type: 'daemon', event: 'codex_event', kind: 'interactionRequested', id: 'old' }, {
      isValid: () => valid,
      onDelivered: () => callbacks.push('old-delivered'),
      onDropped: reason => callbacks.push(`old-dropped:${reason}`),
    });
    assert.equal(stale.accepted, true);
    assert.equal(getProcessEventQueueStats().pending, 1);
    valid = false;
    const fresh = deliverProcessEvent({ type: 'daemon', event: 'codex_event', kind: 'interactionRequested', id: 'new' }, {
      onDelivered: () => callbacks.push('new-delivered'),
    });
    assert.equal(fresh.accepted, true);
    fixture.setBuffered(0);
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.chunks.map(chunk => JSON.parse(chunk).id), ['new']);
    assert.deepEqual(callbacks, ['new-delivered']);
    assert.equal(getProcessEventQueueStats().pending, 0);
  } finally {
    fixture.restore();
  }
});

test('an invalid dedupe entry does not block a replacement event with the same key', async () => {
  const fixture = installControlledWriter(65 * 1024 * 1024);
  try {
    let firstValid = true;
    deliverProcessEvent({ type: 'daemon', event: 'codex_event', kind: 'interactionResolved', id: 'first' }, {
      dedupeKey: 'interaction:same-rpc',
      isValid: () => firstValid,
    });
    firstValid = false;
    const replacement = deliverProcessEvent({
      type: 'daemon', event: 'codex_event', kind: 'interactionResolved', id: 'replacement',
    }, {
      dedupeKey: 'interaction:same-rpc',
    });
    assert.equal(replacement.accepted, true);
    assert.equal(replacement.duplicate, undefined);
    assert.equal(getProcessEventQueueStats().pending, 1);
    fixture.setBuffered(0);
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.chunks.map(chunk => JSON.parse(chunk).id), ['replacement']);
  } finally {
    fixture.restore();
  }
});

test('delayed timeout drops skip invalid events and still expire valid ones', async () => {
  setProcessEventMaxAgeForTests(25);
  const fixture = installControlledWriter(65 * 1024 * 1024);
  try {
    const dropped = [];
    let staleValid = true;
    deliverProcessEvent({ type: 'daemon', event: 'task_event', id: 'stale' }, {
      isValid: () => staleValid,
      onDropped: reason => dropped.push(`stale:${reason}`),
    });
    staleValid = false;
    deliverProcessEvent({ type: 'daemon', event: 'task_event', id: 'valid' }, {
      onDropped: reason => dropped.push(`valid:${reason}`),
    });
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(dropped, ['valid:timeout']);
    assert.equal(getProcessEventQueueStats().pending, 0);
  } finally {
    fixture.restore();
  }
});
