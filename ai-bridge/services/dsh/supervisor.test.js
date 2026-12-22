import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { handleDshCommand } from '../../channels/dsh-channel.js';
import { collectDshStatus, ensureHost, looksLikeDshHostCommand, runtimeSettingsFromEnv } from './supervisor.js';

function setupHost(t, { credentials = true, wire = '' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-supervisor-'));
  const env = {
    HOME: home, DSH_HOME: home, DSH_BIN: process.execPath, DSH_HOST: '127.0.0.1',
    DSH_PORT: '3080', DSH_WIRE: wire, DSH_AUTO_START: 'true', DSH_PRESET: '',
  };
  const previous = process.env;
  process.env = { ...previous, ...env };
  // Never start a real process, even if the supervisor regresses.
  const spawn = t.mock.method(childProcess, 'spawn', () => ({ pid: 12345, unref() {} }));
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    process.env = previous;
    rmSync(home, { recursive: true, force: true });
  });
  if (credentials) {
    writeFileSync(join(home, '.credentials.yaml'),
      'client-connection/browser-session:\n  secret: ' + Buffer.alloc(32, 9).toString('base64url'));
  }
  return { settings: runtimeSettingsFromEnv(), spawn, stateFile: join(home, '.codemoss', 'dsh-host.json') };
}

function reply(value) {
  return Response.json({ type: 'server-response', result: { ok: true, value } });
}

function refused() {
  throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) });
}

for (const [status, expected] of [[404, /HTTP 404.*models\/catalog.*session\/modelCatalog/], [401, /HTTP 401.*DSH_HOME/]]) {
  test(`a live host returning HTTP ${status} reports the negotiation failure without spawning`, async (t) => {
    const { settings, spawn, stateFile } = setupHost(t);
    t.mock.method(globalThis, 'fetch', async (url) => {
      if (spawn.mock.callCount()) return reply({});
      return new Response('reflected dsh-auth-example=secret', { status: url.endsWith('/host.describe') ? 401 : status });
    });
    const result = await collectDshStatus(settings);
    assert.equal(result.installed, true);
    assert.equal(result.hostRunning, false);
    assert.match(result.error, expected);
    assert.doesNotMatch(result.error, /reflected|dsh-auth-example/);
    await assert.rejects(ensureHost(settings), expected);
    assert.equal(spawn.mock.callCount(), 0);
    assert.equal(existsSync(stateFile), false);
  });
}

test('missing credentials on a live host do not trigger auto-start', async (t) => {
  const { settings, spawn } = setupHost(t, { credentials: false });
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 401 }));
  await assert.rejects(ensureHost({ ...settings, autoStart: false }), /DSH_HOME/);
  assert.equal(spawn.mock.callCount(), 0);
});

test('a refused connection is offline and permits one cold start', async (t) => {
  const { settings, spawn } = setupHost(t, { credentials: false });
  t.mock.method(globalThis, 'fetch', async () => spawn.mock.callCount() ? reply({}) : refused());
  const result = await collectDshStatus(settings);
  assert.equal(result.hostRunning, false);
  assert.equal(result.error, undefined);
  await assert.rejects(ensureHost({ ...settings, autoStart: false }), /host is not running/);
  assert.equal((await ensureHost(settings)).ownership, 'spawned');
  assert.equal(spawn.mock.callCount(), 1);
});

test('pinning the modern wire still distinguishes a first launch from missing credentials', async (t) => {
  const { settings } = setupHost(t, { credentials: false, wire: 'modern' });
  const fetch = t.mock.method(globalThis, 'fetch', async () => refused());
  assert.equal((await collectDshStatus(settings)).error, undefined);
  fetch.mock.mockImplementation(async () => new Response('', { status: 401 }));
  assert.match((await collectDshStatus(settings)).error, /DSH_HOME/);
  fetch.mock.mockImplementation(async () => new Response('', { status: 503 }));
  assert.match((await collectDshStatus(settings)).error, /HTTP 503/);
});

test('a redirect from a live port cannot turn a refused redirect target into a cold start', async (t) => {
  const { settings, spawn } = setupHost(t);
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (spawn.mock.callCount()) return reply({});
    if (options.redirect !== 'manual') return refused();
    return Response.redirect('http://127.0.0.1:3999/', 307);
  });
  await assert.rejects(ensureHost(settings), /HTTP 307/);
  assert.equal(spawn.mock.callCount(), 0);
});

test('the settings command reports an adopted host without exposing the cookie', async (t) => {
  const { spawn } = setupHost(t);
  t.mock.method(globalThis, 'fetch', async (url) => url.endsWith('/host.describe')
    ? new Response('', { status: 401 })
    : reply({ default: { model: 'test' } }));
  const log = t.mock.method(console, 'log', () => {});
  await handleDshCommand('ensureHost', []);
  const result = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(result.hostRunning, true);
  assert.equal(result.ownership, 'adopted');
  assert.equal(result.describe.model, 'test');
  assert.equal(result.cookie, undefined);
  await handleDshCommand('stopHost', []);
  const stop = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(stop.stopped, false);
  assert.equal(stop.hostRunning, true);
  assert.equal(stop.ownership, 'adopted');
  assert.equal(spawn.mock.callCount(), 0);
});

test('looksLikeDshHostCommand matches the recorded bin path or basename', () => {
  assert.equal(
    looksLikeDshHostCommand(
      '/home/u/.hermes/node/bin/dsh web --host 127.0.0.1',
      '/home/u/.hermes/node/bin/dsh'
    ),
    true
  );
  assert.equal(looksLikeDshHostCommand('node /usr/local/bin/dsh web', '/usr/local/bin/dsh'), true);
  // A shim may show only the basename, not the recorded absolute path.
  assert.equal(looksLikeDshHostCommand('dsh.exe web --port 3080', 'C:\\tools\\dsh.exe'), true);
});

test('looksLikeDshHostCommand accepts dsh-looking tokens when no bin is recorded', () => {
  assert.equal(looksLikeDshHostCommand('dsh web --port 3080', null), true);
  assert.equal(looksLikeDshHostCommand('/usr/local/bin/dsh web', ''), true);
  assert.equal(looksLikeDshHostCommand('node /opt/dsh/dist/dsh.js web', null), true);
  assert.equal(looksLikeDshHostCommand('dsh.cmd web', undefined), true);
});

test('looksLikeDshHostCommand rejects unrelated processes (PID reuse guard)', () => {
  assert.equal(looksLikeDshHostCommand('', null), false);
  assert.equal(looksLikeDshHostCommand('/usr/bin/adsh --serve', null), false);
  assert.equal(looksLikeDshHostCommand('vim /tmp/notes-dsh.txt', null), false);
  assert.equal(looksLikeDshHostCommand('node server.js --name mydsh', null), false);
});
