import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DaemonOutputWriter } from '../../utils/daemon-output-writer.js';
import {
  deliverProcessEvent,
  getProcessEventQueueStats,
  resetProcessEventQueueForTests,
} from '../../utils/daemon-process-events.js';
import { registerRuntimeSession } from './runtime-lifecycle.js';
import {
  steerMessagePersistent,
  tryFoldSteerFromAttachment,
  tryFoldSteerFromCommandLifecycle,
  observeSteer,
  observeInterTurnSteer,
  settleSteersOnResult,
  settleResidualPendingSteers,
  dumpPendingSteersAsUndeliveredOnAbort,
  STEER_REJECT,
} from './steer-service.js';
import {
  setActiveTurnRuntime,
  resetRegistryState,
} from './runtime-registry.js';

/** A minimal runtime that passes every live-turn gate. */
function makeRuntime(overrides = {}) {
  return {
    closed: false,
    abortRequested: false,
    sessionId: 'session-1',
    runtimeSessionEpoch: 'epoch-1',
    steerWindowOpen: true,
    turnSink: { resultQueued: false },
    query: { cancelAsyncMessage: async () => true },
    inputStream: { enqueue() {} },
    pendingSteers: new Map(),
    settledSteerUuids: new Set(),
    ...overrides,
  };
}

function makeDeps(overrides = {}) {
  return {
    async buildUserMessage(params, withAttachments, sessionId) {
      return {
        type: 'user',
        session_id: sessionId,
        message: { role: 'user', content: [{ type: 'text', text: params.message || '' }] },
      };
    },
    async appendSteer() {},
    ...overrides,
  };
}

const baseParams = {
  sessionId: 'session-1',
  runtimeSessionEpoch: 'epoch-1',
  steerId: 'attempt-1',
  message: 'use the other file',
};

function activate(runtime) {
  setActiveTurnRuntime(runtime);
  // getRuntimeForSession is backed by the session map; the active pointer is
  // the fallback for anonymous walkthroughs and is enough for these cases.
  return runtime;
}

test('steerMessagePersistent enqueues with priority next and a self-assigned uuid', async () => {
  const runtime = activate(makeRuntime());
  const enqueued = [];
  runtime.inputStream.enqueue = (msg) => enqueued.push(msg);
  try {
    const result = await steerMessagePersistent(baseParams, makeDeps());

    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.equal(result.steerId, 'attempt-1');
    assert.match(result.steerUuid, /^[0-9a-f-]{36}$/);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].priority, 'next');
    assert.equal(enqueued[0].uuid, result.steerUuid);
    assert.equal(enqueued[0].origin, undefined, 'must not set origin');

    assert.equal(runtime.pendingSteers.size, 1);
    const pending = runtime.pendingSteers.get(result.steerUuid);
    assert.equal(pending.steerId, 'attempt-1');
    assert.equal(pending.steerUuid, result.steerUuid);
    assert.equal(typeof pending.enqueuedAt, 'number');
  } finally {
    resetRegistryState();
  }
});

test('steerMessagePersistent writes a ledger record', async () => {
  const runtime = activate(makeRuntime());
  const written = [];
  try {
    const result = await steerMessagePersistent(baseParams, makeDeps({
      async appendSteer(sessionId, record) { written.push({ sessionId, record }); },
    }));

    assert.equal(result.accepted, true);
    assert.equal(written.length, 1);
    assert.equal(written[0].sessionId, 'session-1');
    assert.equal(written[0].record.steerUuid, result.steerUuid);
    assert.equal(written[0].record.steerId, 'attempt-1');
    assert.equal(written[0].record.text, undefined, 'ledger must not store a second copy of the prompt');
    assert.equal(typeof written[0].record.timestamp, 'number');
    assert.equal(written[0].record.origin, undefined, 'ledger record must not carry origin');
  } finally {
    resetRegistryState();
  }
});

test('P0/R1-2: a turn that ends during the ledger write is rejected and never enqueued', async () => {
  // The ledger write is real file I/O after the turn re-check. If the turn ends
  // inside it, the steer must not be enqueued (the CLI would run it as a new
  // top-level turn while the host is told undelivered -> double run).
  const runtime = activate(makeRuntime());
  const enqueued = [];
  runtime.inputStream.enqueue = (msg) => enqueued.push(msg);
  try {
    const result = await steerMessagePersistent(baseParams, makeDeps({
      async appendSteer() {
        runtime.turnSink = { resultQueued: true };
        runtime.closed = true;
      },
    }));
    assert.equal(result.accepted, false);
    assert.equal(result.reason, STEER_REJECT.NO_ACTIVE_TURN);
    assert.equal(enqueued.length, 0, 'must not enqueue after the turn ended during the ledger write');
    assert.equal(runtime.pendingSteers.size, 0, 'no phantom pending entry');
  } finally {
    resetRegistryState();
  }
});

test('P0: a failed ledger write leaves no phantom pending entry and rejects', async () => {
  // Ledger is written before pendingSteers.set; a failure must not leave a
  // pending record for a uuid the CLI never saw (that would later be settled
  // as undelivered and dispose the runtime for nothing).
  const runtime = activate(makeRuntime());
  const enqueued = [];
  runtime.inputStream.enqueue = (msg) => enqueued.push(msg);
  try {
    let threw = null;
    try {
      await steerMessagePersistent(baseParams, makeDeps({
        async appendSteer() { throw new Error('disk full'); },
      }));
    } catch (error) { threw = error; }
    assert.ok(threw, 'the ledger failure surfaces to the caller');
    assert.match(threw.message, /disk full/);
    assert.equal(enqueued.length, 0);
    assert.equal(runtime.pendingSteers.size, 0, 'no phantom pending entry after a ledger failure');
  } finally {
    resetRegistryState();
  }
});

test('P1: an anonymous session (no sessionId yet) still injects and skips the ledger', async () => {
  const runtime = activate(makeRuntime({ sessionId: null, runtimeSessionEpoch: 'ep-anon' }));
  const enqueued = [];
  runtime.inputStream.enqueue = (msg) => enqueued.push(msg);
  try {
    let appendCalled = false;
    const result = await steerMessagePersistent(
      { sessionId: '', runtimeSessionEpoch: 'ep-anon', steerId: 'attempt-anon', message: 'hi' },
      makeDeps({ async appendSteer() { appendCalled = true; } })
    );
    assert.equal(result.accepted, true, 'anonymous steer must inject, not throw');
    assert.equal(enqueued.length, 1);
    assert.equal(appendCalled, false, 'no sessionId -> ledger write skipped');
    assert.equal(runtime.pendingSteers.size, 1);
  } finally {
    resetRegistryState();
  }
});

test('R1-2: a turn that ends during buildUserMessage is rejected and never enqueued', async () => {
  const runtime = activate(makeRuntime());
  const enqueued = [];
  const written = [];
  runtime.inputStream.enqueue = (msg) => enqueued.push(msg);
  const sink = runtime.turnSink;
  try {
    const result = await steerMessagePersistent(baseParams, makeDeps({
      async buildUserMessage() {
        // The turn ends while the (attachment) I/O is in flight.
        runtime.turnSink = { resultQueued: false };
        runtime.abortRequested = true;
        return { type: 'user', message: { content: [{ type: 'text', text: 'late' }] } };
      },
      async appendSteer() { written.push('called'); },
    }));

    assert.equal(result.accepted, false);
    assert.equal(result.reason, STEER_REJECT.NO_ACTIVE_TURN);
    assert.equal(enqueued.length, 0, 'a stale steer must not be enqueued');
    assert.equal(written.length, 0, 'a stale steer must not be written to the ledger');
    assert.equal(runtime.pendingSteers.size, 0);
    assert.ok(runtime.turnSink !== sink);
  } finally {
    resetRegistryState();
  }
});

test('R1-2: resultQueued / closed window / abort are rejected before buildUserMessage', async () => {
  for (const mutate of [
    (rt) => { rt.turnSink.resultQueued = true; },
    (rt) => { rt.steerWindowOpen = false; },
    (rt) => { rt.abortRequested = true; },
  ]) {
    const runtime = activate(makeRuntime());
    mutate(runtime);
    let built = false;
    try {
      const result = await steerMessagePersistent(baseParams, makeDeps({
        async buildUserMessage() { built = true; return {}; },
      }));
      assert.equal(result.accepted, false);
      assert.equal(result.reason, STEER_REJECT.NO_ACTIVE_TURN);
      assert.equal(built, false, 'gate must reject before the async I/O');
    } finally {
      resetRegistryState();
    }
  }
});

test('a closed runtime is rejected with runtime_closed before buildUserMessage', async () => {
  activate(makeRuntime({ closed: true }));
  let built = false;
  try {
    const result = await steerMessagePersistent(baseParams, makeDeps({
      async buildUserMessage() { built = true; return {}; },
    }));
    assert.equal(result.accepted, false);
    assert.equal(result.reason, STEER_REJECT.RUNTIME_CLOSED);
    assert.equal(built, false, 'gate must reject before the async I/O');
  } finally {
    resetRegistryState();
  }
});

test('steerMessagePersistent rejects a session/epoch mismatch and a bad capability', async () => {
  const runtime = activate(makeRuntime());
  try {
    const mismatch = await steerMessagePersistent(
      { ...baseParams, runtimeSessionEpoch: 'other-epoch' },
      makeDeps()
    );
    assert.equal(mismatch.reason, STEER_REJECT.SESSION_MISMATCH);
  } finally {
    resetRegistryState();
  }

  const noCancel = activate(makeRuntime({ query: {} }));
  try {
    const result = await steerMessagePersistent(baseParams, makeDeps());
    assert.equal(result.reason, STEER_REJECT.UNSUPPORTED_CLI_VERSION);
  } finally {
    resetRegistryState();
  }
});

test('steerMessagePersistent rejects when no runtime is active', async () => {
  resetRegistryState();
  const result = await steerMessagePersistent(baseParams, makeDeps());
  assert.equal(result.accepted, false);
  assert.equal(result.reason, STEER_REJECT.NO_ACTIVE_TURN);
});

test('a malformed steerId is rejected with invalid_steer_id and never enqueued', async () => {
  const runtime = activate(makeRuntime());
  const enqueued = [];
  runtime.inputStream.enqueue = (msg) => enqueued.push(msg);
  try {
    const result = await steerMessagePersistent(
      { ...baseParams, steerId: 'bad id\ninjected' },
      makeDeps()
    );
    assert.equal(result.accepted, false);
    assert.equal(result.reason, STEER_REJECT.INVALID_STEER_ID);
    assert.equal(enqueued.length, 0, 'a rejected steer must not be injected');
    assert.equal(runtime.pendingSteers.size, 0, 'no phantom pending entry');
  } finally {
    resetRegistryState();
  }
});

test('a malformed sessionId is rejected with invalid_session before any I/O', async () => {
  const runtime = activate(makeRuntime({ sessionId: '../escape' }));
  const enqueued = [];
  let built = false;
  runtime.inputStream.enqueue = (msg) => enqueued.push(msg);
  try {
    const result = await steerMessagePersistent(
      { ...baseParams, sessionId: '../escape' },
      makeDeps({ async buildUserMessage() { built = true; return {}; } })
    );
    assert.equal(result.accepted, false);
    assert.equal(result.reason, STEER_REJECT.INVALID_SESSION);
    assert.equal(built, false, 'reject before the async build/ledger I/O');
    assert.equal(enqueued.length, 0);
  } finally {
    resetRegistryState();
  }
});

test('a steer with more than 10 attachments is rejected with attachment_limit', async () => {
  const runtime = activate(makeRuntime());
  const enqueued = [];
  runtime.inputStream.enqueue = (msg) => enqueued.push(msg);
  try {
    const attachments = Array.from({ length: 11 }, () => ({ fileName: 'x', mediaType: 'image/png', data: 'AA' }));
    const result = await steerMessagePersistent({ ...baseParams, attachments }, makeDeps());
    assert.equal(result.accepted, false);
    assert.equal(result.reason, STEER_REJECT.ATTACHMENT_LIMIT);
    assert.equal(enqueued.length, 0);
  } finally {
    resetRegistryState();
  }
});

// ============================================================================
// D5 — source_uuid fold recognition + process-level steer_result receipt
// ============================================================================

function foldMessage(sourceUuid, overrides = {}) {
  return {
    type: 'attachment',
    uuid: 'row-uuid-1',
    attachment: {
      type: 'queued_command',
      commandMode: 'prompt',
      prompt: 'use the other file',
      source_uuid: sourceUuid,
    },
    ...overrides,
  };
}

function captureStdout(fn) {
  const lines = [];
  const original = process.stdout._originalStdoutWrite;
  process.stdout._originalStdoutWrite = function (chunk) { lines.push(String(chunk)); };
  try {
    return { value: fn(), lines };
  } finally {
    if (original === undefined) delete process.stdout._originalStdoutWrite;
    else process.stdout._originalStdoutWrite = original;
  }
}

function foldRuntime() {
  return {
    sessionId: 'session-1',
    runtimeSessionEpoch: 'epoch-1',
    pendingSteers: new Map([['uuid-own', { steerId: 'attempt-own', steerUuid: 'uuid-own' }]]),
    settledSteerUuids: new Set(),
  };
}

function installControlledWriter() {
  const chunks = [];
  const stream = new EventEmitter();
  stream.write = (text, _encoding, callback) => {
    chunks.push(text);
    callback?.();
    return true;
  };
  let buffered = 0;
  const writer = new DaemonOutputWriter(stream, {
    write: stream.write,
    getWritableLength: () => buffered,
  });
  const original = process.stdout._safeWriteLine;
  process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
  return {
    chunks,
    setBuffered: (bytes) => { buffered = bytes; },
    restore: () => {
      resetProcessEventQueueForTests();
      writer.close();
      if (original === undefined) delete process.stdout._safeWriteLine;
      else process.stdout._safeWriteLine = original;
    },
  };
}

function installQueueFullSink() {
  const captured = [];
  let accepting = false;
  const original = process.stdout._safeWriteLine;
  process.stdout._safeWriteLine = (obj) => {
    if (!accepting) return { accepted: false, reason: 'queue_full' };
    captured.push(obj);
    return { accepted: true, queued: false };
  };
  return {
    captured,
    accept: () => { accepting = true; },
    restore: () => {
      resetProcessEventQueueForTests();
      if (original === undefined) delete process.stdout._safeWriteLine;
      else process.stdout._safeWriteLine = original;
    },
  };
}

function fillProcessEventQueue() {
  for (let index = 0; index < 256; index += 1) {
    const result = deliverProcessEvent({ type: 'daemon', event: 'task_event', sessionId: 's', index });
    assert.equal(result.accepted, true);
  }
  assert.equal(getProcessEventQueueStats().pending, 256);
}

test('steer_result uses the control reserve when the normal budget is exhausted', () => {
  const fixture = installControlledWriter();
  const runtime = foldRuntime();
  try {
    fixture.setBuffered(64 * 1024 * 1024);
    assert.equal(tryFoldSteerFromCommandLifecycle(runtime, {
      type: 'command_lifecycle', command_uuid: 'uuid-own', state: 'completed',
    }), true);
    assert.equal(fixture.chunks.length, 1, 'a small terminal receipt fits the control reserve');
    assert.equal(JSON.parse(fixture.chunks[0]).event, 'steer_result');
    assert.equal(runtime.pendingSteers.has('uuid-own'), false);
    assert.equal(runtime.settledSteerUuids.has('uuid-own'), true);
  } finally {
    fixture.restore();
  }
});

test('steer_result survives control-budget exhaustion and drain without duplicate delivery', async () => {
  const fixture = installControlledWriter();
  const runtime = foldRuntime();
  try {
    fixture.setBuffered(65 * 1024 * 1024);
    assert.equal(tryFoldSteerFromCommandLifecycle(runtime, {
      type: 'command_lifecycle', command_uuid: 'uuid-own', state: 'completed',
    }), true);
    assert.equal(fixture.chunks.length, 0, 'the receipt is deferred while both budgets are full');
    assert.equal(runtime.pendingSteers.has('uuid-own'), true, 'internal state waits for delivery');
    assert.equal(runtime.settledSteerUuids.has('uuid-own'), false);

    assert.equal(tryFoldSteerFromCommandLifecycle(runtime, {
      type: 'command_lifecycle', command_uuid: 'uuid-own', state: 'completed',
    }), true, 'repeated lifecycle frames are still recognized as steer frames');
    assert.equal(fixture.chunks.length, 0, 'the repeated frame does not enqueue a duplicate');

    fixture.setBuffered(0);
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.chunks.length, 1, 'drain delivers the deferred receipt exactly once');
    const payload = JSON.parse(fixture.chunks[0]);
    assert.equal(payload.type, 'daemon');
    assert.equal(payload.event, 'steer_result');
    assert.equal(payload.id, undefined, 'process-level identity must stay independent of activeRequestId');
    assert.equal(payload.steerUuid, 'uuid-own');
    assert.equal(payload.runtimeSessionEpoch, 'epoch-1');
    assert.equal(runtime.pendingSteers.has('uuid-own'), false);
    assert.equal(runtime.settledSteerUuids.has('uuid-own'), true);

    assert.equal(tryFoldSteerFromCommandLifecycle(runtime, {
      type: 'command_lifecycle', command_uuid: 'uuid-own', state: 'completed',
    }), true);
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.chunks.length, 1, 'a lifecycle event repeated after delivery emits nothing');
  } finally {
    fixture.restore();
  }
});

test('a folded steer receipt rejected by a full queue is preserved and retried', async () => {
  resetProcessEventQueueForTests();
  const sink = installQueueFullSink();
  const runtime = foldRuntime();
  try {
    fillProcessEventQueue();
    assert.equal(tryFoldSteerFromCommandLifecycle(runtime, {
      type: 'command_lifecycle', command_uuid: 'uuid-own', state: 'completed',
    }), true);
    assert.equal(runtime.pendingSteers.has('uuid-own'), true, 'the pending entry keeps the terminal fact');
    assert.equal(runtime.pendingSteers.get('uuid-own').terminalReceipt?.status, 'folded');
    assert.equal(runtime.settledSteerUuids.has('uuid-own'), false);

    sink.accept();
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settleResidualPendingSteers(runtime, 'cancel_refused_disposed'), false,
      'a confirmed fold does not require disposal');
    const receipts = sink.captured.filter(event => event.event === 'steer_result');
    assert.equal(receipts.length, 1, 'the original folded receipt is delivered once');
    assert.equal(receipts[0].status, 'folded');
    assert.equal(receipts[0].reason, undefined);
    assert.equal(receipts[0].steerUuid, 'uuid-own');
    assert.equal(receipts[0].steerId, 'attempt-own');
    assert.equal(runtime.pendingSteers.has('uuid-own'), false);
    assert.equal(runtime.settledSteerUuids.has('uuid-own'), true);

    assert.equal(settleResidualPendingSteers(runtime, 'cancel_refused_disposed'), false);
    assert.equal(sink.captured.filter(event => event.event === 'steer_result').length, 1,
      'later sweeps do not emit a duplicate receipt');
  } finally {
    sink.restore();
  }
});

test('a folded pending steer is not cancelled on result or downgraded on abort', async () => {
  resetProcessEventQueueForTests();
  const sink = installQueueFullSink();
  const runtime = foldRuntime();
  const cancelCalls = [];
  runtime.query = { cancelAsyncMessage: async (uuid) => { cancelCalls.push(uuid); return true; } };
  try {
    fillProcessEventQueue();
    assert.equal(tryFoldSteerFromCommandLifecycle(runtime, {
      type: 'command_lifecycle', command_uuid: 'uuid-own', state: 'completed',
    }), true);
    sink.accept();
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));

    const outcome = await settleSteersOnResult(runtime, { type: 'result' });
    assert.deepEqual(cancelCalls, [], 'a confirmed folded steer is never cancelled');
    assert.equal(outcome.needsDispose, false);
    const folded = sink.captured.filter(event => event.event === 'steer_result');
    assert.equal(folded.length, 1);
    assert.equal(folded[0].status, 'folded');

    // A second steer folded under backpressure that receives no delivery
    // opportunity must still stay folded when the runtime aborts.
    const abortRuntime = foldRuntime();
    abortRuntime.pendingSteers = new Map([
      ['uuid-own', { steerId: 'attempt-own', steerUuid: 'uuid-own' }],
    ]);
    resetProcessEventQueueForTests();
    const abortSink = installQueueFullSink();
    try {
      fillProcessEventQueue();
      assert.equal(tryFoldSteerFromCommandLifecycle(abortRuntime, {
        type: 'command_lifecycle', command_uuid: 'uuid-own', state: 'completed',
      }), true);
      abortSink.accept();
      process.stdout.emit('drain');
      await new Promise(resolve => setImmediate(resolve));
      dumpPendingSteersAsUndeliveredOnAbort(abortRuntime);
      const abortReceipts = abortSink.captured.filter(event => event.event === 'steer_result');
      assert.equal(abortReceipts.length, 1);
      assert.equal(abortReceipts[0].status, 'folded');
      assert.equal(abortReceipts[0].reason, undefined);
    } finally {
      abortSink.restore();
    }
  } finally {
    sink.restore();
  }
});

test('fold matches only the owned source_uuid; same text with a different uuid does not fold', () => {
  const runtime = foldRuntime();

  const sameTextDifferentUuid = captureStdout(() => tryFoldSteerFromAttachment(
    runtime,
    foldMessage('uuid-foreign')
  ));
  assert.equal(sameTextDifferentUuid.value, false, 'a foreign source_uuid must not fold');
  assert.equal(sameTextDifferentUuid.lines.length, 0, 'no receipt for a foreign uuid');
  assert.equal(runtime.pendingSteers.size, 1, 'pending steer stays pending');

  const own = captureStdout(() => tryFoldSteerFromAttachment(
    runtime,
    foldMessage('uuid-own', { attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'totally different text', source_uuid: 'uuid-own' } })
  ));
  assert.equal(own.value, true, 'owned source_uuid folds on uuid alone');
  assert.equal(runtime.pendingSteers.size, 0, 'pending steer removed after fold');
  assert.equal(runtime.settledSteerUuids.has('uuid-own'), true, 'uuid marked settled');

  const again = captureStdout(() => tryFoldSteerFromAttachment(runtime, foldMessage('uuid-own')));
  assert.equal(again.value, true, 'a repeated attachment is still a steer, not a transcript row');
  assert.equal(again.lines.length, 0);
});

test('steer_result is written as a process-level daemon event with no request id', () => {
  const runtime = foldRuntime();
  const { lines } = captureStdout(() => tryFoldSteerFromAttachment(
    runtime,
    foldMessage('uuid-own', { uuid: 'row-uuid-xyz' })
  ));

  assert.equal(lines.length, 1, 'exactly one event');
  const payload = JSON.parse(lines[0].trim());
  assert.equal(payload.type, 'daemon');
  assert.equal(payload.event, 'steer_result');
  assert.equal(payload.id, undefined, 'must not carry activeRequestId');
  assert.equal(payload.sessionId, 'session-1');
  assert.equal(payload.runtimeSessionEpoch, 'epoch-1');
  assert.equal(payload.steerId, 'attempt-own', 'steerId is echoed verbatim');
  assert.equal(payload.steerUuid, 'uuid-own');
  assert.equal(payload.rowUuid, 'row-uuid-xyz');
  assert.equal(payload.status, 'folded');
  assert.equal(payload.atResult, false);
});

test('commandMode !== prompt never folds', () => {
  for (const mode of ['task-notification', 'user-prompt', undefined]) {
    const runtime = foldRuntime();
    const attachment = { type: 'queued_command', commandMode: mode, source_uuid: 'uuid-own' };
    const { value, lines } = captureStdout(() => tryFoldSteerFromAttachment(
      runtime,
      foldMessage('uuid-own', { attachment })
    ));
    assert.equal(value, false, `commandMode=${String(mode)} must not fold`);
    assert.equal(lines.length, 0);
    assert.equal(runtime.pendingSteers.size, 1);
  }
});

test('non-attachment and non-string source_uuid are ignored', () => {
  const runtime = foldRuntime();
  for (const msg of [
    { type: 'user', message: { content: 'use the other file' } },
    foldMessage('uuid-own', { attachment: { type: 'queued_command', commandMode: 'prompt' } }),
    foldMessage('uuid-own', { attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: 42 } }),
  ]) {
    const { value, lines } = captureStdout(() => tryFoldSteerFromAttachment(runtime, msg));
    assert.equal(value, false);
    assert.equal(lines.length, 0);
  }
  assert.equal(runtime.pendingSteers.size, 1);
});

// ============================================================================
// D5b — command_lifecycle fold recognition (mid-turn absorption)
// ============================================================================

function lifecycleMessage(state, commandUuid) {
  return { type: 'command_lifecycle', state, command_uuid: commandUuid };
}

for (const type of ['assistant', 'stream_event']) {
  test(`a foreground ${type} confirms consumed steers without swallowing the reply`, () => {
    const runtime = foldRuntime();
    const reply = { type, user_message_uuids: ['prompt', 'uuid-own'] };
    const { lines } = captureStdout(() => {
      observeSteer(runtime, { ...reply, parent_tool_use_id: 'subagent' }, true);
      observeSteer(runtime, { ...reply, origin: { kind: 'task-notification' } }, true);
      assert.equal(runtime.pendingSteers.size, 1);
      assert.equal(observeSteer(runtime, reply, true), false);
      observeSteer(runtime, lifecycleMessage('cancelled', 'uuid-own'), true);
    });
    assert.deepEqual(lines.map(line => JSON.parse(line).status), ['folded']);
    assert.equal(JSON.parse(lines[0]).atResult, false);
  });
}

test('command_lifecycle started folds a pending steer without waiting for the result', () => {
  const runtime = foldRuntime();
  const { value, lines } = captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('started', 'uuid-own'),
  ));

  assert.equal(value, true, 'started confirms absorption');
  assert.equal(runtime.pendingSteers.size, 0, 'pending steer removed after fold');
  assert.equal(runtime.settledSteerUuids.has('uuid-own'), true, 'uuid marked settled');
  assert.equal(lines.length, 1, 'exactly one receipt');
  const payload = JSON.parse(lines[0].trim());
  assert.equal(payload.type, 'daemon');
  assert.equal(payload.event, 'steer_result');
  assert.equal(payload.id, undefined, 'must not carry activeRequestId');
  assert.equal(payload.sessionId, 'session-1');
  assert.equal(payload.runtimeSessionEpoch, 'epoch-1');
  assert.equal(payload.steerId, 'attempt-own');
  assert.equal(payload.steerUuid, 'uuid-own');
  assert.equal(payload.status, 'folded');
  assert.equal(payload.atResult, false);
});

test('command_lifecycle queued and non-matching frames do not fold', () => {
  const runtime = foldRuntime();
  const queued = captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('queued', 'uuid-own'),
  ));
  assert.equal(queued.value, true, 'the queued frame belongs to our steer command and is consumed');
  assert.equal(queued.lines.length, 0, 'queued is not a delivery confirmation');
  assert.equal(runtime.pendingSteers.size, 1);
  assert.equal(runtime.settledSteerUuids.size, 0);

  for (const msg of [
    lifecycleMessage('started', 'uuid-foreign'),
    lifecycleMessage('completed', 'uuid-foreign'),
    { type: 'command_lifecycle', state: 'started' },
    { type: 'assistant', message: { content: [] } },
    null,
  ]) {
    const { value, lines } = captureStdout(() => tryFoldSteerFromCommandLifecycle(runtime, msg));
    assert.equal(value, false, `must not consume or fold: ${JSON.stringify(msg)}`);
    assert.equal(lines.length, 0);
  }
  assert.equal(runtime.pendingSteers.size, 1);
});

test('command_lifecycle completed alone folds a pending steer', () => {
  const runtime = foldRuntime();
  const { value, lines } = captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('completed', 'uuid-own'),
  ));

  assert.equal(value, true, 'completed still proves the command was consumed');
  assert.equal(runtime.pendingSteers.size, 0);
  assert.equal(runtime.settledSteerUuids.has('uuid-own'), true);
  assert.equal(lines.length, 1);
  const payload = JSON.parse(lines[0].trim());
  assert.equal(payload.status, 'folded');
  assert.equal(payload.atResult, false);
});

test('command_lifecycle folds once; later completed and result settlement are no-ops', async () => {
  const runtime = foldRuntime();
  const started = captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('started', 'uuid-own'),
  ));
  assert.equal(started.value, true);
  assert.equal(started.lines.length, 1);

  const completed = captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('completed', 'uuid-own'),
  ));
  assert.equal(completed.value, true, 'the settled command frame is consumed');
  assert.equal(completed.lines.length, 0, 'completed must not emit a second receipt');

  const { events } = await captureEventsAsync(() => settleSteersOnResult(runtime, {
    type: 'result', user_message_uuids: ['uuid-own'],
  }));
  assert.equal(events.length, 0, 'the result must not settle an already folded steer again');
  assert.equal(runtime.pendingSteers.size, 0);
});

for (const state of ['started', 'completed', 'refused']) {
  test(`an anonymous ${state} receipt waits for session publication and survives an unlisted result`, async () => {
    const runtime = foldRuntime();
    runtime.sessionId = null;
    runtime.turnSink = { resultQueued: false };
    runtime.query = { cancelAsyncMessage: async () => false };
    const { value, lines } = captureStdout(() => tryFoldSteerFromCommandLifecycle(
      runtime, lifecycleMessage(state, 'uuid-own'),
    ));
    assert.equal(value, true);
    assert.equal(lines.length, 0, 'Java cannot route receipts before the session ID');
    try {
      const { events } = await captureEventsAsync(async () => {
        registerRuntimeSession(runtime, 'new-session', {});
        await settleSteersOnResult(runtime, { type: 'result' });
        registerRuntimeSession(runtime, 'new-session', {});
      });
      assert.equal(events.length, 1);
      assert.equal(events[0].sessionId, 'new-session');
      assert.equal(events[0].steerId, 'attempt-own');
      assert.equal(events[0].status, state === 'refused' ? 'undelivered' : 'folded');
      assert.equal(runtime.followUpSteers.size, 0, 'a known outcome must not delay the next send');
    } finally {
      resetRegistryState();
    }
  });
}

test('command_lifecycle cancelled settles a pending steer as undelivered', () => {
  const runtime = foldRuntime();
  const { value, lines } = captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('cancelled', 'uuid-own'),
  ));

  assert.equal(value, true, 'the cancelled frame is consumed');
  assert.equal(runtime.pendingSteers.size, 0, 'cancelled steer leaves pending');
  assert.equal(runtime.settledSteerUuids.has('uuid-own'), true, 'uuid marked settled');
  assert.equal(lines.length, 1, 'exactly one terminal receipt');
  const payload = JSON.parse(lines[0].trim());
  assert.equal(payload.event, 'steer_result');
  assert.equal(payload.steerId, 'attempt-own');
  assert.equal(payload.steerUuid, 'uuid-own');
  assert.equal(payload.status, 'undelivered');
  assert.equal(payload.reason, 'cancelled');

  const completed = captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('completed', 'uuid-own'),
  ));
  assert.equal(completed.value, true, 'later frames for the settled uuid are consumed');
  assert.equal(completed.lines.length, 0, 'settled uuid is not reported twice');
});

test('command_lifecycle cancelled after a fold emits no undelivered receipt', () => {
  const runtime = foldRuntime();
  captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('started', 'uuid-own'),
  ));
  const cancelled = captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('cancelled', 'uuid-own'),
  ));
  assert.equal(cancelled.value, true);
  assert.equal(cancelled.lines.length, 0, 'a folded steer is never downgraded to undelivered');
  assert.equal(runtime.pendingSteers.size, 0);
});

test('command_lifecycle discarded and refused settle pending steers with their state as reason', () => {
  for (const state of ['discarded', 'refused']) {
    const runtime = foldRuntime();
    const { value, lines } = captureStdout(() => tryFoldSteerFromCommandLifecycle(
      runtime,
      lifecycleMessage(state, 'uuid-own'),
    ));

    assert.equal(value, true, `${state} frame is consumed`);
    assert.equal(runtime.pendingSteers.size, 0, `${state} steer leaves pending`);
    assert.equal(runtime.settledSteerUuids.has('uuid-own'), true);
    assert.equal(lines.length, 1, `${state} emits one terminal receipt`);
    const payload = JSON.parse(lines[0].trim());
    assert.equal(payload.status, 'undelivered');
    assert.equal(payload.reason, state);
  }
});

test('a discarded frame queued before EOF still settles the steer after the reader closes', async () => {
  const runtime = foldRuntime();
  runtime.closed = true;
  const { events, value } = await captureEventsAsync(() => {
    tryFoldSteerFromCommandLifecycle(runtime, lifecycleMessage('discarded', 'uuid-own'));
    return settleSteersOnResult(runtime, { type: 'result' });
  });
  assert.equal(value.deferredToAbort, false);
  assert.deepEqual(events.map(e => e.reason), ['discarded']);
});

test('command_lifecycle cancelled during Stop defers to the abort settlement', () => {
  const runtime = foldRuntime();
  runtime.abortRequested = true;
  const { value, lines } = captureStdout(() => tryFoldSteerFromCommandLifecycle(
    runtime,
    lifecycleMessage('cancelled', 'uuid-own'),
  ));
  assert.equal(value, true, 'the frame is consumed');
  assert.equal(lines.length, 0, 'Stop owns the aborted receipt');
  assert.equal(runtime.pendingSteers.size, 1, 'pending stays for the abort sweep');
  assert.equal(runtime.settledSteerUuids.size, 0);
});

for (const state of ['cancelled', 'discarded', 'refused']) {
  test(`inter-turn command_lifecycle ${state} settles a reserved follow-up as undelivered`, () => {
    const runtime = {
      sessionId: 'session-1',
      runtimeSessionEpoch: 'epoch-1',
      pendingSteers: new Map(),
      followUpSteers: new Map([['uuid-b', { steerId: 'attempt-b', steerUuid: 'uuid-b', reservedAt: 1 }]]),
      settledSteerUuids: new Set(),
    };
    const { value, lines } = captureStdout(() => observeInterTurnSteer(
      runtime,
      lifecycleMessage(state, 'uuid-b'),
    ));

    assert.equal(value, false, 'the frame still flows through the inter-turn consumer');
    assert.equal(runtime.followUpSteers.size, 0, 'reservation is released');
    assert.equal(runtime.settledSteerUuids.has('uuid-b'), true);
    assert.equal(lines.length, 1);
    const payload = JSON.parse(lines[0].trim());
    assert.equal(payload.status, 'undelivered');
    assert.equal(payload.reason, state);
    assert.equal(payload.steerId, 'attempt-b');
  });
}

test('inter-turn cancellation of a started follow-up keeps its result reservation', () => {
  const runtime = {
    sessionId: 'session-1',
    runtimeSessionEpoch: 'epoch-1',
    pendingSteers: new Map(),
    followUpSteers: new Map([['uuid-b', { steerId: 'attempt-b', steerUuid: 'uuid-b', started: true }]]),
    settledSteerUuids: new Set(['uuid-b']),
  };
  const { value, lines } = captureStdout(() => observeInterTurnSteer(
    runtime,
    lifecycleMessage('cancelled', 'uuid-b'),
  ));

  assert.equal(value, false);
  assert.equal(lines.length, 0, 'a started follow-up is not downgraded to undelivered');
  assert.equal(runtime.followUpSteers.has('uuid-b'), true, 'the reservation still owns its result');
});

// ============================================================================
// D7 — settleSteersOnResult: cancel boolean, no requeue, atResult fold, Stop race
// ============================================================================

async function captureEventsAsync(fn) {
  const lines = [];
  const original = process.stdout._originalStdoutWrite;
  process.stdout._originalStdoutWrite = function (chunk) { lines.push(String(chunk)); };
  try {
    const value = await fn();
    return { value, events: lines.map(line => JSON.parse(line.trim())) };
  } finally {
    if (original === undefined) delete process.stdout._originalStdoutWrite;
    else process.stdout._originalStdoutWrite = original;
  }
}

function resultRuntime({ cancelImpl, extra = {} } = {}) {
  const calls = [];
  return {
    calls,
    runtime: {
      sessionId: 'session-1',
      runtimeSessionEpoch: 'epoch-1',
      closed: false,
      abortRequested: false,
      pendingSteers: new Map([
        ['uuid-a', { steerId: 'attempt-a', steerUuid: 'uuid-a', prompt: 'steer A' }],
        ['uuid-b', { steerId: 'attempt-b', steerUuid: 'uuid-b', prompt: 'steer B' }],
      ]),
      settledSteerUuids: new Set(),
      query: {
        cancelAsyncMessage: async (uuid) => {
          calls.push(uuid);
          return cancelImpl ? cancelImpl(uuid) : true;
        },
      },
      ...extra,
    },
  };
}

test('D7: cancel returns true -> one undelivered/cancelled, no requeue signal', async () => {
  const { runtime, calls } = resultRuntime({ cancelImpl: async () => true });
  const { value, events } = await captureEventsAsync(() => settleSteersOnResult(runtime, null));

  assert.equal(value.needsDispose, false);
  assert.equal(value.deferredToAbort, false);
  assert.equal(calls.length, 2, 'each pending steer is cancelled once');
  const undelivered = events.filter(e => e.event === 'steer_result' && e.status === 'undelivered');
  assert.equal(undelivered.length, 2, 'exactly one undelivered per steer');
  assert.ok(undelivered.every(e => e.reason === 'cancelled'));
  assert.ok(undelivered.every(e => e.type === 'daemon'), 'all receipts are process-level');
  assert.ok(undelivered.every(e => e.id === undefined), 'no request id on any receipt');
  assert.ok(events.every(e => e.status !== 'folded'), 'no folded emitted on the undelivered path');
  assert.ok(events.every(e => e.event !== 'requeue' && e.status !== 'requeued'), 'no requeue signal');
  assert.equal(runtime.pendingSteers.size, 0, 'pending cleared after settlement');
  assert.equal(runtime.settledSteerUuids.size, 2);
});

test('B2: a steer uuid listed in result.user_message_uuids is folded into THIS turn', async () => {
  // The result frame is authoritative evidence the CLI inserted it: no cancel
  // call is needed and the badge must say "inserted into this turn".
  const { runtime, calls } = resultRuntime({ cancelImpl: async () => false });
  const { events } = await captureEventsAsync(() => settleSteersOnResult(
    runtime,
    { type: 'result', user_message_uuids: ['uuid-a'] }
  ));

  assert.equal(calls.length, 1, 'only the unlisted steer is cancelled');
  assert.equal(calls[0], 'uuid-b');
  const folded = events.filter(e => e.event === 'steer_result' && e.status === 'folded');
  assert.deepEqual(folded.map(event => event.steerUuid), ['uuid-a']);
  assert.deepEqual([...runtime.followUpSteers.keys()], ['uuid-b']);
});

test('a foreground result confirms every listed steer before awaiting cancellation of another', async () => {
  const { runtime, calls } = resultRuntime({ cancelImpl: async () => {
    observeInterTurnSteer(runtime, lifecycleMessage('cancelled', 'uuid-b'));
    return true;
  } });
  const { events } = await captureEventsAsync(() => settleSteersOnResult(
    runtime, { type: 'result', user_message_uuids: ['uuid-b'] },
  ));
  assert.deepEqual(calls, ['uuid-a']);
  assert.deepEqual(events.map(e => [e.steerUuid, e.status]), [
    ['uuid-b', 'folded'], ['uuid-a', 'undelivered'],
  ]);
});

test('a foreground result queued before EOF still confirms a listed steer', async () => {
  const { runtime, calls } = resultRuntime({ extra: { closed: true } });
  const { events, value } = await captureEventsAsync(() => settleSteersOnResult(
    runtime, { type: 'result', user_message_uuids: ['uuid-a', 'uuid-b'] },
  ));
  assert.equal(value.deferredToAbort, false);
  assert.deepEqual(events.map(e => e.status), ['folded', 'folded']);
  assert.deepEqual(calls, []);
});

for (const count of [0, 1, undefined]) {
  test(`refused cancellation with queued_turn_count=${count} requires UUID evidence`, async () => {
    const { runtime } = resultRuntime({ cancelImpl: async () => false });
    const { value, events } = await captureEventsAsync(() => settleSteersOnResult(
      runtime, { type: 'result', queued_turn_count: count }
    ));
    assert.equal(value.needsDispose, false);
    assert.deepEqual(events, []);
    assert.equal(runtime.pendingSteers.size, 0);
    assert.deepEqual([...runtime.followUpSteers.keys()], ['uuid-a', 'uuid-b']);
    // The gate needs to know how long an unstarted reservation has waited.
    assert.equal(typeof runtime.followUpSteers.get('uuid-a').reservedAt, 'number');
    assert.notEqual(runtime.followUpSteers.get('uuid-a').started, true);

    const receipts = await captureEventsAsync(() => {
      observeInterTurnSteer(runtime, { type: 'command_lifecycle', state: 'started', command_uuid: 'uuid-a' });
      assert.equal(runtime.followUpSteers.get('uuid-a').started, true);
      observeInterTurnSteer(runtime, { type: 'result', user_message_uuid: 'unrelated' });
      assert.equal(runtime.followUpSteers.size, 2);
      observeInterTurnSteer(runtime, { type: 'result', user_message_uuids: ['uuid-a', 'uuid-b'] });
    });
    assert.deepEqual(receipts.events.map(e => [e.steerUuid, e.reason]), [
      ['uuid-a', 'deferred_to_next_turn'], ['uuid-b', 'deferred_to_next_turn'],
    ]);
    assert.equal(runtime.followUpSteers.size, 0);
  });
}

test('a follow-up that finishes during cancellation cannot re-arm the next send gate', async () => {
  const { runtime } = resultRuntime({ cancelImpl: async uuid => {
    observeInterTurnSteer(runtime, { type: 'command_lifecycle', state: 'started', command_uuid: uuid });
    observeInterTurnSteer(runtime, { type: 'result', user_message_uuid: uuid });
    return false;
  } });
  const { events } = await captureEventsAsync(() => settleSteersOnResult(runtime, { type: 'result' }));
  assert.deepEqual(events.map(e => e.reason), ['deferred_to_next_turn', 'deferred_to_next_turn']);
  assert.equal(runtime.followUpSteers.size, 0);
});

test('C7: a cancel that never answers times out into the unknown path', async () => {
  // A hanging cancel must not wedge the turn past the stall watchdog.
  const { runtime } = resultRuntime({
    cancelImpl: () => new Promise(() => {}),
  });
  const { value, events } = await captureEventsAsync(() => settleSteersOnResult(runtime, null));

  assert.equal(value.deferredToAbort, false);
  assert.equal(events.filter(e => e.event === 'steer_result').length, 0,
    'a timed-out cancel must not produce a receipt');
  assert.equal(runtime.pendingSteers.size, 2, 'pending stays for a later authoritative receipt');
});

test('R-2: a thrown cancel leaves delivery unknown — no folded/success receipt and no resend', async () => {
  // A transport error is not evidence either way. The old code set
  // cancelled=false and folded the steer, showing "Inserted into this turn"
  // for a message that may never have been delivered. Keep it unsettled so a
  // later authoritative receipt (or abort) is the only thing that settles it.
  const { runtime } = resultRuntime({ cancelImpl: async () => { throw new Error('cancel failed'); } });
  const { value, events } = await captureEventsAsync(() => settleSteersOnResult(runtime, null));

  assert.equal(value.needsDispose, false);
  assert.equal(value.deferredToAbort, false);
  assert.equal(events.filter(e => e.event === 'steer_result').length, 0,
    'a thrown cancel must not emit any terminal receipt');
  assert.equal(events.filter(e => e.status === 'folded').length, 0,
    'no success/folded badge from a transport error');
  assert.equal(events.filter(e => e.status === 'undelivered').length, 0,
    'no undelivered badge either — delivery is unknown');
  assert.ok(events.every(e => e.event !== 'requeue' && e.status !== 'requeued'), 'no automatic resend');
  assert.equal(runtime.pendingSteers.size, 2, 'pending stays for a later authoritative receipt');
  assert.equal(runtime.settledSteerUuids.size, 0, 'nothing settled');
});

test('R-2: missing cancelAsyncMessage leaves delivery unknown, no success badge', async () => {
  // No cancel control means there is no evidence the CLI took the steer; it
  // must not be reported as folded just like a thrown cancel.
  const { runtime } = resultRuntime({ extra: { query: {} } });
  const { value, events } = await captureEventsAsync(() => settleSteersOnResult(runtime, null));
  assert.equal(value.needsDispose, false);
  assert.equal(events.filter(e => e.event === 'steer_result').length, 0,
    'no receipt without evidence tied to the message id');
  assert.equal(runtime.pendingSteers.size, 2, 'pending stays unsettled');
});

test('D7: no pending steers -> no events, no dispose', async () => {
  const { runtime } = resultRuntime();
  runtime.pendingSteers.clear();
  const { value, events } = await captureEventsAsync(() => settleSteersOnResult(runtime, null));
  assert.deepEqual(value, { needsDispose: false, deferredToAbort: false });
  assert.equal(events.length, 0);
});

test('D7: Stop during the cancel loop defers to abort and emits nothing further', async () => {
  const { runtime } = resultRuntime({
    cancelImpl: async () => {
      // Stop lands inside the await; no further status may be emitted.
      runtime.abortRequested = true;
      return true;
    },
  });
  const { value, events } = await captureEventsAsync(() => settleSteersOnResult(runtime, null));

  assert.equal(value.deferredToAbort, true);
  assert.equal(events.length, 0, 'abort owns settlement; no undelivered from result path');
  assert.equal(runtime.pendingSteers.size, 2, 'pending left for the abort path');
  assert.equal(runtime.settledSteerUuids.size, 0, 'nothing settled by result path');
});

test('D7: result.user_message_uuid is the turn-trigger uuid, never a steer fold', async () => {
  // SDK: result.user_message_uuid is the submitMessage uuid that triggered the
  // turn; a steer is injected via inputStream and never triggers a turn. So a
  // steer uuid can never match it — leftover pending is settled as undelivered.
  const { runtime } = resultRuntime({ cancelImpl: async () => true });
  const { value, events } = await captureEventsAsync(() => settleSteersOnResult(
    runtime,
    { type: 'result', user_message_uuid: 'uuid-a' }
  ));

  assert.equal(events.filter(e => e.status === 'folded').length, 0,
    'no atResult fold is emitted from user_message_uuid');
  const undelivered = events.filter(e => e.status === 'undelivered');
  assert.equal(undelivered.length, 2, 'both leftover steers settle as undelivered');
  assert.equal(value.needsDispose, false);
  assert.equal(runtime.pendingSteers.size, 0);
});

test('D7: a closed runtime with no pending steers is a no-op (non-steer turns unaffected)', async () => {
  // A session switch / resetRuntime closes the runtime while a turn is in
  // flight; a zero-steer turn's result must NOT become 'Turn aborted'.
  const runtime = {
    sessionId: 'session-1', runtimeSessionEpoch: 'epoch-1', closed: true,
  };
  const { value, events } = await captureEventsAsync(() => settleSteersOnResult(runtime, { type: 'result', is_error: false }));
  assert.deepEqual(value, { needsDispose: false, deferredToAbort: false });
  assert.equal(events.length, 0);
});

// ============================================================================
// D10 — abort settlement via the shared settledSteerUuids set
// ============================================================================

function abortRuntime() {
  return {
    sessionId: 'session-1',
    runtimeSessionEpoch: 'epoch-1',
    pendingSteers: new Map([
      ['uuid-a', { steerId: 'attempt-a', steerUuid: 'uuid-a' }],
      ['uuid-b', { steerId: 'attempt-b', steerUuid: 'uuid-b' }],
    ]),
    settledSteerUuids: new Set(),
  };
}

test('D10: two pending steers each get one undelivered/aborted', () => {
  const runtime = abortRuntime();
  const { lines } = captureStdout(() => dumpPendingSteersAsUndeliveredOnAbort(runtime));

  const undelivered = lines.map(line => JSON.parse(line.trim()));
  assert.equal(undelivered.length, 2);
  assert.deepEqual(undelivered.map(e => e.steerUuid).sort(), ['uuid-a', 'uuid-b']);
  assert.ok(undelivered.every(e => e.event === 'steer_result' && e.status === 'undelivered' && e.reason === 'aborted'));
  assert.ok(undelivered.every(e => e.type === 'daemon' && e.id === undefined), 'process-level, no request id');
  assert.deepEqual(undelivered.map(e => e.steerId).sort(), ['attempt-a', 'attempt-b'], 'steerId echoed verbatim');
  assert.equal(runtime.pendingSteers.size, 0, 'pending drained after abort');
  assert.equal(runtime.settledSteerUuids.size, 2);
});

test('D10: repeated abort calls do not re-emit', () => {
  const runtime = abortRuntime();
  const first = captureStdout(() => dumpPendingSteersAsUndeliveredOnAbort(runtime));
  const second = captureStdout(() => dumpPendingSteersAsUndeliveredOnAbort(runtime));

  assert.equal(first.lines.length, 2);
  assert.equal(second.lines.length, 0, 'a second abort must emit nothing');
});

test('D10: a steer already folded/settled by D5 is not emitted on abort', () => {
  const runtime = abortRuntime();
  // Simulate D5 having folded uuid-a earlier: it is settled and no longer pending.
  runtime.settledSteerUuids.add('uuid-a');
  runtime.pendingSteers.delete('uuid-a');

  const { lines } = captureStdout(() => dumpPendingSteersAsUndeliveredOnAbort(runtime));
  const events = lines.map(line => JSON.parse(line.trim()));
  assert.equal(events.length, 1);
  assert.equal(events[0].steerUuid, 'uuid-b');
  assert.equal(events[0].reason, 'aborted');
});

test('D10: a pending steer already in settledSteerUuids is skipped', () => {
  const runtime = abortRuntime();
  // Racing case: result path settled uuid-a but the pending entry survived.
  runtime.settledSteerUuids.add('uuid-a');

  const { lines } = captureStdout(() => dumpPendingSteersAsUndeliveredOnAbort(runtime));
  const events = lines.map(line => JSON.parse(line.trim()));
  assert.equal(events.length, 1, 'exactly one terminal per uuid');
  assert.equal(events[0].steerUuid, 'uuid-b');
});

test('D10: null runtime is a no-op', () => {
  const { lines } = captureStdout(() => dumpPendingSteersAsUndeliveredOnAbort(null));
  assert.equal(lines.length, 0);
});

