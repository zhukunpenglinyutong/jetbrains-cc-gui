import { testHomeDir } from '../testing/cli-login-home.js';
import assert from 'node:assert/strict';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getMcpServerTools } from '../message-service.js';
import { getClaudeMcpServerTools, getMcpServersStatus } from './index.js';
import { querySdkMcpStatus } from './sdk-status.js';

process.env.CLAUDE_CONFIG_DIR = testHomeDir;
const url = 'https://mcp.example.test/mcp';
const remote = { type: 'http', url };
const neverAsk = async () => assert.fail('Claude Code must not be asked');

function writeConfig(config) {
  writeFileSync(join(testHomeDir, '.claude.json'), JSON.stringify(config));
}

function stubFetch(t, respond) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    requests.push({ url: String(target), headers: init.headers });
    return respond(String(target), JSON.parse(init.body ?? 'null'));
  });
  return requests;
}

const rejectWith = (status) => () => new Response('', { status, statusText: 'Rejected' });

function fakeQuery(replies) {
  const calls = { options: null, servers: null, polls: 0, closed: 0 };
  const queryFn = ({ options }) => {
    calls.options = options;
    return {
      setMcpServers: async (servers) => { calls.servers = servers; },
      mcpServerStatus: async () => {
        const reply = replies[Math.min(calls.polls++, replies.length - 1)];
        if (reply instanceof Error) throw reply;
        return reply;
      },
      close: () => { calls.closed++; },
    };
  };
  return { calls, queryFn };
}

test('only remote servers rejected as unauthorized are checked through Claude Code', async (t) => {
  // Answers any request with its working directory, so the test sees where it was started.
  const stdioServer = 'process.stdin.once("data", () => console.log(JSON.stringify('
    + '{ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: process.cwd(), version: "1" } } })))';
  writeConfig({
    mcpServers: {
      local: { command: process.execPath, args: ['-e', stdioServer], cwd: testHomeDir },
      open: { type: 'http', url: 'https://open.example.test/mcp' },
      signedIn: remote,
      signedOut: remote,
      legacy: { type: 'sse', url },
      off: remote,
      broken: {},
    },
    disabledMcpServers: ['off'],
  });
  stubFetch(t, (target) => target.includes('open.')
    ? Response.json({ jsonrpc: '2.0', id: 1, result: {} })
    : rejectWith(401)());

  let asked;
  const statuses = await getMcpServersStatus(null, false, async (servers) => {
    asked = servers.map(({ name }) => name);
    return [
      { name: 'signedOut', status: 'needs-auth' },
      { name: 'signedIn', status: 'connected', serverInfo: { name: 'docs', version: '1' }, config: remote, tools: [] },
    ];
  });
  assert.deepEqual(asked, ['signedIn', 'signedOut', 'legacy']);
  assert.deepEqual(statuses, [
    { name: 'local', status: 'connected', serverInfo: { name: realpathSync(testHomeDir), version: '1' } },
    { name: 'open', status: 'connected', serverInfo: null },
    { name: 'signedIn', status: 'connected', serverInfo: { name: 'docs', version: '1' } },
    { name: 'signedOut', status: 'needs-auth', serverInfo: null },
    { name: 'legacy', status: 'failed', serverInfo: null, error: 'SSE connection failed: HTTP 401' },
    { name: 'off', status: 'failed', error: 'Server is disabled' },
    { name: 'broken', status: 'failed', error: 'Invalid config: Missing command or url' },
  ]);
});

test('direct results stay when Claude Code is unavailable', async (t) => {
  writeConfig({ mcpServers: { docs: remote } });
  stubFetch(t, rejectWith(401));
  const statuses = await getMcpServersStatus(null, false, async () => { throw new Error('SDK missing'); });
  assert.deepEqual(statuses, [{ name: 'docs', status: 'failed', serverInfo: null, error: 'HTTP 401: Rejected' }]);
});

test('explicit authorization stays on the direct path and out of request URLs', async (t) => {
  const mcpServers = {
    header: { ...remote, headers: { authorization: 'Bearer test-token' } },
    query: { type: 'http', url: `${url}?Authorization=Bearer%20test-token` },
    legacy: { type: 'sse', url: `${url}?Authorization=Bearer%20test-token` },
  };
  writeConfig({ mcpServers });
  const requests = stubFetch(t, rejectWith(401));

  const statuses = await getMcpServersStatus(null, false, neverAsk);
  assert.deepEqual(statuses.map(({ status }) => status), ['failed', 'failed', 'failed']);
  for (const [name, config] of Object.entries(mcpServers)) {
    const tools = await getClaudeMcpServerTools(name, config, null, false, neverAsk);
    assert.match(tools.error, /HTTP 401/);
  }

  assert.equal(requests.length, 6);
  for (const request of requests) {
    assert.equal(request.url, url);
    assert.equal(new Headers(request.headers).get('authorization'), 'Bearer test-token');
  }
});

test('tools come from Claude Code only when the HTTP response itself is unauthorized', async (t) => {
  stubFetch(t, rejectWith(401));
  const viaSdk = await getClaudeMcpServerTools('docs', remote, null, false,
    async () => [{ name: 'docs', status: 'connected', tools: [{ name: 'search' }] }]);
  assert.deepEqual(viaSdk, { name: 'docs', tools: [{ name: 'search' }], error: null, serverType: 'http' });

  const signedOut = await getClaudeMcpServerTools('docs', remote, null, false,
    async () => [{ name: 'docs', status: 'needs-auth' }]);
  assert.match(signedOut.error, /Authentication required/);

  t.mock.restoreAll();
  stubFetch(t, () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'upstream HTTP 401' } }));
  const upstream = await getClaudeMcpServerTools('docs', remote, null, false, neverAsk);
  assert.match(upstream.error, /upstream HTTP 401/);

  t.mock.restoreAll();
  stubFetch(t, rejectWith(500));
  const broken = await getClaudeMcpServerTools('docs', remote, null, false, neverAsk);
  assert.match(broken.error, /HTTP 500/);
});

test('direct requests and Claude Code share one deadline below the 65s Java limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let respond;
  t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => { respond = resolve; }));
  const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

  let timeoutMs;
  const late = getClaudeMcpServerTools('docs', remote, null, false, async (servers, cwd, trusted, options) => {
    ({ timeoutMs } = options);
    return [{ name: 'docs', status: 'connected', tools: [] }];
  });
  await nextTurn();
  t.mock.timers.setTime(50000);
  respond(rejectWith(401)());
  assert.equal((await late).error, null);
  assert.equal(timeoutMs, 5000);

  const hung = getClaudeMcpServerTools('docs', remote, null, false, neverAsk);
  await nextTurn();
  t.mock.timers.tick(55000);
  assert.equal((await hung).error, 'Connection timeout');
});

test('tool lookup uses the same merged server list as the status', async (t) => {
  const project = '/work/project';
  const open = (host) => ({ type: 'http', url: `https://${host}.example.test/mcp` });
  writeConfig({
    mcpServers: { globalOnly: open('global'), both: open('global'), off: open('global') },
    projects: { [project]: { mcpServers: { both: open('project') }, disabledMcpServers: ['off'] } },
  });
  const requests = stubFetch(t, (target, { method }) => Response.json({
    jsonrpc: '2.0', id: 1, result: method === 'tools/list' ? { tools: [{ name: 'search' }] } : {},
  }));
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  const lookup = async (serverId) => {
    await getMcpServerTools(serverId, project, false);
    return JSON.parse(lines.at(-1));
  };

  assert.deepEqual((await lookup('globalOnly')).tools, [{ name: 'search' }]);
  requests.length = 0;
  assert.equal((await lookup('both')).success, true);
  assert.equal(requests[0].url, 'https://project.example.test/mcp');
  assert.equal((await lookup('off')).error, 'Server not found: off');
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
  assert.deepEqual(calls.options.settingSources, ['user']);
  assert.equal(calls.options.settings.disableAllHooks, true);
  assert.equal(calls.options.persistSession, false);
});

test('server configs never reach the process options', async () => {
  const config = { ...remote, headers: { 'X-Api-Key': 'test-secret' } };
  const { calls, queryFn } = fakeQuery([[{ name: 'docs', status: 'connected' }]]);
  await querySdkMcpStatus([
    { name: 'docs', config },
    { name: 'alias', config: { ...config, type: 'streamable-http' } },
  ], null, false, { queryFn });
  assert.deepEqual(calls.servers, { docs: config, alias: config });
  assert.equal(calls.options.mcpServers, undefined);
  assert.doesNotMatch(JSON.stringify(calls.options), /test-secret|mcp\.example\.test/);
});

test('a failed poll keeps finished servers and marks the rest as retryable failures', async () => {
  const { calls, queryFn } = fakeQuery([
    [{ name: 'done', status: 'connected' }, { name: 'slow', status: 'pending' }],
    new Error('process exited'),
  ]);
  const servers = [{ name: 'done', config: remote }, { name: 'slow', config: remote }];
  const [done, slow] = await querySdkMcpStatus(servers, null, false, { queryFn });
  assert.equal(done.status, 'connected');
  assert.equal(slow.status, 'failed');
  assert.match(slow.error, /Refresh to try again/);
  assert.equal(calls.closed, 1);
});

test('the status query is bounded and still closes', async () => {
  const servers = [{ name: 'docs', config: remote }];
  const slow = fakeQuery([[{ name: 'docs', status: 'pending' }]]);
  const [unresolved] = await querySdkMcpStatus(servers, null, false, { queryFn: slow.queryFn, timeoutMs: 300 });
  assert.equal(unresolved.status, 'failed');
  assert.match(unresolved.error, /Refresh to try again/);
  assert.equal(slow.calls.closed, 1);

  let closed = 0;
  const hung = () => ({ setMcpServers: () => new Promise(() => {}), close: () => { closed++; } });
  await assert.rejects(querySdkMcpStatus(servers, null, false, { queryFn: hung, timeoutMs: 50 }), /in time/);
  assert.equal(closed, 1);
});
