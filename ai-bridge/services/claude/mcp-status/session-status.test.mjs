import { testHomeDir } from '../testing/cli-login-home.js';
import assert from 'node:assert/strict';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { selectWorkingDirectory } from '../../../utils/path-utils.js';
import { getSessionMcpStatuses } from './session-status.js';

process.env.CLAUDE_CONFIG_DIR = testHomeDir;
const project = selectWorkingDirectory(realpathSync(testHomeDir));
const remote = { type: 'http', url: 'https://mcp.example.test/mcp' };
writeFileSync(join(testHomeDir, '.claude.json'), JSON.stringify({ mcpServers: { docs: remote, other: remote } }));

const entry = (status, extra) => ({
  name: 'docs', status, serverInfo: { name: 'docs', version: '1' }, tools: [{ name: 'search' }], config: remote, ...extra,
});

function session(read, extra) {
  const runtime = {
    cwd: project,
    closed: false,
    reads: 0,
    query: { mcpServerStatus: async () => { runtime.reads++; return read(); } },
    ...extra,
  };
  return runtime;
}

test('only open sessions of the same project are read', async () => {
  const running = session(() => [entry('connected')]);
  const skipped = [
    session(() => [entry('connected')], { cwd: '/work/elsewhere' }),
    session(() => [entry('connected')], { closed: true }),
    session(() => [entry('connected')], { query: null, reads: 0 }),
  ];
  assert.equal((await getSessionMcpStatuses(project, false, [...skipped, running])).length, 1);
  assert.equal(running.reads, 1);
  assert.deepEqual(skipped.map(({ reads }) => reads), [0, 0, 0]);
  assert.deepEqual(await getSessionMcpStatuses(project, false, skipped), []);
});

test('configs and raw errors stay in the daemon', async () => {
  const config = { ...remote, headers: { 'X-Api-Key': 'test-secret' } };
  const statuses = await getSessionMcpStatuses(project, false,
    [session(() => [entry('failed', { config, error: 'raw test-secret', serverInfo: undefined, tools: undefined })])]);
  assert.deepEqual(statuses, [{ name: 'docs', status: 'failed', serverInfo: undefined, tools: undefined }]);
});

test('a session that still uses another address says nothing about the current server', async () => {
  const edited = entry('connected', { config: { ...remote, url: 'https://old.example.test/mcp' } });
  const unknown = entry('connected', { name: 'removed' });
  const local = entry('connected', { config: { command: 'node' } });
  assert.deepEqual(await getSessionMcpStatuses(project, false, [session(() => [edited, unknown, local])]), []);
});

test('a connected session wins over the others in any order', async () => {
  const signedOut = session(() => [entry('needs-auth')]);
  const connected = session(() => [entry('connected')]);
  for (const runtimes of [[signedOut, connected], [connected, signedOut]]) {
    const [status] = await getSessionMcpStatuses(project, false, runtimes);
    assert.equal(status.status, 'connected');
  }
});

test('a session that fails or hangs does not hide the others', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = getSessionMcpStatuses(project, false, [
    session(() => { throw new Error('closed'); }),
    session(() => new Promise(() => {})),
    session(() => [entry('connected')]),
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(3000);
  assert.deepEqual((await pending).map(({ status }) => status), ['connected']);
});
