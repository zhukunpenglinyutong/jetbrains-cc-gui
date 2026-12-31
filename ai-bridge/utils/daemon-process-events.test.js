import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { DaemonOutputWriter } from './daemon-output-writer.js';
import {
  PROCESS_EVENT_MAX_PENDING_EVENTS,
  setFatalProcessEventHandler,
  PROCESS_EVENT_TERMINAL_RESERVE_EVENTS,
  PROCESS_EVENT_MAX_DURABLE_EVENTS,
  deliverProcessEvent,
  getProcessEventQueueStats,
  resetProcessEventQueueForTests,
  setProcessEventMaxAgeForTests,
} from './daemon-process-events.js';

for (const mode of ['drain-then-backpressure', 'async-write-error']) {
  test(`process event receipt clears after ${mode}`, () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'stdout');
    const stream = new EventEmitter();
    const delayed = mode === 'async-write-error';
    stream.writableLength = delayed ? 0 : 65 * 1024 * 1024;
    let callback;
    stream.write = (_text, _encoding, done) => { callback = done; return delayed; };
    const writer = new DaemonOutputWriter(stream);
    stream._safeWriteLine = (event, options) => writer.writeObject(event, options);
    Object.defineProperty(process, 'stdout', { configurable: true, value: stream });
    try {
      const send = () => deliverProcessEvent({ type: 'daemon', event: 'codex_event', kind: 'operationDone' },
        { terminal: true, dedupeKey: 'op:1', rememberDedupe: true });
      assert.equal(send().queued, !delayed);
      if (!delayed) {
        stream.writableLength = 0;
        stream.emit('drain');
      }
      assert.equal(getProcessEventQueueStats().pending, 0);
      assert.equal(getProcessEventQueueStats().deliveredDedupe, 1);
      assert.equal(send().duplicate, true);
      const error = new Error('write failed before completion');
      if (delayed) callback(error);
      stream.emit('error', error);
      assert.equal(getProcessEventQueueStats().deliveredDedupe, 0);
      assert.equal(send().reason, 'closed');
      assert.equal(getProcessEventQueueStats().listenersBound, false);
    } finally {
      resetProcessEventQueueForTests();
      writer.close();
      Object.defineProperty(process, 'stdout', descriptor);
    }
  });
}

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

test('a writer-accepted terminal event is not left permanently deduped when the stream fails before writing', () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(process, 'stdout');
  const fakeStdout = new EventEmitter();
  fakeStdout.destroyed = false;
  fakeStdout.writableEnded = false;
  fakeStdout.writableLength = 1;
  fakeStdout.write = () => false;
  Object.defineProperty(process, 'stdout', { configurable: true, value: fakeStdout });
  let writer = null;
  try {
    writer = new DaemonOutputWriter(fakeStdout, { onError: () => {} });
    fakeStdout._safeWriteLine = (payload, options) => writer.writeObject(payload, options);
    const payload = {
      type: 'daemon',
      event: 'codex_event',
      kind: 'operationDone',
      channelId: 'accepted-unwritten',
      sessionEpoch: 'epoch',
      runtimeGeneration: 1,
      clientOperationId: 'op-accepted-unwritten',
    };
    const options = {
      durable: true,
      terminal: true,
      rememberDedupe: true,
      dedupeKey: 'accepted-unwritten:operationDone:op-accepted-unwritten',
    };
    const accepted = deliverProcessEvent(payload, options);
    assert.equal(accepted.accepted, true);
    assert.equal(getProcessEventQueueStats().deliveredDedupe, 1);
    assert.equal(getProcessEventQueueStats().listenersBound, true,
      'an accepted but unwritten event must keep transport failure listeners attached');

    fakeStdout.emit('error', new Error('EPIPE before drain'));
    assert.equal(getProcessEventQueueStats().deliveredDedupe, 0,
      'a failed writer must not leave the event permanently deduped');
    assert.equal(getProcessEventQueueStats().listenersBound, false);

    const retried = deliverProcessEvent(payload, options);
    assert.equal(retried.accepted, false);
    assert.equal(retried.reason, 'closed');
  } finally {
    resetProcessEventQueueForTests();
    writer?.close();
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

test('durable terminal events survive a full ordinary queue and ordinary expiry in order', async () => {
  setProcessEventMaxAgeForTests(25);
  const fixture = installControlledWriter(65 * 1024 * 1024);
  try {
    for (let index = 0; index < PROCESS_EVENT_MAX_PENDING_EVENTS; index += 1) {
      assert.equal(deliverProcessEvent({ type: 'daemon', event: 'task_event', sessionId: 's', index }).accepted, true);
    }
    const delivered = [];
    for (const id of ['op-1', 'op-2']) {
      assert.equal(deliverProcessEvent({ type: 'daemon', event: 'codex_event', kind: 'operationDone', id }, {
        durable: true,
        dedupeKey: `operation:${id}`,
        rememberDedupe: true,
        onDelivered: () => delivered.push(id),
      }).accepted, true);
    }
    assert.equal(getProcessEventQueueStats().ordinaryPending, PROCESS_EVENT_MAX_PENDING_EVENTS);
    assert.equal(getProcessEventQueueStats().durablePending, 2);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(getProcessEventQueueStats().ordinaryPending, 0);
    assert.equal(getProcessEventQueueStats().durablePending, 2);
    fixture.setBuffered(0);
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.chunks.map(chunk => JSON.parse(chunk).id), ['op-1', 'op-2']);
    assert.deepEqual(delivered, ['op-1', 'op-2']);
    const duplicate = deliverProcessEvent({ type: 'daemon', event: 'codex_event', kind: 'operationDone', id: 'op-1' }, {
      durable: true,
      dedupeKey: 'operation:op-1',
      rememberDedupe: true,
    });
    assert.equal(duplicate.accepted, true);
    assert.equal(duplicate.duplicate, true);
    assert.equal(fixture.chunks.length, 2);
  } finally {
    fixture.restore();
  }
});

test('durable state events coalesce to the latest activity and release after the terminal state', async () => {
  setProcessEventMaxAgeForTests(25);
  const fixture = installControlledWriter(65 * 1024 * 1024);
  const state = {
    durable: true,
    stateKey: 'activity:session:e1',
    defaultStateValue: false,
    terminalStateValue: false,
  };
  try {
    assert.equal(deliverProcessEvent({ type: 'daemon', event: 'claude_follow_up_activity', active: true }, {
      ...state, stateValue: true,
    }).accepted, true);
    assert.equal(deliverProcessEvent({ type: 'daemon', event: 'claude_follow_up_activity', active: false }, {
      ...state, stateValue: false,
    }).coalesced, true);
    assert.equal(getProcessEventQueueStats().stateEntries, 0);
    assert.equal(getProcessEventQueueStats().pending, 0);
    assert.equal(getProcessEventQueueStats().listenersBound, false);

    fixture.setBuffered(0);
    assert.equal(deliverProcessEvent({ type: 'daemon', event: 'claude_follow_up_activity', active: true }, {
      ...state, stateValue: true,
    }).accepted, true);
    assert.deepEqual(fixture.chunks.map(chunk => JSON.parse(chunk).active), [true]);
    assert.equal(getProcessEventQueueStats().deliveredStates, 1);
    assert.equal(deliverProcessEvent({ type: 'daemon', event: 'claude_follow_up_activity', active: true }, {
      ...state, stateValue: true,
    }).duplicate, true);

    fixture.setBuffered(65 * 1024 * 1024);
    assert.equal(deliverProcessEvent({ type: 'daemon', event: 'claude_follow_up_activity', active: false }, {
      ...state, stateValue: false,
    }).accepted, true);
    for (let index = 0; index < PROCESS_EVENT_MAX_PENDING_EVENTS; index += 1) {
      deliverProcessEvent({ type: 'daemon', event: 'task_event', sessionId: 's', index });
    }
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(getProcessEventQueueStats().ordinaryPending, 0);
    assert.equal(getProcessEventQueueStats().stateEntries, 1);
    fixture.setBuffered(0);
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fixture.chunks.map(chunk => JSON.parse(chunk).active), [true, false]);
    assert.equal(getProcessEventQueueStats().stateEntries, 0);
    assert.equal(getProcessEventQueueStats().deliveredStates, 0);

    assert.equal(deliverProcessEvent({ type: 'daemon', event: 'claude_follow_up_activity', active: true }, {
      ...state, stateValue: true,
    }).accepted, true);
    assert.deepEqual(fixture.chunks.map(chunk => JSON.parse(chunk).active), [true, false, true]);
    fixture.setBuffered(65 * 1024 * 1024);
    const otherEpoch = deliverProcessEvent({ type: 'daemon', event: 'claude_follow_up_activity', active: true }, {
      ...state, stateKey: 'activity:session:e2', stateValue: true,
    });
    assert.equal(otherEpoch.accepted, true);
    assert.equal(otherEpoch.queued, true);
    assert.equal(getProcessEventQueueStats().stateEntries, 1);
  } finally {
    fixture.restore();
  }
});

test('terminal reserve: an evicted active session can still emit its final inactive state', () => {
  const fixture = installControlledWriter();
  const send = (id, active) => deliverProcessEvent({ type: 'daemon', event: 'claude_follow_up_activity',
    sessionId: String(id), active }, { stateKey: 'activity:' + id, stateValue: active,
    defaultStateValue: false, terminalStateValue: false });
  try {
    for (let i = 0; i <= 256; i++) assert.ok(send(i, true).accepted);
    assert.ok(send(0, false).accepted);
    const states = fixture.chunks.map(JSON.parse).filter(e => e.sessionId === '0').map(e => e.active);
    assert.deepEqual(states, [true, false]);
  } finally {
    fixture.restore();
  }
});

test('terminal reserve: nonterminals cannot spend the reserve and overflow fails explicitly', () => {
  const fixture = installControlledWriter(65 * 1024 * 1024);
  const fatal = [];
  setFatalProcessEventHandler(error => fatal.push(error));
  try {
    const send = (index, terminal) => deliverProcessEvent({ type: 'daemon', event: 'test', index },
      { durable: true, terminal });
    const count = PROCESS_EVENT_MAX_DURABLE_EVENTS + PROCESS_EVENT_TERMINAL_RESERVE_EVENTS;
    for (let i = 0; i < count; i++) {
      if (i === PROCESS_EVENT_MAX_DURABLE_EVENTS) assert.equal(send(i, false).reason, 'durable_queue_full');
      assert.ok(send(i, i >= PROCESS_EVENT_MAX_DURABLE_EVENTS).accepted);
    }
    assert.equal(fatal.length, 0);
    assert.equal(send(count, true).reason, 'terminal_capacity');
    assert.equal(fatal.length, 1);
    assert.equal(getProcessEventQueueStats().pending, count);
    fixture.setBuffered(0);
    process.stdout.emit('drain');
    assert.deepEqual(fixture.chunks.map(chunk => JSON.parse(chunk).index), Array.from({ length: count }, (_, i) => i));
    assert.equal(getProcessEventQueueStats().listenersBound, false);
  } finally {
    setFatalProcessEventHandler(null);
    fixture.restore();
  }
});

test('delivered dedupe and activity state caches stay bounded across many events', () => {
  const fixture = installControlledWriter(0);
  try {
    for (let index = 0; index < 4200; index += 1) {
      deliverProcessEvent({ type: 'daemon', event: 'dedupe_probe', index }, {
        dedupeKey: `bounded-dedupe:${index}`,
        rememberDedupe: true,
      });
    }
    assert.ok(getProcessEventQueueStats().deliveredDedupe <= 4096,
      'delivered dedupe keys must stay bounded');
    for (let index = 0; index < 300; index += 1) {
      deliverProcessEvent({
        type: 'daemon', event: 'claude_follow_up_activity', sessionId: `bounded-${index}`, active: true,
      }, {
        durable: true,
        stateKey: `claude_follow_up_activity:bounded-${index}:epoch`,
        stateValue: true,
        defaultStateValue: false,
        terminalStateValue: false,
      });
    }
    assert.ok(getProcessEventQueueStats().deliveredStates <= 256,
      'delivered activity states must stay bounded');
    assert.equal(getProcessEventQueueStats().pending, 0);
    assert.equal(getProcessEventQueueStats().listenersBound, false);
  } finally {
    fixture.restore();
  }
});
