import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const daemon = fileURLToPath(new URL('./daemon.js', import.meta.url));

async function startDaemon(t, preload) {
  const home = mkdtempSync(join(tmpdir(), 'ccgui-daemon-dispatch-'));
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
  return { child, write, readUntil, messages, samples, closed };
}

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
