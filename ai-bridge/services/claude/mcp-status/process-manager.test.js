/**
 * Regression tests for #1721. Give dockerised MCP servers a chance to exit
 * on stdin EOF before signalling the Docker client.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';

import { safeKillProcess } from './process-manager.js';

const STDIN_CHILD = `
  process.on('SIGTERM', () => {});
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
  process.send('ready');
  setInterval(() => {}, 1000);
`;

function spawnFixture(source = STDIN_CHILD) {
  // Keep the handshake separate from startup logs and stdout chunk boundaries.
  return spawn(process.execPath, ['-e', source], { stdio: ['pipe', 'ignore', 'inherit', 'ipc'] });
}

async function withReadyChild(child, run, signal = AbortSignal.timeout(10_000)) {
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    const [message] = await Promise.race([
      once(child, 'message', { signal }),
      closed.then(code => { throw new Error(`Child closed before ready (code ${code})`); }),
    ]);
    assert.equal(message, 'ready');
    await run(child);
  } finally {
    // The fixture ignores SIGTERM. Reap it even if startup or an assertion failed.
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

function waitForExit(child) {
  return once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
}

test('the MCP fixture reports spawn errors', async () => {
  const child = spawn('ccgui-test-no-such-mcp-binary-4c1d');
  await assert.rejects(withReadyChild(child, assert.fail), { code: 'ENOENT' });
});

test('the MCP fixture reports an early exit instead of waiting for readiness', async () => {
  const child = spawnFixture('process.exit(7)');
  await assert.rejects(withReadyChild(child, assert.fail), /closed before ready \(code 7\)/);
  assert.equal(child.exitCode, 7);
});

test('the MCP fixture reaps a child that never reports ready', async () => {
  const child = spawnFixture("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)");
  await assert.rejects(withReadyChild(child, assert.fail, AbortSignal.timeout(100)), { name: 'AbortError' });
  assert.ok(child.signalCode !== null || child.exitCode !== null);
});

test('safeKillProcess closes stdin so stdin-driven children exit gracefully', async t => {
  await withReadyChild(spawnFixture(), async child => {
    const kill = t.mock.method(child, 'kill');
    const exited = waitForExit(child);
    safeKillProcess(child, 'test-server');
    const [code] = await exited;
    assert.equal(code, 0);
    assert.equal(kill.mock.callCount(), 0, 'EOF alone should have stopped the child');
  });
});

test('safeKillProcess is a no-op for null/already-dead children', async t => {
  safeKillProcess(null, 'null-server');
  await withReadyChild(spawnFixture(), async child => {
    const exited = waitForExit(child);
    child.stdin.destroy();
    safeKillProcess(child, 'closed-stdin');
    await exited;
    const kill = t.mock.method(child, 'kill');
    safeKillProcess(child, 'dead-server');
    assert.equal(kill.mock.callCount(), 0);
  });
});

test('safeKillProcess is idempotent when called twice', async t => {
  await withReadyChild(spawnFixture(), async child => {
    const end = t.mock.method(child.stdin, 'end');
    const exited = waitForExit(child);
    safeKillProcess(child, 'double-server');
    safeKillProcess(child, 'double-server');
    const [code] = await exited;
    assert.equal(code, 0);
    assert.equal(end.mock.callCount(), 1);
  });
});

test('safeKillProcess allows 500ms each for EOF and SIGTERM before forcing exit', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  const child = {
    exitCode: null, signalCode: null, killed: false,
    stdin: {
      end() {
        this.writableEnded = true;
        events.push('EOF');
      },
    },
    kill(signal) {
      this.killed = true; // Successful delivery, but the child ignores SIGTERM.
      events.push(signal);
      return true;
    },
  };
  safeKillProcess(child, 'stubborn');
  safeKillProcess(child, 'stubborn');
  t.mock.timers.tick(499);
  assert.deepEqual(events, ['EOF']);
  t.mock.timers.tick(1);
  assert.deepEqual(events, ['EOF', 'SIGTERM']);
  t.mock.timers.tick(499);
  assert.deepEqual(events, ['EOF', 'SIGTERM']);
  t.mock.timers.tick(1);
  assert.deepEqual(events, ['EOF', 'SIGTERM', 'SIGKILL']);
});

test('safeKillProcess skips escalation once SIGTERM has stopped the child', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = { exitCode: null, signalCode: null, kill: t.mock.fn() };
  safeKillProcess(child, 'exiting');
  t.mock.timers.tick(500);
  assert.deepEqual(child.kill.mock.calls[0].arguments, ['SIGTERM']);
  child.signalCode = 'SIGTERM';
  t.mock.timers.tick(500);
  assert.equal(child.kill.mock.callCount(), 1);
});

test('safeKillProcess reaps a real child that ignores EOF and SIGTERM', {
  skip: process.platform === 'win32', // Windows terminates the child on SIGTERM.
}, async () => {
  const child = spawnFixture(`
    process.on('SIGTERM', () => {});
    process.stdin.resume();
    process.send('ready');
    setInterval(() => {}, 1000);
  `);
  await withReadyChild(child, async () => {
    const exited = waitForExit(child);
    safeKillProcess(child, 'stubborn');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
  });
});
