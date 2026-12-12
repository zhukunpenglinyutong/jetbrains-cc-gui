import './testing/cli-login-home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { __testing, sendMessagePersistent } from './persistent-query-service.js';
import { createScriptedQuery, settleReader } from './testing/scripted-query.js';

const STALL_ENV = 'CC_GUI_CLAUDE_STALL_TIMEOUT_MS';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createRuntime() {
  return {
    closed: false,
    abortRequested: false,
    sessionId: null,
    runtimeSessionEpoch: null,
    activeTurnCount: 0,
    inputStream: { enqueue() {}, done() {} },
    query: { close() {} },
  };
}

function startTurn(runtime) {
  const turn = __testing.executeTurn(runtime, {
    requestedSessionId: null,
    runtimeSessionEpoch: null,
    options: { cwd: '/tmp' },
    permissionMode: 'default',
    streamingEnabled: false,
    userMessage: { type: 'user', message: { role: 'user', content: 'hi' } },
  });
  turn.catch(() => {});
  return turn;
}

async function sinkOf(runtime) {
  while (!runtime.turnSink) {
    await sleep(0);
  }
  return runtime.turnSink;
}

const resultMessage = { type: 'result', subtype: 'success', is_error: false, result: 'done' };

test('a stall that ends the turn settles a pending steer as undelivered and marks disposal', async () => {
  // A stall never reaches the result branch, so the steer has no cancel answer.
  // Without the finally-block sweep the webview row would sit in `steering`
  // until the TTL, so this pins that sweep at the real turn-end path.
  const { events } = await withStallTimeout(80, () => captureTurnOutput(async () => {
    const runtime = createRuntime();
    const turnMeta = { state: null };
    const turn = __testing.executeTurn(runtime, {
      requestedSessionId: null,
      runtimeSessionEpoch: null,
      options: { cwd: '/tmp' },
      permissionMode: 'default',
      streamingEnabled: false,
      userMessage: { type: 'user', message: { role: 'user', content: 'hi' } },
    }, turnMeta);
    turn.catch(() => {});
    await sinkOf(runtime);
    runtime.pendingSteers = new Map([
      ['steer-uuid-stall', { steerId: 'attempt-stall', steerUuid: 'steer-uuid-stall' }],
    ]);
    runtime.settledSteerUuids = new Set();

    await assert.rejects(turn, /stopped responding/i);
    assert.equal(turnMeta.needsDispose, true, 'an unsettled steer forces runtime disposal');
    assert.equal(runtime.pendingSteers.size, 0, 'no pending steer is left behind');
  }));

  const steerEvents = events.filter(e => e.event === 'steer_result');
  assert.equal(steerEvents.length, 1, 'the stalled steer gets exactly one terminal receipt');
  assert.equal(steerEvents[0].steerUuid, 'steer-uuid-stall');
  assert.equal(steerEvents[0].status, 'undelivered');
  assert.equal(steerEvents[0].reason, 'cancel_refused_disposed');
});

// ============================================================================
// D8 — result branch settles pending steers before success/error terminals
// ============================================================================

function captureTurnOutput(fn) {
  const logLines = [];
  const events = [];
  const originalLog = console.log;
  const originalWrite = process.stdout._originalStdoutWrite;
  console.log = (...args) => { logLines.push(args); };
  process.stdout._originalStdoutWrite = (str) => {
    try { events.push(JSON.parse(str)); } catch (_) { /* ignore non-JSON */ }
    return true;
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.log = originalLog;
      if (originalWrite === undefined) delete process.stdout._originalStdoutWrite;
      else process.stdout._originalStdoutWrite = originalWrite;
    })
    .then((value) => ({ value, logLines, events }));
}

test('D8: an error result settles pending steers and throws the original error text unchanged', async () => {
  const { events } = await withStallTimeout(0, () => captureTurnOutput(async () => {
    const cancelCalls = [];
    const runtime = createRuntime();
    runtime.query.cancelAsyncMessage = async (uuid) => { cancelCalls.push(uuid); return true; };
    const turnMeta = { state: null };
    const turn = __testing.executeTurn(runtime, {
      requestedSessionId: null,
      runtimeSessionEpoch: null,
      options: { cwd: '/tmp' },
      permissionMode: 'default',
      streamingEnabled: false,
      userMessage: { type: 'user', message: { role: 'user', content: 'hi' } },
    }, turnMeta);
    turn.catch(() => {});
    const sink = await sinkOf(runtime);
    runtime.pendingSteers = new Map([
      ['steer-uuid-err', { steerId: 'attempt-err', steerUuid: 'steer-uuid-err', prompt: 'x' }],
    ]);
    runtime.settledSteerUuids = new Set();

    const errorResult = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['overloaded_error: upstream overloaded'] };
    sink.push(errorResult);

    let thrown = null;
    try { await turn; } catch (error) { thrown = error; }
    assert.ok(thrown, 'the error result must reject the turn');
    assert.equal(thrown.message, 'overloaded_error: upstream overloaded', 'error text from :496 must be unchanged');
    assert.deepEqual(cancelCalls, ['steer-uuid-err'], 'the pending steer must be settled on the error path');
    assert.equal(turnMeta.needsDispose, false);
  }));

  // The user-visible half of settlement: a cancelled steer must produce exactly
  // one terminal receipt so the webview row does not sit in `steering` forever.
  const steerEvents = events.filter(e => e.event === 'steer_result');
  assert.equal(steerEvents.length, 1, 'exactly one steer_result for the settled steer');
  assert.equal(steerEvents[0].steerUuid, 'steer-uuid-err');
  assert.equal(steerEvents[0].steerId, 'attempt-err');
  assert.equal(steerEvents[0].status, 'undelivered', 'a cancelled steer is undelivered, never folded');
  assert.equal(steerEvents[0].reason, 'cancelled');
});

test('D8: a success result with no pending steers has zero steer side effects', async () => {
  await withStallTimeout(0, async () => {
    let turnMeta;
    const { events } = await captureTurnOutput(async () => {
      const runtime = createRuntime();
      runtime.query.cancelAsyncMessage = async () => { throw new Error('must not be called with no pending steers'); };
      turnMeta = { state: null };
      const turn = __testing.executeTurn(runtime, {
        requestedSessionId: null,
        runtimeSessionEpoch: null,
        options: { cwd: '/tmp' },
        permissionMode: 'default',
        streamingEnabled: false,
        userMessage: { type: 'user', message: { role: 'user', content: 'hi' } },
      }, turnMeta);
      turn.catch(() => {});
      const sink = await sinkOf(runtime);
      // No pendingSteers seeded — executeTurn's resetSteerMaps creates empty maps.
      sink.push(resultMessage);
      await turn;
    });

    assert.equal(events.filter(e => e.event === 'steer_result').length, 0, 'no steer_result for a non-steer turn');
    assert.equal(turnMeta.needsDispose, false);
  });
});

const toolUseMessage = (id) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 1' } }] },
});

const toolResultMessage = (id) => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
});

async function withStallTimeout(value, body) {
  const previous = process.env[STALL_ENV];
  process.env[STALL_ENV] = String(value);
  try {
    return await body();
  } finally {
    if (previous === undefined) {
      delete process.env[STALL_ENV];
    } else {
      process.env[STALL_ENV] = previous;
    }
  }
}

test('a turn that receives nothing from the upstream fails with a clear error instead of hanging', async () => {
  await withStallTimeout(80, async () => {
    const runtime = createRuntime();
    const turn = startTurn(runtime);
    await sinkOf(runtime);

    const outcome = await Promise.race([
      turn.then(() => 'resolved', (error) => error),
      sleep(2000).then(() => 'still hanging'),
    ]);

    assert.notEqual(outcome, 'still hanging');
    assert.notEqual(outcome, 'resolved');
    assert.match(outcome.message, /stopped responding/i);
    assert.equal(outcome.runtimeTerminated, true);
  });
});

test('every received message restarts the stall window', async () => {
  await withStallTimeout(150, async () => {
    const runtime = createRuntime();
    const turn = startTurn(runtime);
    const sink = await sinkOf(runtime);

    for (let index = 0; index < 5; index += 1) {
      await sleep(80);
      sink.push({ type: 'system', subtype: 'status', session_id: 'sess-1' });
    }
    sink.push(resultMessage);

    await turn;
  });
});

test('a running tool never counts as a stalled upstream', async () => {
  await withStallTimeout(80, async () => {
    const runtime = createRuntime();
    const turn = startTurn(runtime);
    const sink = await sinkOf(runtime);

    sink.push(toolUseMessage('tool-1'));
    const early = await Promise.race([turn.then(() => 'settled', () => 'settled'), sleep(400).then(() => 'waiting')]);
    assert.equal(early, 'waiting');

    sink.push(toolResultMessage('tool-1'));
    sink.push(resultMessage);
    await turn;
  });
});

test('the stall window applies again once the tool has returned', async () => {
  await withStallTimeout(80, async () => {
    const runtime = createRuntime();
    const turn = startTurn(runtime);
    const sink = await sinkOf(runtime);

    sink.push(toolUseMessage('tool-1'));
    await sleep(200);
    sink.push(toolResultMessage('tool-1'));

    await assert.rejects(turn, /stopped responding/i);
  });
});

test('setting the stall timeout to 0 disables the watchdog', async () => {
  await withStallTimeout(0, async () => {
    const runtime = createRuntime();
    const turn = startTurn(runtime);
    const sink = await sinkOf(runtime);

    const early = await Promise.race([turn.then(() => 'settled', () => 'settled'), sleep(300).then(() => 'waiting')]);
    assert.equal(early, 'waiting');

    sink.push(resultMessage);
    await turn;
  });
});

// ============================================================================
// D9 — a refused steer cancel disposes the runtime; a plain error result reuses it
// ============================================================================

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function sendWithSteer({ cancelReturns, result }) {
  const cancelCalls = [];
  const created = deferred();
  let query;
  // No script: the query pends until we deliver the result explicitly, so the
  // pending steer is seeded before the result branch can settle it.
  __testing.setQueryFn((args) => {
    query = createScriptedQuery(args);
    query.cancelAsyncMessage = async (uuid) => { cancelCalls.push(uuid); return cancelReturns; };
    created.resolve();
    return query;
  });
  const params = { sessionId: 'd9-session', runtimeSessionEpoch: 'd9-epoch', message: 'go', cwd: process.cwd() };
  const sending = sendMessagePersistent(params);
  await created.promise;
  await query.waitForInput();
  for (let i = 0; i < 1000 && !__testing.getActiveTurnRuntime()?.steerWindowOpen; i += 1) {
    await sleep(0);
  }
  const runtime = __testing.getActiveTurnRuntime();
  runtime.pendingSteers = new Map([
    ['d9-uuid', { steerId: 'd9-attempt', steerUuid: 'd9-uuid', prompt: 'x' }],
  ]);
  runtime.settledSteerUuids = new Set();

  query.channel.enqueue(result);
  const outcome = await sending;
  return { runtime, cancelCalls, outcome };
}

test.afterEach(async () => __testing.resetState());

test('D9: cancel refused (CLI already took the steer) settles folded without disposing after an error result', { timeout: 5000 }, async () => {
  const errorResult = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'] };
  const { runtime, cancelCalls } = await sendWithSteer({ cancelReturns: false, result: errorResult });

  assert.deepEqual(cancelCalls, ['d9-uuid'], 'the pending steer cancel was attempted');
  // A refused cancel means the CLI dequeued the uuid into its live/next turn.
  // The steer IS delivered: keep the runtime alive so its reply is not killed,
  // and report a result-time fold (not undelivered, which invited a double run).
  assert.equal(runtime.closed, false, 'a delivered steer must not dispose the runtime');
  assert.ok(__testing.getRuntimeForSession('d9-session'), 'the runtime stays registered');
});

test('D9: cancel refused also settles folded without disposing after a SUCCESS result', { timeout: 5000 }, async () => {
  const { runtime, cancelCalls, outcome } = await sendWithSteer({
    cancelReturns: false,
    result: { type: 'result', subtype: 'success', is_error: false, result: 'done' },
  });

  assert.deepEqual(cancelCalls, ['d9-uuid'], 'the pending steer cancel was attempted');
  assert.deepEqual(outcome, { outcome: 'completed' }, 'the turn still reports success');
  assert.equal(runtime.closed, false, 'a delivered steer must not dispose the runtime on the success path');
  assert.ok(__testing.getRuntimeForSession('d9-session'), 'the runtime stays registered');
});

test('D9: a stall that leaves a pending steer disposes the runtime, matching the receipt', { timeout: 5000 }, async () => {
  // The finally-block sweep emits undelivered/cancel_refused_disposed. That
  // reason claims the runtime was disposed, so the real sendMessagePersistent
  // path must actually dispose it — otherwise the steer could still run.
  await withStallTimeout(80, async () => {
    const created = deferred();
    let query;
    __testing.setQueryFn((args) => {
      query = createScriptedQuery(args);
      created.resolve();
      return query;
    });
    const sending = sendMessagePersistent({ sessionId: 'd9-stall', runtimeSessionEpoch: 'd9-stall-epoch', message: 'go', cwd: process.cwd() });
    await created.promise;
    await query.waitForInput();
    for (let i = 0; i < 1000 && !__testing.getActiveTurnRuntime()?.steerWindowOpen; i += 1) {
      await sleep(0);
    }
    const runtime = __testing.getActiveTurnRuntime();
    runtime.pendingSteers = new Map([
      ['d9-stall-uuid', { steerId: 'd9-stall-attempt', steerUuid: 'd9-stall-uuid' }],
    ]);
    runtime.settledSteerUuids = new Set();

    const outcome = await sending;
    assert.equal(outcome.outcome, 'failed', 'a stall fails the turn');
    assert.equal(runtime.closed, true, 'the stall sweep disposes the runtime it reported as disposed');
    assert.equal(__testing.getRuntimeForSession('d9-stall'), null, 'disposed runtime leaves the registry');
    assert.equal(runtime.pendingSteers.size, 0, 'no pending steer survives the stall');
  });
});

test('D9: no pending steer (needsDispose=false) keeps the runtime reusable after an error result', { timeout: 5000 }, async () => {
  // No pending steer seeded: needsDispose stays false, so the error result must
  // not dispose the runtime (stale-turn-isolation.test.js:182 constraint).
  const created = deferred();
  let query;
  __testing.setQueryFn((args) => {
    query = createScriptedQuery(args);
    created.resolve();
    return query;
  });
  const params = { sessionId: 'd9-reuse', runtimeSessionEpoch: 'd9-reuse-epoch', message: 'go', cwd: process.cwd() };
  const sending = sendMessagePersistent(params);
  await created.promise;
  await query.waitForInput();
  await sleep(0);
  query.channel.enqueue({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'] });
  await sending;

  const runtime = __testing.getRuntimeForSession('d9-reuse');
  assert.ok(runtime, 'the runtime must remain registered after a plain error result');
  assert.equal(runtime.closed, false, 'an error result with no pending steer must not dispose');

  // The next turn uses the same query (script is empty, so deliver its result).
  const second = sendMessagePersistent({ ...params, message: 'next' });
  await query.waitForInput();
  query.channel.enqueue({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  assert.deepEqual(await second, { outcome: 'completed' }, 'the runtime must be reusable for the next turn');
});
