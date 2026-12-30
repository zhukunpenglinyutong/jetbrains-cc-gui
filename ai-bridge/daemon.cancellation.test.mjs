import test from 'node:test';
import { installFakePi } from './services/pi/testing/fake-pi-cli.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const daemonPath = fileURLToPath(new URL('./daemon.js', import.meta.url));
const fakeQueryUrl = new URL('./services/claude/testing/scripted-query.js', import.meta.url).href;

for (const [mode, method] of [['success', 'claude.send'], ['success', 'claude.sendWithAttachments'], ['interrupt-failure', 'claude.send'], ['close-failure', 'claude.send'], ['queued', 'claude.send'], ['no-runtime', 'claude.send']]) {
  test(`daemon ${method} reports ${mode} on the original request, separately from Stop`, { timeout: 10_000 }, async () => {
    const fixtureHome = mkdtempSync(join(tmpdir(), 'cc-gui-daemon-cancel-'));
    const packageDir = join(fixtureHome, '.codemoss/dependencies/claude-sdk/node_modules/@anthropic-ai/claude-agent-sdk');
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(fixtureHome, '.codemoss/config.json'), JSON.stringify({ claude: { current: '__cli_login__', providers: {} } }));
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ type: 'module', main: 'sdk.mjs', version: '0.3.296' }));
    writeFileSync(join(packageDir, 'sdk.mjs'), `
      import { createScriptedQuery } from ${JSON.stringify(fakeQueryUrl)};
      export function query(args) {
        const query = createScriptedQuery(args);
        query.waitForInput().then(input => {
          console.log('[TEST_INPUT_RECEIVED]');
          if (input.message.content[0]?.text === 'complete') query.channel.enqueue({ type: 'result', is_error: false });
        });
        query.interrupt = async () => {
          if (${JSON.stringify(mode)} === 'interrupt-failure') throw new Error('native rejected interrupt');
        };
        const close = query.close;
        query.close = () => {
          close();
          if (${JSON.stringify(mode)} === 'close-failure') throw new Error('native cleanup failed');
        };
        return query;
      }
    `);
    const child = spawn(process.execPath, [daemonPath], {
      cwd: fixtureHome, env: { ...process.env, HOME: fixtureHome, USERPROFILE: fixtureHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout });
    const messages = [];
    const waiting = new Set();
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      messages.push(message);
      for (const waiter of waiting) {
        if (waiter.predicate(message)) {
          waiting.delete(waiter);
          clearTimeout(waiter.timeout);
          waiter.resolve(message);
        }
      }
    });
    function waitFor(predicate) {
      const message = messages.find(predicate);
      if (message) return Promise.resolve(message);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve };
        waiter.timeout = setTimeout(() => {
          waiting.delete(waiter);
          reject(new Error(`Daemon response timed out: ${stderr}`));
        }, 5000);
        waiting.add(waiter);
      });
    }
    try {
      await waitFor(message => message.type === 'daemon' && message.event === 'ready');
      if (mode === 'no-runtime') {
        const owner = { sessionId: 'already-reaped', runtimeSessionEpoch: 'old-epoch' };
        for (const id of ['stop', 'stop-again']) {
          child.stdin.write(JSON.stringify({ id, method: 'claude.abortTurn', params: owner }) + '\n');
          const response = await waitFor(message => message.id === id && message.done);
          assert.equal(response.success, true);
          assert.deepEqual(response.result, { stopped: false });
          assert.equal(response.error, undefined);
        }
        child.stdin.write(JSON.stringify({ id: 'missing-target', method: 'claude.abortTurn', params: {} }) + '\n');
        assert.equal((await waitFor(message => message.id === 'missing-target' && message.done)).success, false);
        return;
      }
      if (mode === 'queued') {
        const write = (...requests) => child.stdin.write(requests.map(request => JSON.stringify(request)).join('\n') + '\n');
        const owner = { cwd: fixtureHome, sessionId: 'cancel-session', runtimeSessionEpoch: 'cancel-epoch' };
        const other = { cwd: fixtureHome, sessionId: 'other-session', runtimeSessionEpoch: 'other-epoch' };
        write({ id: 'active', method, params: { ...other, message: 'keep working' } });
        await waitFor(message => message.id === 'active' && message.line?.includes('[TEST_INPUT_RECEIVED]'));
        write(
          { id: 'queued', method, params: { ...owner, message: 'cancel queued input' } },
          { id: 'wrong-stop', method: 'claude.abortTurn', params: { ...owner, runtimeSessionEpoch: 'stale' } },
        );
        const wrongStop = await waitFor(message => message.id === 'wrong-stop' && message.done);
        assert.equal(wrongStop.success, true);
        assert.deepEqual(wrongStop.result, { stopped: false });
        assert.equal(wrongStop.error, undefined);
        assert.equal(messages.some(message => message.id === 'queued' && message.done), false);
        write(
          { id: 'queued-stop', method: 'claude.abortTurn', params: owner },
          { id: 'later', method, params: { ...owner, message: 'complete' } },
        );
        const queuedResult = await waitFor(message => message.id === 'queued' && message.done);
        const queuedStop = await waitFor(message => message.id === 'queued-stop' && message.done);
        assert.equal(queuedResult.aborted, true);
        assert.equal(queuedResult.result.outcome, 'cancelled');
        assert.equal(queuedStop.success, true);
        assert.equal(messages.some(message => message.id === 'active' && message.done), false,
          'cancelling a queued owner must not clear the active request');
        write({ id: 'active-stop', method: 'claude.abortTurn', params: other });
        assert.equal((await waitFor(message => message.id === 'active' && message.done)).aborted, true);
        assert.equal((await waitFor(message => message.id === 'later' && message.done)).success, true,
          'a later send in the same epoch must survive the earlier Stop');
        assert.equal(messages.filter(message => message.id === 'queued' && message.done).length, 1);
        assert.equal(messages.some(message => message.id === 'queued' && message.line?.includes('[TEST_INPUT_RECEIVED]')), false);
        return;
      }
      child.stdin.write(JSON.stringify({ id: 'send', method, params: {
        cwd: fixtureHome, sessionId: 'cancel-session', runtimeSessionEpoch: 'cancel-epoch', message: 'keep working',
      } }) + '\n');
      await waitFor(message => message.id === 'send' && message.line?.includes('[TEST_INPUT_RECEIVED]'));
      child.stdin.write(JSON.stringify({ id: 'stop', method: 'claude.abortTurn', params: {
        sessionId: 'cancel-session', runtimeSessionEpoch: 'cancel-epoch',
      } }) + '\n');
      const [sendResult, stopResult] = await Promise.all([
        waitFor(message => message.id === 'send' && message.done),
        waitFor(message => message.id === 'stop' && message.done),
      ]);
      assert.equal(sendResult.success, false);
      assert.equal(stopResult.success, mode === 'success');
      if (mode === 'success') {
        assert.equal(sendResult.aborted, true);
        assert.equal(sendResult.result.outcome, 'cancelled');
        assert.deepEqual(stopResult.result, { stopped: true });
      } else {
        assert.equal(sendResult.aborted, undefined);
        assert.equal(sendResult.result.outcome, 'failed');
        assert.match(sendResult.error, /native (rejected interrupt|cleanup failed)/);
      }
    } finally {
      for (const waiter of waiting) clearTimeout(waiter.timeout);
      lines.close();
      child.kill('SIGTERM');
      await exited;
      rmSync(fixtureHome, { recursive: true, force: true });
    }
  });
}

// ============================================================================
// D12 — claude.steer / claude.getCapabilities bypass requests
// ============================================================================

function spawnSteerTestDaemon() {
  const fixtureHome = mkdtempSync(join(tmpdir(), 'cc-gui-daemon-steer-'));
  const packageDir = join(fixtureHome, '.codemoss/dependencies/claude-sdk/node_modules/@anthropic-ai/claude-agent-sdk');
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(fixtureHome, '.codemoss/config.json'), JSON.stringify({ claude: { current: '__cli_login__', providers: {} } }));
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ type: 'module', main: 'sdk.mjs', version: '0.3.296' }));
  writeFileSync(join(packageDir, 'sdk.mjs'), `
    import { createScriptedQuery } from ${JSON.stringify(fakeQueryUrl)};
    export function query(args) {
      const query = createScriptedQuery(args);
      query.waitForInput().then(input => {
        console.log('[TEST_INPUT_RECEIVED]');
        if (input.message.content[0]?.text === 'complete') query.channel.enqueue({ type: 'result', is_error: false });
      });
      query.interrupt = async () => {};
      query.cancelAsyncMessage = async () => true;
      return query;
    }
  `);
  const child = spawn(process.execPath, [daemonPath], {
    cwd: fixtureHome,
    env: {
      ...process.env, PI_CLI_PATH: installFakePi(fixtureHome), HOME: fixtureHome, USERPROFILE: fixtureHome,
      FAKE_PI_MODEL_LOG: join(fixtureHome, 'model.jsonl'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const messages = [];
  const waiting = new Set();
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    messages.push(message);
    for (const waiter of waiting) {
      if (waiter.predicate(message)) {
        waiting.delete(waiter);
        clearTimeout(waiter.timeout);
        waiter.resolve(message);
      }
    }
  });
  function waitFor(predicate) {
    const found = messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiter.timeout = setTimeout(() => {
        waiting.delete(waiter);
        reject(new Error(`Daemon response timed out: ${stderr}`));
      }, 5000);
      waiting.add(waiter);
    });
  }
  const write = (...requests) => child.stdin.write(requests.map(r => JSON.stringify(r)).join('\n') + '\n');
  const cleanup = async () => {
    for (const waiter of waiting) clearTimeout(waiter.timeout);
    lines.close();
    child.kill('SIGTERM');
    await exited;
    rmSync(fixtureHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  const modelInputs = () => readFileSync(join(fixtureHome, 'model.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { write, waitFor, messages, modelInputs, stderr: () => stderr, cleanup };
}

test('claude.getCapabilities and claude.steer bypass return clean done lines with no runtime', { timeout: 10_000 }, async () => {
  const d = spawnSteerTestDaemon();
  try {
    await d.waitFor(m => m.type === 'daemon' && m.event === 'ready');
    d.write(
      { id: 'caps', method: 'claude.getCapabilities', params: {} },
      { id: 'steer', method: 'claude.steer', params: { steerId: 'attempt-1', message: 'hi', sessionId: 'none', runtimeSessionEpoch: 'none' } },
    );
    const caps = await d.waitFor(m => m.id === 'caps' && m.done);
    const steer = await d.waitFor(m => m.id === 'steer' && m.done);

    assert.equal(caps.success, true);
    assert.equal(caps.result.steer, false, 'no runtime -> steer:false');
    assert.equal(caps.line, undefined, 'capability done must not pollute stdout with a line tag');

    assert.equal(steer.success, false);
    assert.equal(steer.result.accepted, false);
    assert.equal(steer.result.reason, 'no_active_turn');
    assert.equal(steer.result.steerId, 'attempt-1');
    assert.equal(steer.line, undefined, 'steer done must not pollute stdout with a line tag');
    assert.equal(steer.type, undefined, 'done line is not a daemon event');
  } finally {
    await d.cleanup();
  }
});

test('codex.getCapabilities and codex.steer bypass return clean done lines with no runtime', { timeout: 10_000 }, async () => {
  const d = spawnSteerTestDaemon();
  try {
    await d.waitFor(m => m.type === 'daemon' && m.event === 'ready');
    d.write(
      { id: 'codex-caps', method: 'codex.getCapabilities', params: {} },
      { id: 'codex-steer', method: 'codex.steer', params: { steerId: 'attempt-1', message: 'Use B', channelId: 'no-runtime' } },
    );
    const caps = await d.waitFor(m => m.id === 'codex-caps' && m.done);
    const steer = await d.waitFor(m => m.id === 'codex-steer' && m.done);

    assert.equal(caps.success, true);
    assert.equal(caps.result.steer, false, 'no runtime -> steer:false');
    assert.equal(caps.line, undefined, 'capability done must not pollute stdout with a line tag');

    assert.equal(steer.success, false);
    assert.equal(steer.result.accepted, false);
    assert.equal(steer.result.steerId, 'attempt-1');
    assert.ok(steer.result.reason, 'a rejected steer carries a machine-readable reason');
    assert.equal(steer.line, undefined, 'steer done must not pollute stdout with a line tag');
    assert.equal(steer.type, undefined, 'done line is not a daemon event');
  } finally {
    await d.cleanup();
  }
});

test('two PI turns stream to their own daemon requests and queued Stop suppresses the prompt', { timeout: 15000 }, async () => {
  const daemon = spawnSteerTestDaemon();
  try {
    await daemon.waitFor(message => message.event === 'ready');
    const params = { channelId: 'channel', runtimeSessionEpoch: 'epoch', sessionId: 'fake-session-1' };
    const send = (id) => ({ id, method: 'pi.send', params: { ...params, turnId: id, message: id } });
    daemon.write(send('one'), send('cancel'), {
      id: 'stop', method: 'pi.abortTurn', params: { ...params, turnId: 'cancel' },
    }, send('two'));
    assert.equal((await daemon.waitFor(message => message.id === 'stop' && message.done)).result.stopped, true);
    await daemon.waitFor(message => message.id === 'two' && message.done);
    assert.deepEqual(daemon.modelInputs(), ['one', 'two']);
    assert.equal(daemon.messages.find(message => message.id === 'cancel' && message.done).aborted, true);
    for (const id of ['one', 'two']) {
      const output = daemon.messages.filter(message => message.id === id).map(message => message.line).join('\n');
      for (const marker of ['[STREAM_START]', '[CONTENT_DELTA] "done"', '[USAGE]', '[STREAM_END]']) {
        assert.ok(output.includes(marker), id + ' missing ' + marker);
      }
    }
    assert.equal(daemon.messages.some(message => message.id === 'cancel' && message.line?.includes('[CONTENT_DELTA]')), false);
    // Let the daemon reap the persistent peer before removing its working directory.
    daemon.write({ id: 'close', method: 'shutdown' });
    await daemon.waitFor(message => message.id === 'close' && message.done);
  } finally {
    await daemon.cleanup();
  }
});

test('shutdown cancels active and queued PI sends before their prompts can run', { timeout: 15000 }, async () => {
  const daemon = spawnSteerTestDaemon();
  try {
    await daemon.waitFor(message => message.event === 'ready');
    const params = { channelId: 'shutdown-channel', runtimeSessionEpoch: 'epoch', sessionId: 'fake-session-1' };
    daemon.write(
      { id: 'active', method: 'pi.send', params: { ...params, turnId: 'active', message: 'WAIT_FOR_STEER' } },
    );
    await daemon.waitFor(message => message.id === 'active' && message.line?.includes('[CONTENT_DELTA]'));
    daemon.write(
      { id: 'queued', method: 'pi.send', params: { ...params, turnId: 'queued', message: 'must-not-run' } },
      { id: 'shutdown', method: 'shutdown' },
      { id: 'late', method: 'pi.send', params: { ...params, turnId: 'late', message: 'too-late' } },
    );

    const active = await daemon.waitFor(message => message.id === 'active' && message.done);
    const queued = await daemon.waitFor(message => message.id === 'queued' && message.done);
    const shutdown = await daemon.waitFor(message => message.id === 'shutdown' && message.done);
    assert.equal(active.aborted, true);
    assert.equal(queued.aborted, true);
    assert.equal(shutdown.success, true);
    const late = await daemon.waitFor(message => message.id === 'late' && message.done);
    assert.equal(late.error, 'daemon_shutting_down');
    assert.equal(daemon.messages.filter(message => message.id === 'late' && message.done).length, 1);
    assert.deepEqual(daemon.modelInputs(), ['WAIT_FOR_STEER']);
    assert.equal(daemon.messages.filter(message => message.id === 'active' && message.done).length, 1);
    assert.equal(daemon.messages.filter(message => message.id === 'queued' && message.done).length, 1);
  } finally {
    await daemon.cleanup();
  }
});

test('pi control commands bypass return clean done lines with no runtime', { timeout: 10_000 }, async () => {
  const d = spawnSteerTestDaemon();
  try {
    await d.waitFor(m => m.type === 'daemon' && m.event === 'ready');
    d.write(
      { id: 'pi-caps', method: 'pi.getCapabilities', params: {
        channelId: 'no-runtime', runtimeSessionEpoch: 'epoch-1', sessionId: 'session-1',
      } },
      { id: 'pi-steer', method: 'pi.steer', params: {
        steerId: 'attempt-1', message: 'Use B', channelId: 'no-runtime',
        runtimeSessionEpoch: 'epoch-1', sessionId: 'session-1',
      } },
      { id: 'pi-abort', method: 'pi.abortTurn', params: {
        channelId: 'no-runtime', runtimeSessionEpoch: 'epoch-1', sessionId: 'session-1',
      } },
      { id: 'pi-reset', method: 'pi.resetRuntime', params: {
        channelId: 'no-runtime', runtimeSessionEpoch: 'epoch-1',
      } },
    );
    const caps = await d.waitFor(m => m.id === 'pi-caps' && m.done);
    const steer = await d.waitFor(m => m.id === 'pi-steer' && m.done);
    const abort = await d.waitFor(m => m.id === 'pi-abort' && m.done);
    const reset = await d.waitFor(m => m.id === 'pi-reset' && m.done);

    assert.equal(caps.success, true);
    assert.equal(caps.result.steer, false, 'no runtime -> steer:false');
    assert.equal(caps.line, undefined, 'capability done must not pollute stdout with a line tag');

    assert.equal(steer.success, true);
    assert.equal(steer.result.accepted, false);
    assert.equal(steer.result.steerId, 'attempt-1');
    assert.equal(steer.result.reason, 'runtime_closed');
    assert.equal(steer.line, undefined, 'steer done must not pollute stdout with a line tag');
    assert.equal(steer.type, undefined, 'done line is not a daemon event');

    assert.equal(abort.success, true);
    assert.equal(abort.result.stopped, false);
    assert.equal(abort.line, undefined, 'abort done must not pollute stdout with a line tag');

    assert.equal(reset.success, true);
    assert.equal(reset.result.reset, 0);
    assert.equal(reset.line, undefined, 'reset done must not pollute stdout with a line tag');
  } finally {
    await d.cleanup();
  }
});

test('claude.getCapabilities does not hijack the active request id', { timeout: 10_000 }, async () => {
  const d = spawnSteerTestDaemon();
  try {
    await d.waitFor(m => m.type === 'daemon' && m.event === 'ready');
    d.write({ id: 'active', method: 'claude.send', params: {
      cwd: process.cwd(), sessionId: 'caps-session', runtimeSessionEpoch: 'caps-epoch', message: 'keep working',
    } });
    await d.waitFor(m => m.id === 'active' && m.line?.includes('[TEST_INPUT_RECEIVED]'));

    d.write({ id: 'caps', method: 'claude.getCapabilities', params: { sessionId: 'caps-session' } });
    const caps = await d.waitFor(m => m.id === 'caps' && m.done);
    assert.equal(caps.success, true);
    assert.equal(caps.result.steer, true, 'a live runtime with cancelAsyncMessage is steer-capable');
    assert.equal(caps.line, undefined, 'capability response must not be wrapped with the active id');

    // No capability/steer response may be carried inside a wrapped [line] tag.
    // A wrapped line has the shape {id:<active>, line:"<raw json>"}, so the
    // check must look INSIDE line text: asserting only `m.line === undefined`
    // on the done message is trivially true (writeRawLine never emits `line`).
    // Prove the predicate is not vacuous before trusting a false result.
    assert.equal(
      messagesHavePollution([{ id: 'active', line: JSON.stringify({ id: 'caps', done: true }) }]),
      true,
      'the pollution check must detect a wrapped caps payload'
    );
    assert.equal(messagesHavePollution(d.messages), false, 'no caps/steer payload was wrapped into an active line');
  } finally {
    await d.cleanup();
  }
});

test('claude.getCapabilities for a session with no runtime does not borrow the active turn', { timeout: 10_000 }, async () => {
  // A live runtime belongs to one session. If a probe for a different session
  // borrowed it, the webview would show the steer button and the resulting
  // steer would then fail with session_mismatch.
  const d = spawnSteerTestDaemon();
  try {
    await d.waitFor(m => m.type === 'daemon' && m.event === 'ready');
    d.write({ id: 'active', method: 'claude.send', params: {
      cwd: process.cwd(), sessionId: 'caps-owner', runtimeSessionEpoch: 'caps-epoch', message: 'keep working',
    } });
    await d.waitFor(m => m.id === 'active' && m.line?.includes('[TEST_INPUT_RECEIVED]'));

    // The owning session is steer-capable...
    d.write({ id: 'caps-owner', method: 'claude.getCapabilities', params: { sessionId: 'caps-owner' } });
    const owner = await d.waitFor(m => m.id === 'caps-owner' && m.done);
    assert.equal(owner.result.steer, true, 'the session that owns the live turn is steer-capable');

    // ...but an unrelated session must not inherit that capability.
    d.write({ id: 'caps-other', method: 'claude.getCapabilities', params: { sessionId: 'caps-other' } });
    const other = await d.waitFor(m => m.id === 'caps-other' && m.done);
    assert.equal(other.success, true);
    assert.equal(other.result.steer, false, 'a session with no runtime must not borrow another session\'s runtime');
  } finally {
    await d.cleanup();
  }
});

/**
 * True when a caps/steer done payload was misrouted into a wrapped `line` of
 * some request. The activeRequestId interception rewrites output as
 * `{id:<active>, line:"<raw>"}`, so the payload only shows up inside `line`
 * text — never as a top-level `id:'caps'` message with a `line` field.
 */
function messagesHavePollution(messages) {
  return messages.some((m) => {
    if (typeof m.line !== 'string') return false;
    let inner;
    try { inner = JSON.parse(m.line); } catch { return false; }
    return inner && (inner.id === 'caps' || inner.id === 'caps-owner' || inner.id === 'caps-other' || inner.id === 'steer');
  });
}

test('permission and stale interaction replies bypass a running send without releasing its queue', { timeout: 15_000 }, async () => {
  const d = spawnSteerTestDaemon();
  const owner = { sessionId: 'live', runtimeSessionEpoch: 'epoch-1' };
  const stale = { channelId: 'missing', rpcId: 'stale' };
  const done = id => d.waitFor(message => message.id === id && message.done);
  try {
    await d.waitFor(message => message.event === 'ready');
    d.write({ id: 'active', method: 'claude.send', params: {
      ...owner, cwd: process.cwd(), message: 'keep working', permissionMode: 'default',
    } });
    await d.waitFor(message => message.id === 'active' && message.line?.includes('[TEST_INPUT_RECEIVED]'));

    d.write(
      { id: 'later', method: 'claude.resetRuntime' },
      { id: 'mode', method: 'claude.setPermissionMode', params: { ...owner, permissionMode: 'plan' } },
      { id: 'reply', method: 'codex.respondInteraction', params: stale },
      { id: 'reject', method: 'codex.respondInteractionError', params: stale },
      { id: 'ping', method: 'heartbeat' },
      { id: 'state', method: 'status' },
    );
    assert.deepEqual(await done('mode'), { id: 'mode', done: true, success: true });
    for (const id of ['reply', 'reject']) {
      const response = await done(id);
      assert.equal(response.success, false);
      assert.equal(response.code, 'INTERACTION_NOT_PENDING');
    }
    await d.waitFor(message => message.id === 'ping' && message.type === 'heartbeat');
    await d.waitFor(message => message.id === 'state' && message.type === 'status');
    assert.equal(d.messages.some(message => message.id === 'active' && message.done), false);
    assert.equal(d.messages.some(message => message.id === 'later'), false);

    d.write({ id: 'stop', method: 'claude.abortTurn', params: owner });
    assert.equal((await done('active')).aborted, true);
    assert.equal((await done('stop')).result.stopped, true);
    assert.equal((await done('later')).success, true);
    assert.deepEqual(d.messages.filter(message => message.done).map(message => message.id).sort(),
      ['active', 'later', 'mode', 'reject', 'reply', 'stop']);
  } finally {
    await d.cleanup();
  }
});
