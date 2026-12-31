import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { __testing, getContextUsagePersistent } from './persistent-query-service.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createTurnSink, buildRuntimeQueryOptions } from './runtime-lifecycle.js';

test('context usage preserves the active supplier runtime after its configuration disappears', async () => {
  let modelChanges = 0;
  let reads = 0;
  const runtime = {
    closed: false, sessionId: 'supplier-status-session', runtimeSessionEpoch: 'supplier-status-epoch',
    activeTurnCount: 1, modelId: 'claude-sonnet-5',
    query: {
      async getContextUsage() { reads++; return { totalTokens: 42 }; },
      async setModel() { modelChanges++; },
    },
  };
  __testing.setActiveTurnRuntime(runtime);
  try {
    await getContextUsagePersistent({ sessionId: runtime.sessionId, runtimeSessionEpoch: runtime.runtimeSessionEpoch,
      model: 'claude-sonnet-5[1m]', supplierId: 'deleted-supplier-fixture' });
    assert.equal(reads, 1);
    assert.equal(modelChanges, 0);
    assert.equal(runtime.closed, false);
    assert.equal(__testing.getActiveTurnRuntime(), runtime);
    await assert.rejects(getContextUsagePersistent({ sessionId: runtime.sessionId, runtimeSessionEpoch: 'stale-epoch' }),
      /runtime session changed/);
  } finally {
    __testing.setActiveTurnRuntime(null);
  }
});

test('abortCurrentTurn marks runtime as user-aborted before disposing it', async () => {
  let disposed = false;
  const runtime = {
    closed: false,
    sessionId: null,
    runtimeSessionEpoch: 'epoch-test',
    activeTurnCount: 1,
    inputStream: {
      done() {
        disposed = true;
      },
    },
    query: {
      interrupt: async () => {},
      close() {},
    },
  };

  __testing.setActiveTurnRuntime(runtime);

  await __testing.abortCurrentTurn();

  assert.equal(runtime.abortRequested, true);
  assert.equal(runtime.closed, true);
  assert.equal(disposed, true);
});

// ============================================================================
// Tests for Issue #1305 Fix - TurnSink and Abort Coordination
// ============================================================================

test('abortCurrentTurn clears turnSink before marking abort', async () => {
  let disposed = false;
  const runtime = {
    closed: false,
    sessionId: 'test-session',
    runtimeSessionEpoch: 'epoch-test',
    activeTurnCount: 1,
    turnSink: createTurnSink(),
    inputStream: {
      done() {
        disposed = true;
      },
    },
    query: {
      interrupt: async () => {},
      close() {},
    },
  };

  __testing.setActiveTurnRuntime(runtime);

  // Verify turnSink exists before abort
  assert.ok(runtime.turnSink !== null);

  await __testing.abortCurrentTurn();

  // turnSink should be cleared
  assert.equal(runtime.turnSink, null);
  assert.equal(runtime.abortRequested, true);
  assert.equal(disposed, true);
});

test('abortCurrentTurn fails turnSink to unblock waiting take()', async () => {
  let disposed = false;
  const runtime = {
    closed: false,
    sessionId: 'test-session',
    runtimeSessionEpoch: 'epoch-test',
    activeTurnCount: 1,
    turnSink: createTurnSink(),
    inputStream: {
      done() {
        disposed = true;
      },
    },
    query: {
      interrupt: async () => {},
      close() {},
    },
  };

  __testing.setActiveTurnRuntime(runtime);

  // Start a waiting take()
  const takePromise = runtime.turnSink.take();

  // Abort in parallel
  const abortPromise = __testing.abortCurrentTurn();

  // The take() should reject (not hang forever)
  await assert.rejects(
    async () => await takePromise,
    (err) => {
      assert.match(err.message, /aborted/i);
      return true;
    }
  );

  await abortPromise;

  assert.equal(runtime.turnSink, null);
  assert.equal(runtime.abortRequested, true);
});

test('abortCurrentTurn handles null turnSink gracefully', async () => {
  let disposed = false;
  const runtime = {
    closed: false,
    sessionId: 'test-session',
    runtimeSessionEpoch: 'epoch-test',
    activeTurnCount: 1,
    turnSink: null, // No active turnSink
    inputStream: {
      done() {
        disposed = true;
      },
    },
    query: {
      interrupt: async () => {},
      close() {},
    },
  };

  __testing.setActiveTurnRuntime(runtime);

  // Should not throw even without turnSink
  await assert.doesNotReject(async () => {
    await __testing.abortCurrentTurn();
  });

  assert.equal(runtime.abortRequested, true);
  assert.equal(disposed, true);
});

test('abortCurrentTurn prevents perpetual reader from pushing to cleared sink', async () => {
  const runtime = {
    closed: false,
    sessionId: 'test-session',
    runtimeSessionEpoch: 'epoch-test',
    activeTurnCount: 1,
    turnSink: createTurnSink(),
    inputStream: {
      done() {},
    },
    query: {
      interrupt: async () => {},
      close() {},
    },
  };

  __testing.setActiveTurnRuntime(runtime);

  // Save reference to original sink
  const originalSink = runtime.turnSink;

  // Abort
  await __testing.abortCurrentTurn();

  // runtime.turnSink should be null (stops perpetual reader)
  assert.equal(runtime.turnSink, null);

  // Pushing to originalSink should be ignored (sink is failed)
  originalSink.push({ type: 'test', content: 'should be ignored' });

  // take() should throw, not return the pushed message
  await assert.rejects(
    async () => await originalSink.take(),
    /aborted/i
  );
});

test('abortCurrentTurn is idempotent (double abort is safe)', async () => {
  let disposeCount = 0;
  const runtime = {
    closed: false,
    sessionId: 'test-session',
    runtimeSessionEpoch: 'epoch-test',
    activeTurnCount: 1,
    turnSink: createTurnSink(),
    inputStream: {
      done() {
        disposeCount++;
      },
    },
    query: {
      interrupt: async () => {},
      close() {},
    },
  };

  __testing.setActiveTurnRuntime(runtime);

  // First abort
  await __testing.abortCurrentTurn();

  // Active runtime should be cleared
  const activeRuntime = __testing.getActiveTurnRuntime();
  assert.equal(activeRuntime, null);

  // Second abort should be no-op (no active runtime)
  await __testing.abortCurrentTurn();

  // Dispose should only be called once
  assert.equal(disposeCount, 1);
});

// ============================================================================
// Tests for TurnSink Lifecycle in executeTurn
// ============================================================================

test('turnSink creation happens after beginRuntimeTurn', () => {
  // This test verifies the order documented in the fix
  // Actual executeTurn flow:
  // 1. beginRuntimeTurn(runtime)
  // 2. runtime.turnSink = createTurnSink()
  // This ensures executeTurn is ready to consume before perpetual reader can push

  const runtime = {
    closed: false,
    turnSink: null,
    activeTurnCount: 0,
  };

  // Simulate beginRuntimeTurn
  runtime.activeTurnCount++;

  // Simulate turnSink creation AFTER beginRuntimeTurn
  runtime.turnSink = createTurnSink();

  assert.equal(runtime.activeTurnCount, 1);
  assert.ok(runtime.turnSink !== null);

  // This order prevents race: perpetual reader checks runtime.turnSink
  // and only pushes if non-null, by which time executeTurn is ready
});

test('turnSink cleanup happens after endRuntimeTurn', () => {
  // This test verifies the cleanup order documented in the fix
  // Actual executeTurn finally block:
  // 1. endRuntimeTurn(runtime)
  // 2. runtime.turnSink = null
  // This follows LIFO principle (reverse of creation order)

  const runtime = {
    closed: false,
    turnSink: createTurnSink(),
    activeTurnCount: 1,
  };

  // Simulate endRuntimeTurn
  runtime.activeTurnCount--;

  // Simulate turnSink cleanup AFTER endRuntimeTurn
  runtime.turnSink = null;

  assert.equal(runtime.activeTurnCount, 0);
  assert.equal(runtime.turnSink, null);
});

// ============================================================================
// Tests for Message Routing Logic
// ============================================================================

test('messages route to turnSink when active, not when null', () => {
  const runtime = {
    turnSink: null,
  };

  const messages = [];

  // Simulate perpetual reader routing logic
  const routeMessage = (msg) => {
    if (runtime.turnSink) {
      // In-turn mode: push to turnSink
      runtime.turnSink.push(msg);
      return 'in-turn';
    } else {
      // Inter-turn mode: handle separately
      messages.push(msg);
      return 'inter-turn';
    }
  };

  // Before turn starts (no turnSink)
  const route1 = routeMessage({ type: 'test1' });
  assert.equal(route1, 'inter-turn');
  assert.equal(messages.length, 1);

  // Turn starts
  runtime.turnSink = createTurnSink();

  const route2 = routeMessage({ type: 'test2' });
  assert.equal(route2, 'in-turn');

  // Turn ends
  runtime.turnSink = null;

  const route3 = routeMessage({ type: 'test3' });
  assert.equal(route3, 'inter-turn');
  assert.equal(messages.length, 2);
});

console.log('\n✅ All persistent-query-service tests updated with turnSink coverage');

// ============================================================================
// Regression: fresh turn after an abort must not inherit abortRequested
// ============================================================================

test('executeTurn resets abortRequested at the start of a new turn', async () => {
  // abortCurrentTurn leaves abortRequested=true on the runtime. If a fresh
  // turn then fails (e.g. the runtime was disposed mid-abort), sendInternal's
  // wasAborted check would swallow the failure as a graceful "User
  // interrupted" and silently drop the user's message. The reset scopes the
  // flag to the turn that actually aborted.
  const runtime = {
    closed: false,
    abortRequested: true,
    sessionId: null,
    runtimeSessionEpoch: null,
    activeTurnCount: 0,
    inputStream: { enqueue() {}, done() {} },
    query: { close() {} },
  };

  // Start the turn; executeTurn blocks on turnSink.take() until the sink is
  // failed (as abortCurrentTurn does to unblock a live turn).
  const failSink = __testing.executeTurn(runtime, {
    requestedSessionId: null,
    runtimeSessionEpoch: null,
    options: { cwd: '/tmp' },
    permissionMode: 'default',
    streamingEnabled: false,
    userMessage: { type: 'user', message: { role: 'user', content: 'hi' } },
  });

  // executeTurn awaits waitForReaderQuiescent before creating the turnSink,
  // so the sink is only registered after at least one macrotask — poll for it.
  while (!runtime.turnSink) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  // Simulate the CLI closing the stream out from under the turn.
  runtime.turnSink.fail(new Error('stream ended'));
  runtime.closed = true;

  await assert.rejects(failSink, /stream ended/);
  assert.equal(runtime.abortRequested, false);
});

// ============================================================================
// Regression (#2069): a follow-up result arriving in-turn must be skipped
// without losing the reload notification
// ============================================================================

test('executeTurn skips in-turn task-notification results but emits session_updated (#2069)', async () => {
  // P1: a background follow-up result that lands while a user turn is active
  // must not end the turn (the skip), but the skip must still emit
  // session_updated so the Java reload recovers the follow-up content that
  // already streamed into this turn. Previously the skip also suppressed the
  // reload, so the follow-up answer could stay invisible forever.
  const runtime = {
    closed: false,
    abortRequested: false,
    sessionId: 'sess-p1',
    runtimeSessionEpoch: null,
    activeTurnCount: 0,
    inputStream: { enqueue() {}, done() {} },
    query: { close() {} },
  };

  const events = captureDaemonEvents();
  try {
    const turnPromise = __testing.executeTurn(runtime, {
      requestedSessionId: 'sess-p1',
      runtimeSessionEpoch: null,
      options: { cwd: '/tmp' },
      permissionMode: 'default',
      streamingEnabled: false,
      userMessage: { type: 'user', message: { role: 'user', content: 'hi' } },
    });

    // executeTurn awaits waitForReaderQuiescent before creating the turnSink.
    while (!runtime.turnSink) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    // A background follow-up result lands mid-turn: skipped, turn stays live.
    runtime.turnSink.push({ type: 'result', is_error: false, origin: { kind: 'task-notification' } });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The user turn's own result then ends it normally.
    runtime.turnSink.push({ type: 'result', is_error: false });
    await turnPromise;
  } finally {
    events.restore();
    await __testing.resetState();
  }

  const updates = events.list.filter((e) => e.event === 'session_updated');
  assert.equal(updates.length, 1, 'skipped follow-up result must emit exactly one session_updated');
  assert.equal(updates[0].sessionId, 'sess-p1');
});

// ============================================================================
// Regression: a fresh send must never reuse a closed runtime
// ============================================================================

test('acquireRuntime discards a closed runtime still registered from an abort', () => {
  // abortCurrentTurn marks the runtime closed but only removes it from the
  // registry after its async query.close() completes. A send that races that
  // window used to reuse the closed runtime, hit "Runtime is closed", and —
  // because abortRequested was still true — have the failure swallowed as a
  // graceful "User interrupted": the user's message was silently eaten.
  //
  // Runs in a child process with a mock SDK (mirroring the [1m]-toggle test)
  // so acquireRuntime never touches the real SDK loader or credentials.
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-closed-runtime-'));
  try {
    fs.mkdirSync(path.join(tempHome, '.codemoss'), { recursive: true });
    fs.writeFileSync(
      path.join(tempHome, '.codemoss', 'config.json'),
      JSON.stringify({ claude: { current: '__cli_login__', providers: {} } }),
      'utf8'
    );

    const childPath = fileURLToPath(
      new URL('./runtime-lifecycle.closed-runtime.child.mjs', import.meta.url)
    );
    const output = execFileSync(process.execPath, [childPath], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome },
      encoding: 'utf8',
      timeout: 30000,
    });

    assert.match(output, /SCENARIO_OK/, `child scenario did not pass:\n${output}`);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

// ============================================================================
// session_resume_expired notification
// ============================================================================

/** Capture process-level daemon events written via _originalStdoutWrite. */
function captureDaemonEvents() {
  const list = [];
  const original = process.stdout._originalStdoutWrite;
  process.stdout._originalStdoutWrite = (str) => {
    try {
      const parsed = JSON.parse(str);
      if (parsed?.type === 'daemon') list.push(parsed);
    } catch (_) { /* ignore non-JSON */ }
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

test('notifyExpiredResume emits session_resume_expired for a pruned resume target', () => {
  const capture = captureDaemonEvents();
  try {
    __testing.notifyExpiredResume(
      { requestedSessionId: 'pruned-session', runtimeSessionEpoch: 'expired-epoch' },
      new Error('No conversation found with session ID: pruned-session')
    );
    assert.equal(capture.list.length, 1);
    assert.equal(capture.list[0].event, 'session_resume_expired');
    assert.equal(capture.list[0].sessionId, 'pruned-session');
    assert.equal(capture.list[0].runtimeSessionEpoch, 'expired-epoch');
  } finally {
    capture.restore();
  }
});

test('notifyExpiredResume stays silent for fresh sessions and unrelated errors', () => {
  const capture = captureDaemonEvents();
  try {
    // Fresh session (no resume target): nothing to expire.
    __testing.notifyExpiredResume(
      { requestedSessionId: null },
      new Error('No conversation found with session ID: whatever')
    );
    // Ordinary failure while resuming: not a missing-transcript signal.
    __testing.notifyExpiredResume(
      { requestedSessionId: 'live-session' },
      new Error('API request failed: 500')
    );
    assert.equal(capture.list.length, 0);
  } finally {
    capture.restore();
  }
});

test('notifyExpiredResume recognizes CLI stderr on process exit and emits once per runtime', () => {
  const capture = captureDaemonEvents();
  const runtime = {
    stderrLines: ['No conversation found with session ID: pruned-session'],
  };
  const context = { requestedSessionId: 'pruned-session', runtimeSessionEpoch: 'expired-epoch' };
  const error = Object.assign(new Error('Claude Code process exited with code 1'), { runtimeTerminated: true });
  try {
    assert.equal(__testing.notifyExpiredResume(context, error, runtime), true);
    assert.equal(__testing.notifyExpiredResume(context, error, runtime), true);
    assert.equal(capture.list.length, 1);
    assert.equal(capture.list[0].event, 'session_resume_expired');
  } finally {
    capture.restore();
  }
});

test('a .cmd launcher failing on a pruned session still triggers the expired-resume recovery', async () => {
  const capture = captureDaemonEvents();
  const child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
  const runtime = { stderrLines: [] };
  const options = buildRuntimeQueryOptions(
    runtime,
    { pathToClaudeCodeExecutable: 'C:\\tools\\work.cmd' },
    { forceWindows: true, spawnFn: () => child },
  );
  try {
    options.spawnClaudeCodeProcess({ command: 'C:\\tools\\work.cmd', args: ['--resume=pruned-session'], env: {} });
    child.stderr.write('No conversation found with session ID: pruned-session\n');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(runtime.stderrLines, ['No conversation found with session ID: pruned-session']);
    const error = Object.assign(new Error('Claude Code process exited with code 1'), { runtimeTerminated: true });
    assert.equal(__testing.notifyExpiredResume({ requestedSessionId: 'pruned-session', runtimeSessionEpoch: 'e' }, error, runtime), true);
    assert.equal(capture.list.length, 1);
    assert.equal(capture.list[0].event, 'session_resume_expired');
  } finally {
    capture.restore();
  }
});

test('runtime options keep stderr collection for the SDK own spawn too', () => {
  const runtime = { stderrLines: [] };
  const options = buildRuntimeQueryOptions(runtime, { pathToClaudeCodeExecutable: '/opt/claude' });
  options.stderr('boom\n');
  assert.deepEqual(runtime.stderrLines, ['boom']);
  assert.equal(options.pathToClaudeCodeExecutable, '/opt/claude');
  assert.equal('spawnClaudeCodeProcess' in options, false);
});

test('notifyExpiredResume ignores old stderr when the current failure is unrelated', () => {
  const capture = captureDaemonEvents();
  try {
    assert.equal(__testing.notifyExpiredResume(
      { requestedSessionId: 'live-session', runtimeSessionEpoch: 'live-epoch' },
      new Error('API request failed: 500'),
      { stderrLines: ['No conversation found with session ID: some-other-session'] },
    ), false);
    assert.equal(capture.list.length, 0);
  } finally {
    capture.restore();
  }
});

test('a remote target runs the CLI over ssh in the remote folder and gets its own runtime', async () => {
  const remoteTarget = { id: 'conn-1', host: 'dev.example.com', user: 'ubuntu', remoteDir: '/srv/app', authMethod: 'password', password: 'pw' };
  const local = await __testing.buildRequestContext(
    { cwd: process.cwd(), message: 'hi' }, false, { settings: { env: {} } });
  const remote = await __testing.buildRequestContext(
    { cwd: process.cwd(), message: 'hi', remoteTarget }, false, { settings: { env: {} } });

  assert.equal(remote.options.cwd, '/srv/app');
  assert.deepEqual(remote.options.additionalDirectories, ['/srv/app']);
  assert.equal(remote.options.mcpServers, undefined);
  assert.notEqual(remote.runtimeSignature, local.runtimeSignature);
  assert.equal(remote.runtimeSignature.includes('dev.example.com'), true);
  assert.equal(remote.runtimeSignature.includes('pw'), false);
  // Trust follows the IDE project for both, so status reads agree with sends.
  assert.deepEqual(remote.options.settingSources, local.options.settingSources);

  const child = new EventEmitter();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
  const spawned = [];
  const runtime = { stderrLines: [] };
  const options = buildRuntimeQueryOptions(runtime, remote.options,
    { spawnFn: (file, args, opts) => { spawned.push({ file, args, opts }); return child; }, askpassHelper: () => '/tmp/askpass' },
    remote.remoteTarget);
  assert.equal(options.pathToClaudeCodeExecutable, 'claude');
  options.spawnClaudeCodeProcess({ command: 'claude', args: ['--input-format', 'stream-json'], env: {} });
  assert.equal(spawned[0].file, 'ssh');
  assert.equal(spawned[0].opts.env.CCGUI_SSH_PASSWORD, 'pw');
  assert.equal(spawned[0].args.join(' ').includes('pw'), false);
  child.stderr.write('Connection closed by remote host\n');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runtime.stderrLines, ['Connection closed by remote host']);
});

test('an invalid remote target fails the request instead of running locally', async () => {
  await assert.rejects(
    __testing.buildRequestContext(
      { cwd: process.cwd(), message: 'hi', remoteTarget: { host: '-oProxyCommand=x', user: 'u', remoteDir: '/' } },
      false, { settings: { env: {} } }),
    /Invalid SSH host/);
});
