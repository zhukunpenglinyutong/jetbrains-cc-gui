import './testing/cli-login-home.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { startPerpetualReader, createTurnSink, registerRuntimeSession, disposeRuntime, finishForegroundTurn } from './runtime-lifecycle.js';
import { __testing } from './persistent-query-service.js';
import { createScriptedQuery, RESULT_OK } from './testing/scripted-query.js';

/**
 * Integration tests for the REAL perpetual reader (startPerpetualReader).
 *
 * Unlike a re-implementation of the loop, these tests drive the actual
 * production function so they catch regressions in routing, inter-turn event
 * emission, abort handling, and stream completion.
 *
 * A controlled query lets each test deliver messages deterministically (the
 * reader blocks in query.next() until we deliver or end), so there is no race.
 */

// ============================================================================
// Helpers
// ============================================================================

/**
 * A query stub whose next() resolves only when the test delivers a message,
 * ends the stream, or raises an error. This removes timing races: the reader
 * cannot run ahead of what the test explicitly hands it.
 */
function createControlledQuery() {
  const pending = [];
  const waiters = [];
  let ended = false;

  const settleNext = () => {
    if (waiters.length === 0 || pending.length === 0) return;
    const waiter = waiters.shift();
    const item = pending.shift();
    if (item.error) waiter.reject(item.error);
    else waiter.resolve(item.result);
  };

  return {
    query: {
      next() {
        if (pending.length > 0) {
          const item = pending.shift();
          return item.error ? Promise.reject(item.error) : Promise.resolve(item.result);
        }
        if (ended) return Promise.resolve({ done: true });
        return new Promise((resolve, reject) => {
          waiters.push({ resolve, reject });
        });
      },
      close() { ended = true; },
    },
    deliver(msg) {
      pending.push({ result: { value: msg, done: false } });
      settleNext();
    },
    deliverError(err) {
      pending.push({ error: err });
      settleNext();
    },
    end() {
      ended = true;
      pending.push({ result: { done: true } });
      settleNext();
    },
  };
}

/** Capture inter-turn events written via process.stdout._originalStdoutWrite. */
function captureInterTurnEvents() {
  const list = [];
  const original = process.stdout._originalStdoutWrite;
  process.stdout._originalStdoutWrite = (str) => {
    try { list.push(JSON.parse(str)); } catch (_) { /* ignore non-JSON */ }
    return true;
  };
  return {
    list,
    restore() {
      if (original === undefined) delete process.stdout._originalStdoutWrite;
      else process.stdout._originalStdoutWrite = original;
    },
  };
}

/** Yield long enough for the reader to drain a delivered message. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('native workflow fan-out remains live after the foreground result and forwards complete snapshots', async () => {
  const ctl = createControlledQuery();
  const runtime = {
    closed: false, sessionId: 'workflow-session', runtimeSessionEpoch: 'workflow-epoch',
    turnSink: createTurnSink(), query: ctl.query, inputStream: { done() {} },
  };
  const capture = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'result', result: 'Workflow launched' });
    assert.equal((await runtime.turnSink.take()).value.type, 'result');
    runtime.turnSink = null;
    const tasks = Array.from({ length: 80 }, (_, index) => ({
      task_id: `native-${index}`, task_type: index === 0 ? 'local_workflow' : 'local_agent',
      description: `Native task ${index}`, ...(index === 0 ? {} : { parent_task_id: 'native-0' }),
    }));
    ctl.deliver({ type: 'system', subtype: 'background_tasks_changed', tasks });
    // Worker tool messages must not make the next user turn wait for a
    // main-thread result that this worker will never emit.
    ctl.deliver({ type: 'assistant', parent_tool_use_id: 'workflow-tool', message: { content: [] } });
    await settle();
    assert.equal(runtime.backgroundTaskIds.size, 80);
    assert.equal(runtime.cliTurnInFlight, false);
    assert.equal(capture.list[0].event, 'task_event');
    assert.equal(capture.list[0].runtimeSessionEpoch, 'workflow-epoch');
    assert.deepEqual(capture.list[0].taskEvent.tasks, tasks);
    ctl.deliver({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    await settle();
    assert.equal(runtime.backgroundTaskIds.size, 0);
    assert.deepEqual(capture.list[1].taskEvent.tasks, []);
  } finally {
    ctl.end();
    await reader;
    capture.restore();
  }
});

test('native task snapshots queued behind a foreground result are delivered once in native order', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'buffered-session', runtimeSessionEpoch: 'buffered-epoch',
    turnSink: createTurnSink(), query: ctl.query, inputStream: { done() {} } };
  const capture = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'first' }] });
    ctl.deliver({ type: 'result' });
    ctl.deliver({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'second' }] });
    await settle();
    assert.equal((await runtime.turnSink.take()).value.type, 'result');
    runtime.turnSink = null;
    assert.deepEqual(capture.list.map(event => event.taskEvent.tasks.map(task => task.task_id)), [['first'], ['second']]);
  } finally {
    ctl.end();
    await reader;
    capture.restore();
  }
});

test('new-session task snapshots wait for session publication and clear when the native process exits', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: null, runtimeSessionEpoch: 'new-epoch',
    turnSink: createTurnSink(), query: ctl.query, inputStream: { done() {} } };
  const capture = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'system', subtype: 'init', session_id: 'new-session' });
    ctl.deliver({ type: 'system', subtype: 'background_tasks_changed', session_id: 'new-session', tasks: [{ task_id: 'workflow' }] });
    await settle();
    assert.equal(capture.list.length, 0);
    const initialization = (await runtime.turnSink.take()).value;
    registerRuntimeSession(runtime, initialization.session_id, {});
    runtime.turnSink = null;
    assert.equal(capture.list[0].sessionId, 'new-session');
    assert.equal(capture.list[0].runtimeSessionEpoch, 'new-epoch');
    assert.deepEqual(capture.list[0].taskEvent.tasks, [{ task_id: 'workflow' }]);
    ctl.end();
    await reader;
    assert.deepEqual(capture.list[1].taskEvent.tasks, []);
    assert.equal(capture.list[1].runtimeSessionEpoch, 'new-epoch');
  } finally {
    ctl.end();
    await reader;
    capture.restore();
  }
});

test('disposal ignores a buffered task snapshot released while closing the native query', async () => {
  const ctl = createControlledQuery();
  const runtime = {
    closed: false, sessionId: 'closing-session', runtimeSessionEpoch: 'closing-epoch',
    backgroundTaskIds: new Set(['worker']), hasBackgroundTaskSnapshot: true,
    inputStream: { done() {} },
    query: {
      next: ctl.query.next,
      close() {
        ctl.deliver({
          type: 'system', subtype: 'background_tasks_changed',
          tasks: [{ task_id: 'worker', task_type: 'local_agent' }],
        });
        ctl.query.close();
      },
    },
  };
  const capture = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  try {
    await disposeRuntime(runtime);
    await reader;
    assert.equal(runtime.closed, true);
    assert.equal(runtime.backgroundTaskIds.size, 0);
    assert.deepEqual(capture.list.map(event => event.taskEvent.tasks), [[]]);
    assert.equal(capture.list[0].runtimeSessionEpoch, 'closing-epoch');
  } finally {
    ctl.end();
    await reader;
    capture.restore();
  }
});

test('Integration: startup resume failure expires the owning session before a turn sink exists', async () => {
  const ctl = createControlledQuery();
  const runtime = {
    closed: false,
    sessionId: 'pruned-session',
    runtimeSessionEpoch: 'expired-epoch',
    turnSink: null,
    query: ctl.query,
    inputStream: { done() {} },
  };
  const capture = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['No conversation found with session ID: pruned-session'],
    });
    await settle();
    ctl.end();
    await reader;
    assert.deepEqual(capture.list, [{
      type: 'daemon',
      event: 'session_resume_expired',
      sessionId: 'pruned-session',
      runtimeSessionEpoch: 'expired-epoch',
    }]);
    assert.equal(runtime.closed, true);
    assert.match(runtime.terminalError.message, /No conversation found/);
  } finally {
    ctl.end();
    await reader;
    capture.restore();
  }
});

test('Integration: startup process exit recognizes a missing transcript reported on stderr', async () => {
  const ctl = createControlledQuery();
  const runtime = {
    closed: false,
    sessionId: 'pruned-session',
    runtimeSessionEpoch: 'expired-epoch',
    stderrLines: ['No conversation found with session ID: pruned-session'],
    turnSink: null,
    query: ctl.query,
    inputStream: { done() {} },
  };
  const capture = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliverError(new Error('Claude Code process exited with code 1'));
    await reader;
    assert.equal(capture.list.length, 1);
    assert.equal(capture.list[0].event, 'session_resume_expired');
    assert.equal(capture.list[0].runtimeSessionEpoch, 'expired-epoch');
  } finally {
    ctl.end();
    await reader;
    capture.restore();
  }
});

for (const provenance of [{ parent_tool_use_id: 'agent-tool' }, { origin: { kind: 'task-notification' } }]) {
  test(`Integration: a background resume failure cannot expire the foreground session (${JSON.stringify(provenance)})`, async () => {
    const ctl = createControlledQuery();
    const runtime = {
      closed: false, sessionId: 'live-session', runtimeSessionEpoch: 'live-epoch',
      turnSink: null, query: ctl.query, inputStream: { done() {} },
    };
    const capture = captureInterTurnEvents();
    const reader = startPerpetualReader(runtime);
    try {
      ctl.deliver({
        type: 'result', subtype: 'error_during_execution', is_error: true,
        errors: ['No conversation found with session ID: subagent-session'],
        ...provenance,
      });
      await settle();
      assert.equal(capture.list.some(event => event.event === 'session_resume_expired'), false);
      assert.equal(runtime.closed, false);
    } finally {
      ctl.end();
      await reader;
      capture.restore();
    }
  });
}

// ============================================================================
// In-Turn Routing
// ============================================================================

for (const ending of ['eof', 'process-exit']) {
  test(`Integration: a successful foreground result survives an immediate ${ending}`, async () => {
    const ctl = createControlledQuery();
    const sink = createTurnSink();
    const runtime = {
      sessionId: 'completed-session', turnSink: sink, query: ctl.query, inputStream: { done() {} },
    };
    const result = { type: 'result', is_error: false, result: 'Completed' };
    const reader = startPerpetualReader(runtime);
    ctl.deliver(result);
    if (ending === 'eof') ctl.end();
    else ctl.deliverError(new Error('Claude Code exited after the result'));

    await reader;

    assert.equal((await sink.take()).value, result);
    assert.equal(runtime.closed, true);
  });

  test(`Integration: a queued resume error survives an immediate ${ending}`, async () => {
    const ctl = createControlledQuery();
    const sink = createTurnSink();
    const runtime = {
      closed: false, sessionId: 'pruned-session', runtimeSessionEpoch: 'expired-epoch',
      turnSink: sink, query: ctl.query, inputStream: { done() {} },
    };
    const reader = startPerpetualReader(runtime);
    ctl.deliver({
      type: 'result', subtype: 'error_during_execution', is_error: true,
      errors: ['No conversation found with session ID: pruned-session'],
    });
    if (ending === 'eof') ctl.end();
    else ctl.deliverError(new Error('Claude Code process exited with code 1'));

    await reader;

    const resumeFailure = (await sink.take()).value;
    assert.match(resumeFailure.errors[0], /No conversation found with session ID: pruned-session/);
    assert.equal(runtime.closed, true);
  });
}

test('Integration: perpetual reader routes in-turn messages to turnSink', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-1', turnSink: createTurnSink(), query: ctl.query, inputStream: { done() {} } };

  const reader = startPerpetualReader(runtime);

  ctl.deliver({ type: 'system', session_id: 'sess-1' });
  ctl.deliver({ type: 'assistant', content: 'Hello' });
  ctl.deliver({ type: 'result', is_error: false });

  const received = [];
  for (let i = 0; i < 3; i++) {
    received.push((await runtime.turnSink.take()).value);
  }

  runtime.closed = true;
  ctl.end();
  await reader;

  assert.deepEqual(received.map((m) => m.type), ['system', 'assistant', 'result']);
});

// ============================================================================
// Inter-Turn Event Emission (regression guard for the daemon writer wiring)
// ============================================================================

test('Integration: inter-turn result emits a session_updated event for a registered runtime', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-bg', turnSink: null, query: ctl.query };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  try {
    // No active turn (turnSink == null): a completed turn from the CLI.
    ctl.deliver({ type: 'user', content: '<task-notification>' });
    ctl.deliver({ type: 'assistant', content: 'Task completed' });
    ctl.deliver({ type: 'result', is_error: false });
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  const updates = events.list.filter((e) => e.event === 'session_updated');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].type, 'daemon');
  assert.equal(updates[0].sessionId, 'sess-bg');
});

test('Integration: inter-turn result on anonymous runtime emits no event', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: null, turnSink: null, query: ctl.query };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'result', is_error: false });
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  assert.equal(events.list.filter((e) => e.event === 'session_updated').length, 0);
});

test('Integration: non-result inter-turn messages emit no session_updated (assistant forwards as inter_turn_message)', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-x', turnSink: null, query: ctl.query };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'assistant', content: 'partial' });
    ctl.deliver({ type: 'user', content: 'noise' });
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  assert.equal(events.list.filter((e) => e.event === 'session_updated').length, 0);
  // The assistant body routes to the dedicated inter_turn_message event, never
  // to session_updated; user noise emits nothing at all.
  const forwards = events.list.filter((e) => e.event === 'inter_turn_message');
  assert.equal(forwards.length, 1);
  assert.equal(forwards[0].sessionId, 'sess-x');
  assert.equal(forwards[0].message.content, 'partial');
});

test('follow-up activity spans stream start through the main runtime result', async () => {
  const ctl = createControlledQuery();
  const runtime = { sessionId: 'sess-fu', runtimeSessionEpoch: 'epoch-fu', query: ctl.query };
  const events = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  const activity = () => events.list.filter((e) => e.event === 'claude_follow_up_activity');
  try {
    ctl.deliver({ type: 'stream_event', parent_tool_use_id: 'sidechain', event: { type: 'message_start' } });
    ctl.deliver({ type: 'user', isReplay: true, message: { content: 'Replayed transcript input' } });
    ctl.deliver({ type: 'stream_event', event: { type: 'message_stop' } });
    await settle();
    assert.deepEqual(activity(), []);
    assert.equal(Boolean(runtime.cliTurnInFlight), false, 'an idle replay and closing stream frame do not start a turn');

    ctl.deliver({ type: 'stream_event', event: { type: 'message_start' } });
    ctl.deliver({ type: 'assistant', message: { stop_reason: 'end_turn', content: [] } });
    ctl.deliver({ type: 'result', parent_tool_use_id: 'sidechain' });
    ctl.deliver({ type: 'user', message: { content: '<task-notification><tool-use-id>other-task</tool-use-id>'
      + '<status>completed</status><summary>Other task completed</summary></task-notification>' } });
    await settle();
    assert.deepEqual(activity().map((e) => e.active), [true]);
    assert.equal(runtime.cliTurnInFlight, true, 'another task report does not release the main follow-up');

    ctl.deliver({ type: 'result', is_error: true });
    await settle();
    assert.deepEqual(activity().map(({ sessionId, runtimeSessionEpoch, active }) =>
      [sessionId, runtimeSessionEpoch, active]), [
      ['sess-fu', 'epoch-fu', true], ['sess-fu', 'epoch-fu', false],
    ]);
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }
});

test('a buffered follow-up stays associated with the newly published session', async () => {
  const ctl = createControlledQuery();
  const foreground = createTurnSink();
  const runtime = { runtimeSessionEpoch: 'new-epoch', turnSink: foreground,
    query: ctl.query, inputStream: { done() {} } };
  const events = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'system', subtype: 'init', session_id: 'new-session' });
    ctl.deliver({ type: 'result' });
    ctl.deliver({ type: 'stream_event', event: { type: 'message_start' } });
    const followUp = { type: 'assistant', message: { content: 'Fast follow-up' } };
    ctl.deliver(followUp);
    ctl.deliver({ type: 'result', origin: { kind: 'task-notification' } });
    await settle();
    assert.deepEqual(events.list, []);

    const initialization = (await foreground.take()).value;
    registerRuntimeSession(runtime, initialization.session_id, {});
    assert.equal((await foreground.take()).value.type, 'result');
    finishForegroundTurn(runtime);

    assert.deepEqual(events.list.map(({ event, sessionId, active, message }) => [event, sessionId, active, message]), [
      ['claude_follow_up_activity', 'new-session', true, undefined],
      ['inter_turn_message', 'new-session', undefined, followUp],
      ['session_updated', 'new-session', undefined, undefined],
      ['claude_follow_up_activity', 'new-session', false, undefined],
    ]);
  } finally {
    ctl.end();
    await reader;
    events.restore();
  }
});

test('follow-up output buffered after the foreground result bypasses the completed sink', async () => {
  const ctl = createControlledQuery();
  const foreground = createTurnSink();
  const runtime = { sessionId: 'sess-fu', runtimeSessionEpoch: 'epoch-fu', turnSink: foreground,
    query: ctl.query, inputStream: { done() {} } };
  const events = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  try {
    const backgroundResult = { type: 'result', origin: { kind: 'task-notification' } };
    const foregroundResult = { type: 'result', result: 'Launched the task' };
    const followUp = { type: 'assistant', message: { content: [{ type: 'text', text: 'The task completed' }] } };
    ctl.deliver(backgroundResult);
    ctl.deliver(foregroundResult);
    ctl.deliver({ type: 'stream_event', event: { type: 'message_start' } });
    ctl.deliver(followUp);
    ctl.deliver(backgroundResult);
    // Let the SDK reader drain the whole batch before executeTurn consumes its result.
    await settle();

    assert.equal((await foreground.take()).value, backgroundResult);
    assert.equal((await foreground.take()).value, foregroundResult);
    assert.deepEqual(events.list.map(({ event, active }) => [event, active]), [['claude_follow_up_activity', true]]);
    finishForegroundTurn(runtime);
    assert.deepEqual(events.list.map(({ event, active, message }) => [event, active, message]), [
      ['claude_follow_up_activity', true, undefined],
      ['inter_turn_message', undefined, followUp],
      ['session_updated', undefined, undefined],
      ['claude_follow_up_activity', false, undefined],
    ]);
  } finally {
    ctl.end();
    await reader;
    events.restore();
  }
});

test('Integration: inter-turn assistant body emits inter_turn_message with the full message (#2069)', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-fu', turnSink: null, query: ctl.query };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  const body = {
    type: 'assistant',
    uuid: 'msg-uuid-1',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Task report' }] },
  };
  try {
    ctl.deliver(body);
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  const forwards = events.list.filter((e) => e.event === 'inter_turn_message');
  assert.equal(forwards.length, 1);
  assert.equal(forwards[0].sessionId, 'sess-fu');
  assert.deepEqual(forwards[0].message, body);
});

test('Integration: inter-turn sidechain assistant body is not forwarded', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-side', turnSink: null, query: ctl.query };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'assistant', parent_tool_use_id: 'agent-tool', content: 'sidechain' });
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  assert.equal(events.list.filter((e) => e.event === 'inter_turn_message').length, 0);
});

test('Integration: inter-turn tool_result user row is forwarded so the tool card can settle', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-tr', turnSink: null, query: ctl.query };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  const body = {
    type: 'user',
    uuid: 'tool-result-uuid',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] },
  };
  try {
    ctl.deliver(body);
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  const forwards = events.list.filter((e) => e.event === 'inter_turn_message');
  assert.equal(forwards.length, 1);
  assert.equal(forwards[0].sessionId, 'sess-tr');
  assert.deepEqual(forwards[0].message, body);
});

test('Integration: inter-turn plain user text is not forwarded', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-text', turnSink: null, query: ctl.query };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'note' }] } });
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  assert.equal(events.list.filter((e) => e.event === 'inter_turn_message').length, 0);
});

test('Integration: inter-turn sidechain tool_result is not forwarded', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-side-tr', turnSink: null, query: ctl.query };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({
      type: 'user',
      parent_tool_use_id: 'agent-tool',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] },
    });
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  assert.equal(events.list.filter((e) => e.event === 'inter_turn_message').length, 0);
});

test('Integration: inter-turn assistant body on anonymous runtime emits no event', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: null, turnSink: null, query: ctl.query };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'assistant', content: 'anonymous' });
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  assert.equal(events.list.length, 0);
});

// ============================================================================
// Abort / Stream Completion / Errors
// ============================================================================

test('Regression (#1305): result routes by turnSink state, not by message ordering', async () => {
  // Locks the dual-mode routing invariant the turn-boundary analysis relies on:
  // a 'result' is delivered to the active turnSink while a turn is in progress
  // (so executeTurn can observe it and break), and only emits a session_updated
  // event once the turn is over (turnSink cleared). In production the clear is
  // synchronous in executeTurn's finally block, so the reader can never push a
  // post-turn result to a dying sink; this test pins that routing contract.
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-route', turnSink: createTurnSink(), query: ctl.query, inputStream: { done() {} } };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  try {
    // In-turn result → goes to the sink, NOT emitted as an event.
    ctl.deliver({ type: 'result', is_error: false });
    const inTurn = await runtime.turnSink.take();
    assert.equal(inTurn.value.type, 'result');

    // Simulate executeTurn's synchronous finally: break → turnSink = null.
    runtime.turnSink = null;

    // Inter-turn result → emitted as an event, NOT pushed anywhere.
    ctl.deliver({ type: 'result', is_error: false });
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  const updates = events.list.filter((e) => e.event === 'session_updated');
  assert.equal(updates.length, 1, 'only the post-turn result should emit an event');
  assert.equal(updates[0].sessionId, 'sess-route');
});

test('Regression (#1305): result during inter-turn does not touch a cleared turnSink', async () => {
  // Guards against a future refactor that reintroduces an await between the
  // turnSink-null check and the push: if turnSink is null when a result
  // arrives, it must be routed through emitInterTurnEvent and never throw or
  // silently drop. Asserts no event is emitted for the in-turn result even
  // when the sink is cleared before the reader observes it.
  const ctl = createControlledQuery();
  // inputStream included for parity with other runtimes in the file; the
  // current path never reaches disposeRuntime (runtime.closed is set before
  // ctl.end()), but future reader changes could touch it on a non-closed path.
  const runtime = { closed: false, sessionId: 'sess-clear', turnSink: null, query: ctl.query, inputStream: { done() {} } };
  const events = captureInterTurnEvents();

  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'result', is_error: false });
    ctl.deliver({ type: 'result', is_error: false });
    await settle();
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    events.restore();
  }

  const updates = events.list.filter((e) => e.event === 'session_updated');
  assert.equal(updates.length, 2, 'each inter-turn result emits its own event');
  updates.forEach((u) => assert.equal(u.sessionId, 'sess-clear'));
});

test('Integration: query.next() error is forwarded to the active turnSink', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-1', turnSink: createTurnSink(), query: ctl.query, inputStream: { done() {} } };

  const reader = startPerpetualReader(runtime);

  ctl.deliverError(new Error('SDK connection lost'));

  await assert.rejects(async () => runtime.turnSink.take(), /SDK connection lost/);
  await reader; // reader exits after the error
});

test('Integration: stream completion fails the active turnSink', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-1', turnSink: createTurnSink(), query: ctl.query, inputStream: { done() {} } };

  const reader = startPerpetualReader(runtime);

  ctl.end();

  await assert.rejects(async () => runtime.turnSink.take(), /stream ended/);
  await reader;
});

test('Integration: runtime.closed stops the reader after the in-flight next() resolves', async () => {
  const ctl = createControlledQuery();
  const runtime = { closed: false, sessionId: 'sess-1', turnSink: createTurnSink(), query: ctl.query, inputStream: { done() {} } };

  const reader = startPerpetualReader(runtime);

  ctl.deliver({ type: 'assistant', content: 'first' });
  const first = await runtime.turnSink.take();
  assert.equal(first.value.content, 'first');

  // Close, then unblock the pending next() so the loop observes closed.
  runtime.closed = true;
  ctl.end();
  await reader; // resolves => reader exited cleanly
  assert.ok(true);
});

// ============================================================================
// Concurrency: independent readers per runtime
// ============================================================================

test('Integration: concurrent runtimes keep their inter-turn events isolated', async () => {
  const events = captureInterTurnEvents();
  const runtimes = ['a', 'b', 'c'].map((id) => {
    const ctl = createControlledQuery();
    const runtime = { closed: false, sessionId: 'sess-' + id, turnSink: null, query: ctl.query };
    return { ctl, runtime, reader: startPerpetualReader(runtime) };
  });

  try {
    for (const { ctl } of runtimes) ctl.deliver({ type: 'result', is_error: false });
    await settle();
  } finally {
    for (const { runtime, ctl } of runtimes) { runtime.closed = true; ctl.end(); }
    await Promise.all(runtimes.map((r) => r.reader));
    events.restore();
  }

  const ids = events.list
    .filter((e) => e.event === 'session_updated')
    .map((e) => e.sessionId)
    .sort();
  assert.deepEqual(ids, ['sess-a', 'sess-b', 'sess-c']);
});

test('Integration: reader disposes a still-live runtime when the stream ends inter-turn', async () => {
  // Regression guard: if the SDK stream ends while idle (no active turn) and the
  // runtime is not already closed, the reader must evict it. Otherwise the next
  // request would reuse a runtime whose reader is dead and hang on take().
  const ctl = createControlledQuery();
  let inputDone = false;
  let queryClosed = false;
  let finishClose;
  const closing = new Promise(resolve => { finishClose = resolve; });
  const runtime = {
    closed: false,
    sessionId: 'sess-zombie',
    turnSink: null, // inter-turn (no active turn)
    query: { next: ctl.query.next, close() { queryClosed = true; return closing; } },
    inputStream: { done() { inputDone = true; } },
  };

  const events = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime, undefined);
  const activity = () => events.list.filter((e) => e.event === 'claude_follow_up_activity').map((e) => e.active);
  try {
    ctl.deliver({ type: 'stream_event', event: { type: 'message_start' } });
    ctl.end(); // the subprocess exits without producing a result
    await settle();
    assert.equal(runtime.closed, true);
    assert.deepEqual(activity(), [true], 'queued input stays paused until native disposal settles');
  } finally {
    finishClose();
    await reader;
    events.restore();
  }

  assert.deepEqual(activity(), [true, false]);
  assert.equal(runtime.closed, true, 'runtime should be disposed (closed) on inter-turn stream end');
  assert.equal(inputDone, true, 'inputStream.done() should be called');
  assert.equal(queryClosed, true, 'query.close() should be called');
});

// ============================================================================
// D6 — steer window + source_uuid fold wired into executeTurn's message loop
// ============================================================================

/**
 * Drive a real executeTurn with a scripted SDK query and capture both its
 * [MESSAGE] lines (console.log) and process-level daemon events.
 *
 * executeTurn calls resetSteerMaps() when it opens the steer window, so we
 * inject the pending steer exactly when [MESSAGE_START] is logged — i.e. after
 * the reset, the same point a real steerMessagePersistent would inject it.
 */
async function runTurnWithSteerScript({ pendingSteers, script, sessionId = 'sess-d6' }) {
  const logLines = [];
  const events = [];
  const originalLog = console.log;
  const originalWrite = process.stdout._originalStdoutWrite;
  console.log = (...args) => {
    logLines.push(args);
    if (args[0] === '[MESSAGE_START]' && runtimeUnderTest) {
      runtimeUnderTest.pendingSteers = pendingSteers;
      runtimeUnderTest.settledSteerUuids = new Set();
      windowAtStart = runtimeUnderTest.steerWindowOpen === true;
    }
  };
  process.stdout._originalStdoutWrite = (str) => {
    try { events.push(JSON.parse(str)); } catch (_) { /* ignore non-JSON */ }
    return true;
  };

  let runtimeUnderTest = null;
  let windowAtStart = false;
  let query;
  __testing.setQueryFn((args) => {
    query = createScriptedQuery(args, [script]);
    return query;
  });

  try {
    const context = await __testing.buildRequestContext(
      { sessionId, runtimeSessionEpoch: 'epoch-d6', cwd: process.cwd(), message: 'go' },
      false,
      { settings: { env: {} } }
    );
    const runtime = await __testing.acquireRuntime(context);
    // New-session cases exercise publication without starting a title request.
    runtime.titleGenerationAttempted = true;
    runtimeUnderTest = runtime;
    await __testing.executeTurn(runtime, context);
    return { logLines, events, runtime, query, windowAtStart };
  } finally {
    console.log = originalLog;
    if (originalWrite === undefined) delete process.stdout._originalStdoutWrite;
    else process.stdout._originalStdoutWrite = originalWrite;
    await __testing.resetState();
  }
}

function foldAttachmentMsg(sourceUuid) {
  return {
    type: 'attachment',
    uuid: 'row-uuid-d6',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'use the other file', source_uuid: sourceUuid },
  };
}

test('D6: executeTurn opens the steer window and settles a matching source_uuid fold without a [MESSAGE]', async () => {
  const pending = new Map([['steer-uuid-d6', { steerId: 'attempt-d6', steerUuid: 'steer-uuid-d6' }]]);
  const { logLines, events, runtime, windowAtStart } = await runTurnWithSteerScript({
    pendingSteers: pending,
    script: [foldAttachmentMsg('steer-uuid-d6'), RESULT_OK],
  });

  assert.equal(windowAtStart, true, 'executeTurn must open the steer window when the sink is created');
  assert.equal(runtime.pendingSteers.size, 0, 'folded steer must leave pending');
  const fold = events.find(e => e.event === 'steer_result' && e.status === 'folded');
  assert.ok(fold, 'a folded steer_result must be emitted');
  assert.equal(fold.steerId, 'attempt-d6');
  assert.equal(fold.steerUuid, 'steer-uuid-d6');
  assert.equal(fold.rowUuid, 'row-uuid-d6');
  assert.equal(fold.atResult, false);
  assert.equal(fold.id, undefined, 'receipt must be process-level, not request-tagged');

  const messageTags = logLines.filter(args => args[0] === '[MESSAGE]');
  const foldRaw = messageTags.find(args => String(args[1]).includes('queued_command'));
  assert.equal(foldRaw, undefined, 'the folded queued_command must never reach [MESSAGE]');
});

test('D6: a command_lifecycle started frame folds a mid-turn steer without waiting for the result', async () => {
  const pending = new Map([['steer-uuid-d6', { steerId: 'attempt-d6', steerUuid: 'steer-uuid-d6' }]]);
  const { logLines, events, runtime } = await runTurnWithSteerScript({
    pendingSteers: pending,
    script: [
      { type: 'command_lifecycle', state: 'queued', command_uuid: 'steer-uuid-d6' },
      { type: 'command_lifecycle', state: 'started', command_uuid: 'steer-uuid-d6' },
      RESULT_OK,
    ],
  });

  assert.equal(runtime.pendingSteers.size, 0, 'folded steer must leave pending');
  const folds = events.filter(e => e.event === 'steer_result' && e.status === 'folded');
  assert.equal(folds.length, 1, 'exactly one folded receipt');
  assert.equal(folds[0].steerId, 'attempt-d6');
  assert.equal(folds[0].steerUuid, 'steer-uuid-d6');
  assert.equal(folds[0].atResult, false, 'mid-turn absorption confirms before the result');
  assert.equal(folds[0].id, undefined, 'receipt must be process-level, not request-tagged');
  // The consumed lifecycle frame never reaches the host as a transcript line.
  assert.equal(logLines.some(args => args[0] === '[MESSAGE]' && String(args[1]).includes('command_lifecycle')), false);
});

test('a result-only session ID routes a buffered receipt without an init frame', async () => {
  const { events, logLines } = await runTurnWithSteerScript({
    sessionId: '',
    pendingSteers: new Map([['uuid', { steerId: 'attempt' }]]),
    script: [
      { type: 'command_lifecycle', state: 'started', command_uuid: 'uuid' },
      { ...RESULT_OK, session_id: 'new-session' },
    ],
  });
  assert.deepEqual(logLines.filter(args => args[0] === '[SESSION_ID]'), [['[SESSION_ID]', 'new-session']]);
  assert.deepEqual(events.filter(e => e.event === 'steer_result').map(e => [e.sessionId, e.status]),
    [['new-session', 'folded']]);
});

test('a reader ahead of the foreground consumer settles steer evidence in CLI order', async () => {
  const ctl = createControlledQuery();
  const runtime = {
    closed: false, sessionId: 'session', runtimeSessionEpoch: 'epoch',
    turnSink: createTurnSink(), query: ctl.query, inputStream: { done() {} },
    pendingSteers: new Map(['started', 'listed'].map(id => [id, { steerId: id }])),
  };
  const capture = captureInterTurnEvents();
  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'command_lifecycle', state: 'started', command_uuid: 'started' });
    ctl.deliver({ ...RESULT_OK, user_message_uuids: ['listed'] });
    for (const id of ['started', 'listed']) {
      ctl.deliver({ type: 'command_lifecycle', state: 'cancelled', command_uuid: id });
    }
    ctl.end();
    await reader;
    const receipts = capture.list.filter(e => e.event === 'steer_result');
    assert.deepEqual(receipts.map(e => [e.steerId, e.status, e.atResult]), [
      ['started', 'folded', false], ['listed', 'folded', true],
    ]);
    assert.equal((await runtime.turnSink.take()).value.type, 'result');
  } finally {
    capture.restore();
  }
});

test('mixed lifecycle and attachment signals never duplicate a steer in the transcript', async () => {
  const uuid = 'steer-uuid-d6';
  const { logLines, events } = await runTurnWithSteerScript({
    pendingSteers: new Map([[uuid, { steerId: 'attempt-d6', steerUuid: uuid }]]),
    script: [
      { type: 'command_lifecycle', state: 'started', command_uuid: uuid },
      foldAttachmentMsg(uuid),
      { ...RESULT_OK, user_message_uuids: [uuid] },
    ],
  });

  assert.deepEqual(events.filter(e => e.event === 'steer_result').map(e => e.status), ['folded']);
  assert.equal(logLines.some(args => args[0] === '[MESSAGE]' && String(args[1]).includes('queued_command')), false);
});

test('D6: a non-matching queued_command attachment is emitted as a normal [MESSAGE]', async () => {
  const pending = new Map([['steer-uuid-d6', { steerId: 'attempt-d6', steerUuid: 'steer-uuid-d6' }]]);
  const { logLines, events } = await runTurnWithSteerScript({
    pendingSteers: pending,
    script: [foldAttachmentMsg('foreign-uuid'), RESULT_OK],
  });

  const messageTags = logLines.filter(args => args[0] === '[MESSAGE]');
  const attachmentTag = messageTags.find(args => String(args[1]).includes('queued_command'));
  assert.ok(attachmentTag, 'a non-steer attachment must still be output');
  assert.equal(JSON.parse(attachmentTag[1]).attachment.source_uuid, 'foreign-uuid');
  assert.equal(events.some(e => e.event === 'steer_result' && e.status === 'folded'), false);
});

test('a late steer with an empty queue cannot close the next ordinary question', { timeout: 5000 }, async () => {
  const events = captureInterTurnEvents();
  let query;
  __testing.setQueryFn(args => {
    query = createScriptedQuery(args);
    query.cancelAsyncMessage = async () => false;
    return query;
  });
  try {
    const context = await __testing.buildRequestContext(
      { sessionId: 'late-steer', runtimeSessionEpoch: 'epoch', cwd: process.cwd(), message: 'A' },
      false, { settings: { env: {} } }
    );
    const runtime = await __testing.acquireRuntime(context);
    const first = __testing.executeTurn(runtime, context);
    await query.waitForInput();
    runtime.pendingSteers.set('b', { steerId: 'steer-b', steerUuid: 'b' });
    query.channel.enqueue({ ...RESULT_OK, queued_turn_count: 0 });
    await first;

    const next = __testing.executeTurn(runtime, { ...context, userMessage: { type: 'user', message: 'C' } });
    await settle();
    assert.equal(query.inputs.length, 1, 'B has no output yet, but still owns the next result');
    query.channel.enqueue({ type: 'command_lifecycle', state: 'started', command_uuid: 'b' });
    query.channel.enqueue({ ...RESULT_OK, origin: { kind: 'task-notification' } });
    await settle();
    assert.equal(runtime.turnSink, null);
    assert.equal(runtime.followUpActive, true, 'an unrelated result cannot release the composer');
    query.channel.enqueue({ type: 'assistant', message: { content: [{ type: 'text', text: 'Answer B' }] } });
    query.channel.enqueue({ ...RESULT_OK, user_message_uuids: ['b'] });
    assert.equal((await query.waitForInput()).message, 'C');
    assert.equal(runtime.followUpActive, false);
    assert.deepEqual(events.list.filter(e => e.event === 'steer_result').map(e => e.reason), ['deferred_to_next_turn']);
    assert.ok(events.list.some(e => e.event === 'inter_turn_message' && JSON.stringify(e).includes('Answer B')));
    query.channel.enqueue({ ...RESULT_OK, result: 'Answer C' });
    await next;
    assert.equal(runtime.followUpSteers.size, 0);
  } finally {
    events.restore();
    await __testing.resetState();
  }
});

test('D9: a steer left pending across turns is settled at the next turn start, not silently dropped', async () => {
  // A cross-turn race (the previous turn's finally sweep missed it) must not
  // vanish inside resetSteerMaps: the webview row would sit in `steering`
  // until the TTL. Turn start settles it with a terminal receipt first.
  const events = [];
  const originalLog = console.log;
  const originalWrite = process.stdout._originalStdoutWrite;
  console.log = () => {};
  process.stdout._originalStdoutWrite = (str) => {
    try { events.push(JSON.parse(str)); } catch (_) { /* ignore non-JSON */ }
    return true;
  };
  try {
    __testing.setQueryFn((args) => createScriptedQuery(args, [[RESULT_OK]]));
    const context = await __testing.buildRequestContext(
      { sessionId: 'sess-d9-residual', runtimeSessionEpoch: 'epoch-d9-residual', cwd: process.cwd(), message: 'go' },
      false,
      { settings: { env: {} } }
    );
    const runtime = await __testing.acquireRuntime(context);
    // A leftover from the previous turn, present before this turn opens.
    runtime.pendingSteers = new Map([
      ['leftover-uuid', { steerId: 'leftover-attempt', steerUuid: 'leftover-uuid' }],
    ]);
    runtime.settledSteerUuids = new Set();

    await __testing.executeTurn(runtime, context);

    const residual = events.filter(e => e.event === 'steer_result' && e.steerUuid === 'leftover-uuid');
    assert.equal(residual.length, 1, 'the leftover steer gets exactly one terminal receipt');
    assert.equal(residual[0].status, 'undelivered');
    assert.equal(residual[0].reason, 'cancel_refused_disposed');
    assert.equal(runtime.pendingSteers.size, 0, 'the new turn starts with no stale pending entries');
  } finally {
    console.log = originalLog;
    if (originalWrite === undefined) delete process.stdout._originalStdoutWrite;
    else process.stdout._originalStdoutWrite = originalWrite;
    await __testing.resetState();
  }
});

console.log('\n✅ Perpetual reader integration tests exercise the real startPerpetualReader');

test('delivery boundary: a full body queue cannot lose the final follow-up activity', async () => {
  const { EventEmitter } = await import('node:events');
  const { DaemonOutputWriter } = await import('../../utils/daemon-output-writer.js');
  const { deliverProcessEvent, resetProcessEventQueueForTests } = await import('../../utils/daemon-process-events.js');
  const original = process.stdout._safeWriteLine;
  const events = [];
  const stream = new EventEmitter();
  stream.write = (line, encoding, callback) => { events.push(JSON.parse(line)); callback?.(); return true; };
  let buffered = 0;
  const writer = new DaemonOutputWriter(stream, { getWritableLength: () => buffered });
  process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
  const ctl = createControlledQuery();
  const runtime = { sessionId: 'busy', runtimeSessionEpoch: 'epoch-busy', query: ctl.query };
  const activity = () => events.filter(e => e.event === 'claude_follow_up_activity'
    && e.sessionId === 'busy' && e.runtimeSessionEpoch === 'epoch-busy').map(e => e.active);
  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'stream_event', event: { type: 'message_start' } });
    await settle();
    assert.deepEqual(activity(), [true]);
    buffered = 65 * 1024 * 1024;
    ctl.deliver({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'tool', content: 'r'.repeat(1_200_000) },
    ] } });
    await settle();
    for (let i = 0; i < 256; i++) {
      deliverProcessEvent({ type: 'daemon', event: 'inter_turn_message', sessionId: 'busy',
        runtimeSessionEpoch: 'epoch-busy', message: { type: 'assistant', content: String(i) } });
    }
    ctl.deliver({ type: 'result', is_error: false });
    await settle();
    buffered = 0;
    process.stdout.emit('drain');
    await settle();
    assert.deepEqual(activity(), [true, false]);
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    resetProcessEventQueueForTests();
    writer.close();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
  }
});

test('delivery boundary: expired ordinary events still leave the latest follow-up activity deliverable', async () => {
  const { EventEmitter } = await import('node:events');
  const { DaemonOutputWriter } = await import('../../utils/daemon-output-writer.js');
  const {
    deliverProcessEvent,
    getProcessEventQueueStats,
    resetProcessEventQueueForTests,
    setProcessEventMaxAgeForTests,
  } = await import('../../utils/daemon-process-events.js');
  const original = process.stdout._safeWriteLine;
  const events = [];
  const stream = new EventEmitter();
  stream.write = (line, encoding, callback) => { events.push(JSON.parse(line)); callback?.(); return true; };
  let buffered = 0;
  const writer = new DaemonOutputWriter(stream, { getWritableLength: () => buffered });
  process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
  const ctl = createControlledQuery();
  const runtime = { sessionId: 'busy-expiry', runtimeSessionEpoch: 'epoch-expiry', query: ctl.query };
  const activity = () => events.filter(e => e.event === 'claude_follow_up_activity'
    && e.sessionId === 'busy-expiry' && e.runtimeSessionEpoch === 'epoch-expiry').map(e => e.active);
  const reader = startPerpetualReader(runtime);
  try {
    setProcessEventMaxAgeForTests(40);
    ctl.deliver({ type: 'stream_event', event: { type: 'message_start' } });
    await settle();
    assert.deepEqual(activity(), [true]);
    buffered = 65 * 1024 * 1024;
    ctl.deliver({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'tool', content: 'r'.repeat(1_200_000) },
    ] } });
    await settle();
    for (let i = 0; i < 256; i++) {
      deliverProcessEvent({ type: 'daemon', event: 'inter_turn_message', sessionId: 'busy-expiry',
        runtimeSessionEpoch: 'epoch-expiry', message: { type: 'assistant', content: String(i) } });
    }
    ctl.deliver({ type: 'result', is_error: false });
    await settle();
    assert.equal(getProcessEventQueueStats().ordinaryPending, 256);
    assert.equal(getProcessEventQueueStats().stateEntries, 1);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(getProcessEventQueueStats().ordinaryPending, 0, 'ordinary events expire while output stays blocked');
    assert.equal(getProcessEventQueueStats().stateEntries, 1, 'latest activity state survives expiry');
    buffered = 0;
    process.stdout.emit('drain');
    await settle();
    assert.deepEqual(activity(), [true, false]);
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    resetProcessEventQueueForTests();
    writer.close();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
  }
});

test('delivery boundary: terminal reserve: follow-up activity is released on drain without a second result', async () => {
  const { EventEmitter } = await import('node:events');
  const { DaemonOutputWriter } = await import('../../utils/daemon-output-writer.js');
  const {
    deliverProcessEvent,
    getProcessEventQueueStats,
    resetProcessEventQueueForTests,
  } = await import('../../utils/daemon-process-events.js');
  const original = process.stdout._safeWriteLine;
  const events = [];
  const stream = new EventEmitter();
  stream.write = (line, encoding, callback) => { events.push(JSON.parse(line)); callback?.(); return true; };
  let buffered = 0;
  const writer = new DaemonOutputWriter(stream, { getWritableLength: () => buffered });
  process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
  const ctl = createControlledQuery();
  const runtime = { sessionId: 'retry-activity', runtimeSessionEpoch: 'epoch-retry', query: ctl.query };
  const activity = () => events.filter(e => e.event === 'claude_follow_up_activity'
    && e.sessionId === 'retry-activity' && e.runtimeSessionEpoch === 'epoch-retry').map(e => e.active);
  const reader = startPerpetualReader(runtime);
  try {
    ctl.deliver({ type: 'stream_event', event: { type: 'message_start' } });
    await settle();
    assert.deepEqual(activity(), [true]);
    buffered = 65 * 1024 * 1024;
    for (let index = 0; index < 256; index += 1) {
      assert.equal(deliverProcessEvent({
        type: 'daemon', event: 'durable_filler', sessionId: 'retry-activity', index,
      }, { durable: true, dedupeKey: `durable-filler:${index}` }).accepted, true);
    }
    assert.equal(getProcessEventQueueStats().durablePending, 256);
    ctl.deliver({ type: 'result', is_error: false });
    await settle();
    assert.deepEqual(activity(), [true], 'the inactive state waits until the writer drains');
    buffered = 0;
    process.stdout.emit('drain');
    await settle();
    assert.equal(getProcessEventQueueStats().durablePending, 0);
    assert.deepEqual(activity(), [true, false], 'drain alone must release the composer');
    ctl.deliver({ type: 'result', is_error: false });
    await settle();
    assert.deepEqual(activity(), [true, false], 'a repeated result cannot duplicate the terminal state');
  } finally {
    runtime.closed = true;
    ctl.end();
    await reader;
    resetProcessEventQueueForTests();
    writer.close();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
  }
});
