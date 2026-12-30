import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const daemon = fileURLToPath(new URL('./daemon.js', import.meta.url));

async function startDaemon(t, preload, install) {
  const home = mkdtempSync(join(tmpdir(), 'ccgui-daemon-dispatch-'));
  install?.(home);
  const setup = join(home, 'setup.mjs');
  writeFileSync(setup, preload);
  const child = spawn(process.execPath, ['--import', pathToFileURL(setup).href, daemon], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: home,
      TEMP: home,
      TMP: home,
      __AI_BRIDGE_ENV_PROBED: '1',
      CC_GUI_TEST_EXISTING: 'original',
    },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    timeout: 10_000,
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    rmSync(home, { recursive: true, force: true });
  });

  const samples = [];
  child.on('message', sample => samples.push(sample));
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const messages = [];
  async function readUntil(predicate) {
    for (;;) {
      const { value, done } = await lines.next();
      assert.equal(done, false, 'Daemon closed early. ' + stderr);
      const message = JSON.parse(value);
      messages.push(message);
      if (predicate(message)) return message;
    }
  }

  const write = (...requests) => {
    child.stdin.write(requests.map(request => JSON.stringify(request)).join('\n') + '\n');
  };
  await readUntil(message => message.event === 'ready');
  return { child, write, readUntil, messages, samples, closed, home, stderr: () => stderr };
}

async function startCodexDaemon(t) {
  const daemon = await startDaemon(t, '');
  const gate = join(daemon.home, 'release-reads');
  const trace = join(daemon.home, 'peer-methods');
  const peer = join(daemon.home, 'gated-peer.mjs');
  const fixture = new URL('./services/codex/testing/codex-stdio-peer.js', import.meta.url);
  writeFileSync(peer, `
    import { appendFileSync, existsSync } from 'node:fs';
    import { startPeer } from ${JSON.stringify(fixture.href)};
    const name = process.argv[2];
    const ctx = startPeer();
    const dispatch = ctx.dispatch;
    ctx.dispatch = async function(method, params, id) {
      appendFileSync(${JSON.stringify(trace)}, name + ' ' + method + '\\n');
      if (method === 'model/list' || (name === 'blocker' && method === 'thread/resume')) {
        while (!existsSync(${JSON.stringify(gate)})) {
          await new Promise(resolve => setTimeout(resolve, 10).unref());
        }
      }
      return dispatch.call(this, method, params, id);
    };
  `);
  const params = (channelId, sessionEpoch = 'epoch') => ({
    channelId, sessionEpoch, cwd: daemon.home, threadId: 'th-test-root-0001',
    model: 'test-model', message: 'test', codexCommandPrefix: [process.execPath, peer, channelId],
  });
  const done = id => {
    const matches = message => message.id === id && message.done;
    return daemon.messages.find(matches) ?? daemon.readUntil(matches);
  };
  const ready = channel => daemon.readUntil(message => message.kind === 'runtimeStateChanged'
    && message.channelId === channel && message.payload.state === 'ready');
  const blockQueue = async () => {
    daemon.write({ id: 'blocking', method: 'codex.preconnect', params: params('blocker') });
    await ready('blocker');
  };
  const finish = async (...otherRequests) => {
    writeFileSync(gate, '');
    for (const id of ['blocking', ...otherRequests]) {
      const result = await done(id);
      assert.equal(result.success, true, JSON.stringify(result));
    }
    daemon.write({ id: 'shutdown', method: 'shutdown' });
    await done('shutdown');
    await daemon.closed;
    return readFileSync(trace, 'utf8').split('\n');
  };
  return { ...daemon, params, done, ready, blockQueue, finish };
}

for (const method of ['codex.send', 'codex.compact']) {
  test(`Stop wakes a waiting review and a second Stop cancels queued ${method}`, async t => {
    const d = await startCodexDaemon(t);
    const params = d.params('owner');
    const stop = { method: 'codex.abortTurn', params: { channelId: 'owner', sessionEpoch: 'epoch' } };
    d.write({ id: 'catalog', method: 'codex.listModels', params });
    await d.ready('owner');
    // A separate stdin turn lets review enter its catalog wait before Stop.
    d.write({ id: 'review', method: 'codex.review', params }, { id: 'probe', method: 'status' });
    await d.readUntil(message => message.id === 'probe');
    d.write({ id: 'stop1', ...stop });
    assert.equal((await d.done('stop1')).result.stopped, true);
    assert.equal((await d.done('review')).aborted, true);
    await d.blockQueue();
    d.write(
      { id: 'successor', method, params },
      { id: 'other-epoch', ...stop, params: { ...stop.params, sessionEpoch: 'stale' } },
      { id: 'other-channel', ...stop, params: { ...stop.params, channelId: 'other' } },
      { id: 'stop2', ...stop },
      { id: 'duplicate', ...stop },
    );
    for (const id of ['other-epoch', 'other-channel', 'duplicate']) {
      assert.equal((await d.done(id)).result.stopped, false);
    }
    assert.equal((await d.done('stop2')).result.stopped, true);
    assert.equal((await d.done('successor')).aborted, true);
    assert.equal(d.messages.some(message => message.id === 'catalog' && message.done), false);
    const trace = await d.finish('catalog');
    assert.deepEqual(trace.filter(line => / (turn|thread\/compact|review)\/start$/.test(line)), []);
    for (const id of ['review', 'successor']) {
      assert.equal(d.messages.filter(message => message.id === id && message.done).length, 1);
    }
  });
}

for (const method of ['codex.resetRuntime', 'codex.releaseThread']) {
  test(`${method} retires queued Codex commands only in the released epoch`, async t => {
    const d = await startCodexDaemon(t);
    await d.blockQueue();
    const params = d.params('owner');
    d.write(
      { id: 'pending', method: 'codex.preconnect', params },
      { id: 'compact', method: 'codex.compact', params },
      { id: 'new', method: 'codex.send', params: d.params('owner', 'new') },
      { id: 'other', method: 'codex.send', params: d.params('other') },
      { id: 'idle', method: 'codex.releaseThread', params: { ...params, onlyIfIdle: true } },
    );
    assert.equal((await d.done('idle')).code, 'SESSION_RUNNING');
    assert.equal(d.messages.some(message => message.id === 'compact' && message.done), false);
    d.write({ id: 'release', method, params: { ...params, dispose: method === 'codex.resetRuntime' } });
    assert.equal((await d.done('release')).success, true);
    for (const id of ['pending', 'compact']) assert.equal((await d.done(id)).aborted, true);
    const trace = await d.finish('new', 'other');
    assert.deepEqual(trace.filter(line => line.endsWith(' initialize')), [
      'blocker initialize', 'owner initialize', 'other initialize',
    ]);
    assert.equal(trace.some(line => line.endsWith(' thread/compact/start')), false);
  });
}

test('shutdown cancels an active Codex wait and cannot restart queued or late commands', async t => {
  const d = await startCodexDaemon(t);
  const params = d.params('owner');
  d.write({ id: 'catalog', method: 'codex.listModels', params });
  await d.ready('owner');
  d.write({ id: 'review', method: 'codex.review', params }, { id: 'probe', method: 'status' });
  await d.readUntil(message => message.id === 'probe');
  d.write(
    { id: 'compact', method: 'codex.compact', params },
    { id: 'exit', method: 'shutdown' },
    { id: 'late', method: 'codex.send', params },
  );
  for (const id of ['review', 'compact']) assert.equal((await d.done(id)).aborted, true);
  assert.equal((await d.done('late')).error, 'daemon_shutting_down');
  assert.equal((await d.done('exit')).success, true);
  assert.deepEqual(await d.closed, [0, null]);
  assert.equal(d.messages.filter(message => message.payload?.state === 'ready').length, 1);
});

// Drive the real idle reaper without sleeping for three minutes. The parent
// advances time only after observing the previous response on stdout.
const idleClock = `
  import { mock } from 'node:test';
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  process.on('message', () => mock.timers.tick(180_001));
`;

test('idle cancellation replays the backlog once, in order, and retires the old token', async t => {
  const { child, write, readUntil, messages, closed } = await startDaemon(t, idleClock);
  const nextIdleCheck = () => {
    child.send('advance');
    return readUntil(message => message.event === 'idle_shutdown_request');
  };
  const { token } = await nextIdleCheck();
  assert.ok(Number.isInteger(token));
  const cancel = { method: 'idle_shutdown_cancel', params: { token } };
  const ack = { method: 'idle_shutdown_ack', params: { token } };
  write(
    { id: 'first', method: 'claude.resetRuntime', params: { runtimeSessionEpoch: 'a' } },
    { id: 'second', method: 'claude.resetRuntime', params: { runtimeSessionEpoch: 'b' } },
    { ...cancel, params: { token: token + 1 } },
    { ...ack, params: { token: token + 1 } },
    { id: 'probe', method: 'grok.getPlanUsage' },
    { id: 'alive', method: 'heartbeat' },
  );
  const probe = await readUntil(message => message.id === 'probe');
  assert.equal(probe.result.dormant, true);
  const heartbeat = await readUntil(message => message.id === 'alive');
  assert.equal(heartbeat.type, 'heartbeat');
  assert.deepEqual(messages.filter(message => message.id).map(message => message.id), ['probe', 'alive']);

  write(cancel, cancel, ack, { id: 'third', method: 'claude.resetRuntime' });
  await readUntil(message => message.id === 'third' && message.done);
  const next = await nextIdleCheck();
  assert.equal(next.token, token + 2);
  write(cancel, ack, { id: 'poll', method: 'grok.getPlanUsage' });
  assert.equal((await readUntil(message => message.id === 'poll')).result.dormant, true);
  write({ ...ack, params: { token: next.token } });
  const shutdown = await readUntil(message => message.event === 'shutdown');
  assert.equal(shutdown.reason, 'idle_timeout');
  assert.deepEqual(await closed, [0, null]);

  const completed = messages.filter(message => message.done && message.id !== 'probe' && message.id !== 'poll');
  assert.deepEqual(completed, ['first', 'second', 'third'].map(id => ({ id, done: true, success: true })));
  assert.deepEqual(messages.filter(message => message.line).map(({ id, line }) => [id, line]), [
    ['first', '[LIFECYCLE] resetRuntimePersistent targetEpoch=a'],
    ['second', '[LIFECYCLE] resetRuntimePersistent targetEpoch=b'],
    ['third', '[LIFECYCLE] resetRuntimePersistent targetEpoch=(all-runtimes)'],
  ]);
});

// Observe the test keys at the raw terminal write and its next microtask.
// Sampling inside a provider alone would miss an early or late restore.
const observeEnvironment = `
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...args) => {
    const message = JSON.parse(String(chunk));
    if (message.done && message.id !== 'exit') {
      const sample = phase => process.send({
        id: message.id,
        phase,
        existing: process.env.CC_GUI_TEST_EXISTING,
        added: process.env.CC_GUI_TEST_NEW,
        forbidden: process.env.NODE_OPTIONS,
        controlled: process.env.MAX_THINKING_TOKENS,
      });
      sample('done');
      queueMicrotask(() => sample('after'));
    }
    return write(chunk, ...args);
  };
`;

test('request environment lasts through done and is restored after success and failure', async t => {
  const { write, readUntil, messages, samples, closed } = await startDaemon(t, observeEnvironment);
  const env = {
    CC_GUI_TEST_EXISTING: 'temporary',
    CC_GUI_TEST_NEW: 42,
    MAX_THINKING_TOKENS: '100',
    NODE_OPTIONS: '--no-warnings',
  };
  write(
    { id: 'ok', method: 'claude.resetRuntime', params: { env } },
    { id: 'error', method: 'unknown.method', params: { env } },
    { id: 'next', method: 'claude.resetRuntime' },
    { id: 'exit', method: 'shutdown' },
  );
  await readUntil(message => message.id === 'exit' && message.done);
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(messages.filter(message => message.done), [
    { id: 'ok', done: true, success: true },
    { id: 'error', done: true, success: false, error: 'Unknown provider: unknown' },
    { id: 'next', done: true, success: true },
    { id: 'exit', done: true, success: true },
  ]);
  assert.deepEqual(samples, [
    { id: 'ok', phase: 'done', existing: 'temporary', added: '42' },
    { id: 'ok', phase: 'after', existing: 'original' },
    { id: 'error', phase: 'done', existing: 'temporary', added: '42' },
    { id: 'error', phase: 'after', existing: 'original' },
    { id: 'next', phase: 'done', existing: 'original' },
    { id: 'next', phase: 'after', existing: 'original' },
  ]);
});

// Keep a real provider turn open across a process-level error. The SDK does
// not settle its query until the parent has observed the unrelated failure.
function installControlledQuery(home) {
  const sdk = join(home, '.codemoss/dependencies/claude-sdk/node_modules/@anthropic-ai/claude-agent-sdk');
  mkdirSync(sdk, { recursive: true });
  writeFileSync(join(home, '.codemoss/config.json'), JSON.stringify({
    claude: { current: '__cli_login__', providers: {} },
  }));
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({
    type: 'module', main: 'sdk.mjs', version: '0.3.296',
  }));
  const fixture = new URL('./services/claude/testing/scripted-query.js', import.meta.url);
  writeFileSync(join(sdk, 'sdk.mjs'), `
    import { createScriptedQuery } from ${JSON.stringify(fixture)};
    export function query(args) {
      const query = createScriptedQuery(args);
      query.waitForInput().then(input => {
        const finish = () => query.channel.enqueue({ type: 'result', is_error: false });
        const text = input.message.content[0].text;
        if (text === 'first input') {
          query.waitForInput().then(next => {
            query.channel.enqueue({
              type: 'assistant',
              message: { role: 'assistant', content: [{ type: 'text', text: next.message.content[0].text }] },
            });
            finish();
          });
          finish();
          return;
        }
        if (text === 'schedule exit') {
          // The continuation belongs to this query even when another turn
          // triggers it after this runtime has been retired.
          new Promise(resolve => process.once('message', resolve)).then(() => {
            console.log('[CONTENT_DELTA] retired-content');
            console.error('retired-stderr');
            process.stdout.write(Buffer.from('retired-output'), () => process.send('flushed'));
            try { process.exit(8); } catch { process.send('observed'); }
          });
          finish();
          return;
        }
        if (text === 'exit') {
          try { process.exit(7); } catch { /* The SDK recovers and returns a result. */ }
          finish();
          return;
        }
        function resume(action) {
          if (action !== 'resume') return;
          process.off('message', resume);
          console.log('provider resumed');
          finish();
        }
        process.on('message', resume);
        console.log('provider waiting');
      });
      return query;
    }
  `);
}

const detachedError = `
  process.once('message', fault => {
    // The listener is registered after the daemon's own listeners.
    process.once(fault === 'exit' ? 'uncaughtException' : fault, () => process.send('observed'));
    if (fault === 'unhandledRejection') void Promise.reject(new Error('background task'));
    else if (fault === 'exit') process.exit(2);
    else setImmediate(() => { throw new Error('background task'); });
  });
`;

for (const fault of ['unhandledRejection', 'uncaughtException', 'exit']) {
  test(`an unrelated ${fault} cannot finish or detach a running turn`, async t => {
    const d = await startDaemon(t, detachedError, installControlledQuery);
    d.write(
      { id: 'turn', method: 'claude.send', params: { cwd: d.home, message: 'wait' } },
      { id: 'queued', method: 'claude.resetRuntime' },
    );
    await d.readUntil(m => m.line === 'provider waiting');
    const observed = once(d.child, 'message');
    d.child.send(fault);
    assert.equal((await Promise.race([observed, d.closed]))[0], 'observed');
    d.write({ id: 'ping', method: 'heartbeat' });
    await d.readUntil(m => m.id === 'ping');
    d.child.send('resume');
    d.write({ id: 'exit', method: 'shutdown' });
    await d.readUntil(m => m.id === 'exit' && m.done);
    assert.deepEqual(await d.closed, [0, null]);
    assert.match(d.stderr(), fault === 'exit' ? /process\.exit\(2\) intercepted/ : /background task/);
    assert.deepEqual(d.messages.filter(m => m.done).map(m => [m.id, m.success]), [
      ['turn', true], ['queued', true], ['exit', true],
    ]);
    const resumed = d.messages.findIndex(m => m.id === 'turn' && m.line === 'provider resumed');
    assert.ok(resumed > d.messages.findIndex(m => m.id === 'ping'));
    assert.ok(resumed < d.messages.findIndex(m => m.done));
  });
}

test('retired output and exit cannot affect a new turn reusing its request ID', async t => {
  const d = await startDaemon(t, '', installControlledQuery);
  const send = message => ({ id: 'same', method: 'claude.send', params: { cwd: d.home, message } });
  d.write(send('schedule exit'), { id: 'reset', method: 'claude.resetRuntime' });
  await d.readUntil(m => m.id === 'reset' && m.done);
  d.write(send('wait'));
  await d.readUntil(m => m.line === 'provider waiting');
  const observed = once(d.child, 'message');
  d.child.send('trigger old exit');
  assert.equal((await Promise.race([observed, d.closed]))[0], 'flushed');
  d.child.send('resume');
  d.write({ id: 'exit', method: 'shutdown' });
  await d.readUntil(m => m.id === 'exit' && m.done);
  assert.deepEqual(await d.closed, [0, null]);
  assert.deepEqual(d.messages.filter(m => m.done).map(m => [m.id, m.success]), [
    ['same', true], ['reset', true], ['same', true], ['exit', true],
  ]);
  assert.ok(d.samples.includes('observed'));
  assert.ok(d.messages.some(m => m.id === 'same' && m.line === 'provider resumed'));
  assert.deepEqual(d.messages.filter(m => /retired-/.test(m.line || m.stderr || '')), []);
});

test('a reused Claude reader still delivers second-turn messages to the new command', async t => {
  const d = await startDaemon(t, '', installControlledQuery);
  const send = (id, message) => ({
    id, method: 'claude.send', params: { cwd: d.home, sessionId: 'shared', message },
  });
  d.write(send('a', 'first input'), send('b', 'second input'));
  await d.readUntil(m => m.id === 'b' && m.done);
  assert.ok(d.messages.some(m => m.id === 'b' && m.line?.includes('reuseRuntime')));
  const reply = d.messages.filter(m => m.line?.startsWith('[MESSAGE]') && m.line.includes('second input'));
  assert.deepEqual(reply.map(m => m.id), ['b']);
});

test('a provider that catches process.exit cannot send a second terminal', async t => {
  const d = await startDaemon(t, '', installControlledQuery);
  d.write(
    { id: 'turn', method: 'claude.send', params: { cwd: d.home, message: 'exit' } },
    { id: 'exit', method: 'shutdown' },
  );
  await d.readUntil(m => m.id === 'exit' && m.done);
  assert.deepEqual(await d.closed, [0, null]);
  assert.deepEqual(d.messages.filter(m => m.done), [
    { id: 'turn', done: true, success: false, error: 'process.exit(7) intercepted by daemon' },
    { id: 'exit', done: true, success: true },
  ]);
});
