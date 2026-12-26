import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFakePi } from './testing/fake-pi-cli.mjs';
import {
  abortTurnPersistent,
  getCapabilities,
  getRuntimeSnapshot,
  resetRuntimePersistent,
  sendMessagePersistent,
  steerPersistent,
  __testing,
} from './persistent-pi-service.js';

const tempDir = mkdtempSync(join(tmpdir(), 'pi-rpc-test-'));
process.env.PI_CLI_PATH = installFakePi(tempDir);
const modelLog = join(tempDir, 'model.jsonl');
process.env.FAKE_PI_MODEL_LOG = modelLog;
function modelInputs() {
  return existsSync(modelLog) ? readFileSync(modelLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}

const BASE = {
  turnId: 'turn-1',
  channelId: 'channel-1',
  runtimeSessionEpoch: 'epoch-1',
  cwd: process.cwd(),
};

function withTimeout(promise, ms = 5_000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('condition timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  await __testing.resetAll();
  rmSync(modelLog, { force: true });
  delete process.env.FAKE_PI_VERSION;
  delete process.env.FAKE_PI_START_ERROR;
});

test('send reuses one persistent runtime and emits the PI session id', async () => {
  const first = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'hello',
  }));
  assert.equal(first.outcome, 'completed');

  const runtime = __testing.getRuntime(BASE);
  assert.ok(runtime);
  assert.equal(runtime.sessionId, 'fake-session-1');
  const firstPid = runtime.child.pid;

  const second = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    message: 'second turn',
  }));
  assert.equal(second.outcome, 'completed');
  assert.equal(__testing.getRuntime(BASE), runtime);
  assert.equal(runtime.child.pid, firstPid);
  assert.equal(getRuntimeSnapshot().runtimeCount, 1);
});

test('handled prompt completes without waiting for agent_settled', async () => {
  const result = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'HANDLED',
  }));
  assert.equal(result.outcome, 'completed');
  assert.equal(getRuntimeSnapshot().activeTurnCount, 0);
});

test('first turn emits the session id before stream start', async () => {
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => {
    lines.push(args.join(' '));
  };
  try {
    const result = await withTimeout(sendMessagePersistent({
      ...BASE,
      sessionId: '',
      message: 'hello',
    }));
    assert.equal(result.outcome, 'completed');
  } finally {
    console.log = originalLog;
  }

  const sessionIndex = lines.indexOf('[SESSION_ID] fake-session-1');
  const streamIndex = lines.indexOf('[STREAM_START]');
  assert.ok(sessionIndex >= 0, 'session id marker was emitted');
  assert.ok(streamIndex > sessionIndex, 'stream start follows session id');
  assert.equal(lines.filter((line) => line === '[STREAM_START]').length, 1);
});

test('capability probe triggered by stream start sees the live turn', async () => {
  let capabilityProbe = null;
  const originalLog = console.log;
  console.log = (...args) => {
    if (args[0] === '[STREAM_START]' && !capabilityProbe) {
      capabilityProbe = getCapabilities({
        ...BASE,
        sessionId: 'fake-session-1',
      });
    }
  };
  try {
    const sending = sendMessagePersistent({
      ...BASE,
      sessionId: '',
      message: 'WAIT_FOR_STEER',
    });
    await waitFor(() => capabilityProbe !== null);
    const caps = await withTimeout(capabilityProbe);
    assert.equal(caps.steer, true);
    assert.equal(caps.runtimeSessionEpoch, 'epoch-1');
    assert.equal(caps.sessionId, 'fake-session-1');
    await abortTurnPersistent({ ...BASE, sessionId: 'fake-session-1' });
    await withTimeout(sending);
  } finally {
    console.log = originalLog;
  }
});

test('capability probe and native steer fold by exact text', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const caps = await getCapabilities({
    ...BASE,
    sessionId: 'fake-session-1',
  });
  assert.equal(caps.steer, true);
  assert.equal(caps.runtimeSessionEpoch, 'epoch-1');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-1',
    message: 'Change plan',
  });
  assert.deepEqual(accepted, {
    accepted: true,
    steerId: 'steer-1',
    disposition: 'queued',
  });

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'completed');
  const folded = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-1' && event.status === 'folded');
  assert.ok(folded);
  assert.equal(folded.sessionId, 'fake-session-1');
  assert.equal(folded.runtimeSessionEpoch, 'epoch-1');
  assert.equal(folded.atResult, false);
});

test('expanded initial prompt does not swallow an equal-text steer', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'EXPANDED_PROMPT',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-expanded',
    message: 'EXPANDED_PROMPT',
  });
  assert.equal(accepted.accepted, true);

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'completed');
  const folded = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-expanded' && event.status === 'folded');
  assert.ok(folded);
});

test('handled input cannot establish a native queued fold', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'HANDLED_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-handled',
    message: 'HANDLED_STEER',
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.disposition, 'handled');

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'completed');
  const folded = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-handled' && event.status === 'folded');
  assert.equal(folded, undefined);
});

test('unmatched steer settles as delivery_unknown at turn end', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-nofold',
    message: 'NO_FOLD',
  });
  assert.equal(accepted.accepted, true);

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'completed');
  assert.equal(events.some((event) => event.event === 'steer_result'
    && event.steerId === 'steer-nofold' && event.status === 'folded'), false);
  const terminal = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-nofold');
  assert.ok(terminal);
  assert.equal(terminal.status, 'undelivered');
  assert.equal(terminal.reason, 'delivery_unknown');
  assert.equal(__testing.getRuntime(BASE).pendingSteers.length, 0);

  const duplicate = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-nofold',
    message: 'NO_FOLD',
  });
  assert.equal(duplicate.reason, 'duplicate_steer_id');
});

test('steer does not cross into a newer turn after its target settles', async () => {
  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'STEER_AFTER_SETTLE',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const result = await withTimeout(steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-stale-turn',
    message: 'KEEP_QUEUED',
  }));

  assert.deepEqual(result, {
    accepted: false,
    steerId: 'steer-stale-turn',
    reason: 'no_active_turn',
  });
  assert.equal((await withTimeout(sending)).outcome, 'completed');
});

test('clear_queue before abort reports removed steering as cancelled', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-abort',
    message: 'KEEP_QUEUED',
  });
  assert.equal(accepted.accepted, true);

  const aborted = await abortTurnPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
  });
  assert.equal(aborted.stopped, true);

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'cancelled');
  const undelivered = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-abort');
  assert.ok(undelivered);
  assert.equal(undelivered.status, 'undelivered');
  assert.equal(undelivered.reason, 'cancelled');
});

test('late steer success cannot override clear_queue undelivered', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const steering = steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-slow',
    message: 'SLOW_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.queue?.steering?.includes('SLOW_STEER'));

  const aborted = await abortTurnPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
  });
  assert.equal(aborted.stopped, true);

  const steerResult = await withTimeout(steering);
  assert.deepEqual(steerResult, {
    accepted: false,
    steerId: 'steer-slow',
    reason: 'no_active_turn',
  });
  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'cancelled');

  const terminal = events.filter((event) => event.event === 'steer_result'
    && event.steerId === 'steer-slow');
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].status, 'undelivered');
  assert.equal(terminal[0].reason, 'cancelled');
  assert.equal(getRuntimeSnapshot().activeTurnCount, 0);
});

test('steer response timeout stays unconfirmed and reconciles through abort', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));
  __testing.setSteerRequestTimeoutMs(100);

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const steering = await withTimeout(steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-timeout',
    message: 'TIMEOUT_STEER',
  }));
  assert.deepEqual(steering, {
    accepted: true,
    steerId: 'steer-timeout',
    disposition: 'queued',
    deliveryUnconfirmed: true,
  });
  assert.equal(__testing.getRuntime(BASE).pendingSteers.length, 1);

  await abortTurnPersistent({ ...BASE, sessionId: 'fake-session-1' });
  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'cancelled');
  const undelivered = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-timeout');
  assert.ok(undelivered);
  assert.equal(undelivered.status, 'undelivered');
  assert.equal(undelivered.reason, 'cancelled');
});

test('runtime crash during an in-flight steer rejects without an unconfirmed accept', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'CRASH_ON_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const steering = await withTimeout(steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-crash-inflight',
    message: 'CRASH_ON_STEER',
  }));
  assert.deepEqual(steering, {
    accepted: false,
    steerId: 'steer-crash-inflight',
    reason: 'no_active_turn',
  });

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'error');
  const terminal = events.filter((event) => event.event === 'steer_result'
    && event.steerId === 'steer-crash-inflight');
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].status, 'undelivered');
  assert.equal(terminal[0].reason, 'runtime_closed');
});

test('runtime crash reports an accepted pending steer as undelivered', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'CRASH_AFTER_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-crash',
    message: 'CRASH_AFTER_STEER',
  });
  assert.equal(accepted.accepted, true);

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'error');
  const undelivered = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-crash' && event.status === 'undelivered');
  assert.ok(undelivered);
  assert.equal(undelivered.reason, 'runtime_closed');
});

test('resetRuntime reports an accepted pending steer as undelivered', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-reset',
    message: 'KEEP_QUEUED',
  });
  assert.equal(accepted.accepted, true);

  const reset = await resetRuntimePersistent(BASE);
  assert.equal(reset.reset, 1);
  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'cancelled');
  const undelivered = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-reset' && event.status === 'undelivered');
  assert.ok(undelivered);
  assert.equal(undelivered.reason, 'runtime_closed');
});

test('interactive extension UI is cancelled so the turn cannot stall', async () => {
  const result = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'EXTENSION_UI',
  }), 3_000);
  assert.equal(result.outcome, 'completed');
});

test('U+2028 and U+2029 inside JSON strings do not split stdout records', async () => {
  const result = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'UNICODE_SEPARATOR',
  }), 3_000);
  assert.equal(result.outcome, 'completed');
});

test('session mismatch and duplicate steer ids are rejected', async () => {
  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const wrongSession = await steerPersistent({
    ...BASE,
    sessionId: 'other-session',
    steerId: 'steer-wrong',
    message: 'KEEP_QUEUED',
  });
  assert.equal(wrongSession.reason, 'session_mismatch');

  const wrongCaps = await getCapabilities({
    ...BASE,
    sessionId: 'other-session',
  });
  assert.equal(wrongCaps.steer, false);
  assert.equal(wrongCaps.reason, 'session_mismatch');

  const first = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-dup',
    message: 'KEEP_QUEUED',
  });
  assert.equal(first.accepted, true);
  const duplicate = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-dup',
    message: 'KEEP_QUEUED',
  });
  assert.equal(duplicate.reason, 'duplicate_steer_id');

  await abortTurnPersistent({ ...BASE, sessionId: 'fake-session-1' });
  await withTimeout(sending);
});

test('concurrent duplicate steer ids claim the attempt once', async () => {
  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const params = {
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-concurrent',
    message: 'KEEP_QUEUED',
  };
  const results = await withTimeout(Promise.all([
    steerPersistent(params),
    steerPersistent(params),
  ]));
  assert.equal(results.filter((result) => result.accepted === true).length, 1);
  assert.equal(results.filter((result) => result.reason === 'duplicate_steer_id').length, 1);
  assert.equal(
    __testing.getRuntime(BASE).pendingSteers
      .filter((record) => record.steerId === 'steer-concurrent').length,
    1,
  );

  await abortTurnPersistent({ ...BASE, sessionId: 'fake-session-1' });
  await withTimeout(sending);
});

test('resetRuntime stops the selected runtime', async () => {
  await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'hello',
  }));
  assert.equal(getRuntimeSnapshot().runtimeCount, 1);

  const reset = await resetRuntimePersistent(BASE);
  assert.equal(reset.reset, 1);
  assert.equal(getRuntimeSnapshot().runtimeCount, 0);
});

after(() => {
  delete process.env.FAKE_PI_MODEL_LOG;
  rmSync(tempDir, { recursive: true, force: true });
});

const resumed = { ...BASE, sessionId: 'fake-session-1' };
async function startTurn(turnId = BASE.turnId) {
  const done = sendMessagePersistent({ ...resumed, turnId, message: 'WAIT_FOR_STEER' });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');
  return { done };
}

for (const trigger of ['DELAY_STOP', 'DELAY_END']) {
  test(trigger + ' cannot inject delayed input into the next model request', async () => {
    const { done } = await startTurn();
    const steering = steerPersistent({ ...resumed, steerId: 'slow', message: trigger });
    if (trigger === 'DELAY_STOP') {
      await waitFor(() => __testing.getRuntime(BASE)?.pendingSteers.length);
      assert.equal((await abortTurnPersistent(resumed)).stopped, true);
    }
    await withTimeout(Promise.all([steering, done]));
    await new Promise(resolve => setTimeout(resolve, 200));
    const next = await sendMessagePersistent({ ...resumed, turnId: 'turn-2', message: 'next' });
    assert.equal(next.outcome, 'completed');
    assert.deepEqual(modelInputs(), ['WAIT_FOR_STEER', 'next']);
  });
}

test('stop during startup prevents any prompt write', async () => {
  const sending = sendMessagePersistent({ ...resumed, message: 'never' });
  const stop = await abortTurnPersistent(resumed);
  assert.equal((await withTimeout(sending)).outcome, 'cancelled');
  assert.equal(stop.stopped, true);
  assert.deepEqual(modelInputs(), []);
});

test('a mismatched resume never writes a prompt and startup details are redacted', async () => {
  const result = await sendMessagePersistent({ ...BASE, sessionId: 'other', message: 'never' });
  assert.equal(result.outcome, 'error');
  assert.deepEqual(modelInputs(), []);
  process.env.FAKE_PI_START_ERROR = '1';
  const failed = await sendMessagePersistent({ ...resumed, message: 'never' });
  assert.match(failed.error, /session not found/i);
  assert.doesNotMatch(failed.error, /private|sensitive-detail/);
});

test('a delayed click and a mismatched stop cannot target the next turn', async () => {
  const first = await startTurn();
  const caps = await getCapabilities(resumed);
  assert.equal(caps.turnId, BASE.turnId);
  await abortTurnPersistent(resumed);
  await first.done;
  const second = await startTurn('turn-2');
  const target = { ...resumed, turnId: 'turn-2' };
  assert.equal((await abortTurnPersistent({ ...target, sessionId: 'wrong' })).stopped, false);
  assert.equal((await abortTurnPersistent(resumed)).stopped, false);
  assert.equal((await steerPersistent({ ...resumed, steerId: 'late', message: 'old' })).accepted, false);
  assert.equal((await steerPersistent({ ...target, turnId: '', steerId: 'empty', message: 'old' })).accepted, false);
  await abortTurnPersistent(target);
  await second.done;
  assert.deepEqual(modelInputs(), ['WAIT_FOR_STEER', 'WAIT_FOR_STEER']);
});

test('old Pi uses print mode without exposing steer', async () => {
  process.env.FAKE_PI_VERSION = '0.80.3';
  assert.equal((await withTimeout(sendMessagePersistent({ ...BASE, message: 'plain' }))).outcome, 'completed');
  assert.deepEqual(modelInputs(), ['print:plain']);
  assert.equal((await getCapabilities(resumed)).steer, false);
});

test('handled duplicate does not receive the queued duplicate receipt', async () => {
  const events = [];
  __testing.setSteerEventSink(event => events.push(event));
  const { done } = await startTurn();
  for (const steerId of ['consumed', 'queued']) {
    await steerPersistent({ ...resumed, steerId, message: 'identical' });
  }
  await withTimeout(done);
  assert.deepEqual(events.filter(event => event.status === 'folded').map(event => event.steerId), ['queued']);
  assert.equal(events.find(event => event.steerId === 'consumed').reason, 'delivery_unknown');
});

test('mixed steers preserve native order and reject incomplete attachments', async () => {
  const { done } = await startTurn();
  const image = { fileName: 'first.png', mediaType: 'image/png', data: 'YWJj' };
  const failed = await steerPersistent({ ...resumed, steerId: 'bad', message: 'never',
    attachments: [{ ...image, data: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') }] });
  assert.equal(failed.reason, 'attachment_failed');
  await Promise.all([
    steerPersistent({ ...resumed, steerId: 'one', message: 'KEEP_QUEUED first', attachments: [image] }),
    steerPersistent({ ...resumed, steerId: 'two', message: 'KEEP_QUEUED second' }),
  ]);
  const queued = __testing.getRuntime(BASE).queue.steering;
  assert.match(queued[0], /first\.png/);
  assert.equal(queued[1], 'KEEP_QUEUED second');
  await steerPersistent({ ...resumed, steerId: 'flush', message: 'FLUSH' });
  await withTimeout(done);
  assert.deepEqual(modelInputs(), ['WAIT_FOR_STEER', ...queued, 'FLUSH']);
});

test('modern Pi can retry after agent_end until agent_settled', async () => {
  const { done } = await startTurn();
  await steerPersistent({ ...resumed, steerId: 'retry', message: 'END_RETRY' });
  const runtime = __testing.getRuntime(BASE);
  assert.ok(runtime.activeTurn);
  assert.equal((await withTimeout(done)).outcome, 'completed');
});

test('ambiguous queued duplicates stay unconfirmed', async () => {
  const events = [];
  __testing.setSteerEventSink(event => events.push(event));
  const { done } = await startTurn();
  for (const steerId of ['one', 'two']) {
    await steerPersistent({ ...resumed, steerId, message: 'KEEP_QUEUED repeated' });
  }
  await steerPersistent({ ...resumed, steerId: 'flush', message: 'FLUSH' });
  await withTimeout(done);
  const duplicates = events.filter(event => event.steerId !== 'flush');
  assert.deepEqual(duplicates.map(event => event.reason), ['delivery_unknown', 'delivery_unknown']);
});

test('idle runtime expires and resumes the requested session', async () => {
  __testing.setIdleTimeoutMs(60);
  await sendMessagePersistent({ ...BASE, message: 'one' });
  assert.equal(getRuntimeSnapshot().streamingCount, 0);
  await waitFor(() => getRuntimeSnapshot().runtimeCount === 0);
  assert.equal((await sendMessagePersistent({ ...resumed, turnId: 'two', message: 'two' })).outcome, 'completed');
  assert.deepEqual(modelInputs(), ['one', 'two']);
});

test('a timed out prompt cannot execute after a successful next send', async () => {
  __testing.setPromptTimeoutMs(80);
  const result = await sendMessagePersistent({ ...resumed, message: 'DELAY_PROMPT' });
  assert.equal(result.outcome, 'error');
  assert.match(result.error, /timed out/);
  __testing.setPromptTimeoutMs(15000);
  await sendMessagePersistent({ ...resumed, turnId: 'two', message: 'next' });
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.deepEqual(modelInputs(), ['next']);
});

test('a blocked stdin write times out once and releases the runtime', async () => {
  await sendMessagePersistent({ ...resumed, message: 'warm' });
  const runtime = __testing.getRuntime(resumed);
  const original = runtime.child.stdin.write.bind(runtime.child.stdin);
  runtime.child.stdin.write = (data, ...args) => data.includes('"type":"prompt"') ? false : original(data, ...args);
  __testing.setPromptTimeoutMs(60);
  const failed = await withTimeout(sendMessagePersistent({ ...resumed, message: 'blocked' }));
  assert.equal(failed.outcome, 'error');
  __testing.setPromptTimeoutMs(15000);
  await sendMessagePersistent({ ...resumed, turnId: 'two', message: 'next' });
  assert.deepEqual(modelInputs(), ['warm', 'next']);
});
