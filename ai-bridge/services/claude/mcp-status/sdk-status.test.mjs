import { testHomeDir } from '../testing/cli-login-home.js';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getClaudeMcpServerTools, getMcpServersStatus } from './index.js';
import { querySdkMcpStatus } from './sdk-status.js';

process.env.CLAUDE_CONFIG_DIR = testHomeDir;
const remote = { type: 'http', url: 'https://mcp.example.test/mcp' };
writeFileSync(join(testHomeDir, '.claude.json'), JSON.stringify({
  mcpServers: { signedIn: remote, signedOut: remote, blocked: remote, off: remote, broken: {} },
  disabledMcpServers: ['off'],
}));

function stubFetch(t, status) {
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status, statusText: 'Rejected' }));
}

function fakeQuery(replies) {
  const calls = { options: null, polls: 0, closed: 0 };
  const queryFn = ({ options }) => {
    calls.options = options;
    return {
      mcpServerStatus: async () => replies[Math.min(calls.polls++, replies.length - 1)],
      close: () => { calls.closed++; },
    };
  };
  return { calls, queryFn };
}

test('status comes from Claude Code and keeps disabled and invalid servers', async () => {
  let asked;
  const statuses = await getMcpServersStatus(null, false, async (servers) => {
    asked = servers.map(({ name }) => name);
    return [
      { name: 'signedOut', status: 'needs-auth' },
      { name: 'signedIn', status: 'connected', serverInfo: { name: 'docs', version: '1' }, config: remote, tools: [] },
    ];
  });
  assert.deepEqual(asked, ['signedIn', 'signedOut', 'blocked']);
  assert.deepEqual(statuses, [
    { name: 'signedIn', status: 'connected', serverInfo: { name: 'docs', version: '1' } },
    { name: 'signedOut', status: 'needs-auth', serverInfo: null },
    { name: 'blocked', status: 'failed', serverInfo: null, error: 'Server was not loaded by Claude Code' },
    { name: 'off', status: 'failed', error: 'Server is disabled' },
    { name: 'broken', status: 'failed', error: 'Invalid config: Missing command or url' },
  ]);
});

test('status falls back to direct probes when Claude Code is unavailable', async (t) => {
  stubFetch(t, 401);
  const statuses = await getMcpServersStatus(null, false, async () => { throw new Error('SDK missing'); });
  const signedIn = statuses.find(({ name }) => name === 'signedIn');
  assert.equal(signedIn.status, 'failed');
  assert.match(signedIn.error, /HTTP 401/);
});

test('tools come from Claude Code only when the direct request is rejected as unauthorized', async (t) => {
  let asked = 0;
  const connected = async () => {
    asked++;
    return [{ name: 'docs', status: 'connected', tools: [{ name: 'search' }] }];
  };

  stubFetch(t, 401);
  const viaSdk = await getClaudeMcpServerTools('docs', remote, null, false, connected);
  assert.deepEqual(viaSdk.tools, [{ name: 'search' }]);
  assert.equal(viaSdk.error, null);

  const signedOut = await getClaudeMcpServerTools('docs', remote, null, false,
    async () => [{ name: 'docs', status: 'needs-auth' }]);
  assert.match(signedOut.error, /Authentication required/);

  t.mock.restoreAll();
  stubFetch(t, 500);
  const direct = await getClaudeMcpServerTools('docs', remote, null, false, connected);
  assert.match(direct.error, /HTTP 500/);
  assert.equal(asked, 1);
});

test('the status query polls pending servers, skips hooks and project settings, and closes', async () => {
  const { calls, queryFn } = fakeQuery([
    [{ name: 'docs', status: 'pending' }],
    [{ name: 'docs', status: 'connected' }],
  ]);
  const statuses = await querySdkMcpStatus([{ name: 'docs', config: remote }], process.cwd(), false, { queryFn });
  assert.equal(statuses[0].status, 'connected');
  assert.equal(calls.polls, 2);
  assert.equal(calls.closed, 1);
  assert.deepEqual(calls.options.mcpServers, { docs: remote });
  assert.deepEqual(calls.options.settingSources, ['user']);
  assert.equal(calls.options.settings.disableAllHooks, true);
  assert.equal(calls.options.persistSession, false);
});

test('the status query is bounded and still closes', async () => {
  const servers = [{ name: 'docs', config: remote }];
  const slow = fakeQuery([[{ name: 'docs', status: 'pending' }]]);
  const pending = await querySdkMcpStatus(servers, null, false, { queryFn: slow.queryFn, timeoutMs: 300 });
  assert.equal(pending[0].status, 'pending');
  assert.equal(slow.calls.closed, 1);

  let closed = 0;
  const hung = () => ({ mcpServerStatus: () => new Promise(() => {}), close: () => { closed++; } });
  await assert.rejects(querySdkMcpStatus(servers, null, false, { queryFn: hung, timeoutMs: 50 }), /in time/);
  assert.equal(closed, 1);
});
