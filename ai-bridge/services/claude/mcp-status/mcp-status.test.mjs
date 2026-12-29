import { testHomeDir } from '../testing/cli-login-home.js';
import assert from 'node:assert/strict';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

process.env.CLAUDE_CONFIG_DIR = testHomeDir;
process.env.MCP_HTTP_VERIFY_TIMEOUT = '200';
process.env.MCP_SSE_VERIFY_TIMEOUT = '200';
process.env.MCP_STDIO_VERIFY_TIMEOUT = '3000';
const { getMcpServerTools } = await import('../message-service.js');
const { getClaudeMcpServerTools, getMcpServersStatus } = await import('./index.js');

const url = 'https://mcp.example.test/mcp';
const remote = { type: 'http', url };
const tools = [{ name: 'search' }];
const signedIn = { name: 'docs', status: 'connected', serverInfo: { name: 'docs', version: '1' }, tools };

function writeConfig(config) {
  writeFileSync(join(testHomeDir, '.claude.json'), JSON.stringify(config));
}

function stubFetch(t, respond) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    const body = JSON.parse(init.body ?? 'null');
    requests.push({ url: String(target), headers: init.headers, method: body?.method });
    return respond(String(target), body, init.signal);
  });
  return requests;
}

function captureLogs(t) {
  const lines = [];
  for (const level of ['log', 'warn', 'error']) {
    t.mock.method(console, level, (...args) => { lines.push(args.join(' ')); });
  }
  return lines;
}

const rejectWith = (status, body = '') => () => new Response(body, { status });
const reply = (result) => Response.json({ jsonrpc: '2.0', id: 1, result });

test('the status separates open, signed-in, signed-out, disabled and invalid servers', async (t) => {
  // Answers any request with its working directory, so the test sees where it was started.
  const stdioServer = 'process.stdin.once("data", () => console.log(JSON.stringify('
    + '{ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: process.cwd(), version: "1" } } })))';
  writeConfig({
    mcpServers: {
      local: { command: process.execPath, args: ['-e', stdioServer], cwd: testHomeDir },
      open: { type: 'http', url: 'https://open.example.test/mcp' },
      docs: remote,
      signedOut: remote,
      legacy: { type: 'sse', url },
      broken: remote,
      off: remote,
      invalid: {},
    },
    disabledMcpServers: ['off'],
  });
  stubFetch(t, (target) => target.includes('open.') ? reply({}) : rejectWith(401)());

  const statuses = await getMcpServersStatus(null, false, [signedIn, { name: 'broken', status: 'failed' }]);
  assert.deepEqual(statuses.map(({ error, ...status }) => status), [
    { name: 'local', status: 'connected', serverInfo: { name: realpathSync(testHomeDir), version: '1' } },
    { name: 'open', status: 'connected', serverInfo: null },
    { name: 'docs', status: 'connected', serverInfo: signedIn.serverInfo },
    { name: 'signedOut', status: 'needs-auth', serverInfo: null, errorCode: 'auth_required' },
    { name: 'legacy', status: 'needs-auth', serverInfo: null, errorCode: 'auth_required' },
    { name: 'broken', status: 'failed', serverInfo: null, errorCode: 'http_401' },
    { name: 'off', status: 'failed', errorCode: 'disabled' },
    { name: 'invalid', status: 'failed', errorCode: 'invalid_config' },
  ]);
});

test('a refresh only sends the MCP request itself, even when the server offers OAuth registration', async (t) => {
  writeConfig({ mcpServers: { docs: remote } });
  const requests = stubFetch(t, () => new Response('', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"' },
  }));

  await getMcpServersStatus(null, false, [signedIn]);
  await getMcpServersStatus(null, false);
  await getClaudeMcpServerTools('docs', remote, [signedIn]);
  assert.deepEqual(requests.map((request) => [request.url, request.method]), Array(3).fill([url, 'initialize']));
});

test('a refresh runs no headers helper', async (t) => {
  const marker = join(testHomeDir, 'helper-ran');
  const config = { ...remote, headersHelper: `touch "${marker}"` };
  const project = '/work/untrusted';
  writeConfig({ projects: { [project]: { mcpServers: { docs: config } } } });
  const requests = stubFetch(t, rejectWith(401));

  const [status] = await getMcpServersStatus(project, false);
  await getClaudeMcpServerTools('docs', config);
  assert.equal(status.status, 'needs-auth');
  assert.equal(requests.length, 2);
  assert.equal(existsSync(marker), false);
});

for (const status of [401, 403]) {
  test(`HTTP ${status} without configured authorization falls back to the session`, async (t) => {
    writeConfig({ mcpServers: { docs: remote } });
    stubFetch(t, rejectWith(status));
    assert.equal((await getMcpServersStatus(null, false, [signedIn]))[0].status, 'connected');
    assert.equal((await getMcpServersStatus(null, false))[0].status, 'needs-auth');
    assert.deepEqual(await getClaudeMcpServerTools('docs', remote, [signedIn]),
      { name: 'docs', tools, error: null, serverType: 'http' });
    assert.equal((await getClaudeMcpServerTools('docs', remote)).errorCode, 'auth_required');
  });
}

test('a server that the session is still connecting to does not ask for a sign-in', async (t) => {
  writeConfig({ mcpServers: { docs: remote } });
  stubFetch(t, rejectWith(401));
  const connecting = [{ name: 'docs', status: 'pending' }];
  assert.deepEqual(await getMcpServersStatus(null, false, connecting),
    [{ name: 'docs', status: 'pending', serverInfo: null }]);
  assert.equal((await getClaudeMcpServerTools('docs', remote, connecting)).errorCode, 'timeout');
});

test('explicit authorization stays on the direct path, out of request URLs, results and logs', async (t) => {
  const mcpServers = {
    header: { ...remote, headers: { authorization: 'Bearer test-secret', 'X-Gateway-Key': 'gateway-secret' } },
    query: { type: 'http', url: `${url}?Authorization=Bearer%20test-secret` },
    legacy: { type: 'sse', url: `${url}?Authorization=Bearer%20test-secret` },
  };
  writeConfig({ mcpServers });
  const requests = stubFetch(t, rejectWith(401, 'denied for test-secret'));
  const logs = captureLogs(t);

  const results = await getMcpServersStatus(null, false,
    Object.keys(mcpServers).map((name) => ({ ...signedIn, name })));
  for (const [name, config] of Object.entries(mcpServers)) {
    results.push(await getClaudeMcpServerTools(name, config, [{ ...signedIn, name }]));
  }

  assert.deepEqual(results.map(({ errorCode }) => errorCode), Array(6).fill('http_401'));
  assert.equal(requests.length, 6);
  for (const request of requests) {
    assert.equal(request.url, url);
    assert.equal(new Headers(request.headers).get('authorization'), 'Bearer test-secret');
  }
  assert.equal(requests.filter(({ headers }) => headers['X-Gateway-Key'] === 'gateway-secret').length, 2);
  assert.doesNotMatch(JSON.stringify(results) + logs.join('\n'), /test-secret|gateway-secret/);
});

test('other failures never use the session state and never repeat server text', async (t) => {
  writeConfig({ mcpServers: { docs: remote } });
  const logs = captureLogs(t);
  const cases = [
    [rejectWith(500, 'body-secret'), 'http_500'],
    [() => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'body-secret HTTP 401' } }), 'server_error'],
    [() => new Response('<html>body-secret 401</html>'), 'invalid_response'],
  ];
  for (const [respond, errorCode] of cases) {
    const requests = stubFetch(t, respond);
    const [status] = await getMcpServersStatus(null, false, [signedIn]);
    const listed = await getClaudeMcpServerTools('docs', remote, [signedIn]);
    assert.deepEqual([status.status, status.errorCode, listed.errorCode], ['failed', errorCode, errorCode]);
    assert.deepEqual(listed.tools, []);
    assert.equal(requests.length, 2);
    assert.doesNotMatch(JSON.stringify([status, listed]), /body-secret/);
  }
  assert.doesNotMatch(logs.join('\n'), /body-secret/);
});

test('an open connection does not prove access to the tools', async (t) => {
  let listTools = rejectWith(401);
  stubFetch(t, (target, { method }) => method === 'tools/list' ? listTools() : reply({}));

  assert.deepEqual((await getClaudeMcpServerTools('docs', remote, [signedIn])).tools, tools);
  const unconfirmed = await getClaudeMcpServerTools('docs', remote, [{ ...signedIn, tools: [] }]);
  assert.equal(unconfirmed.errorCode, 'access_unconfirmed');
  assert.equal((await getClaudeMcpServerTools('docs', remote)).errorCode, 'auth_required');

  listTools = () => reply({ tools: [] });
  assert.deepEqual(await getClaudeMcpServerTools('docs', remote),
    { name: 'docs', tools: [], error: null, serverType: 'http' });

  listTools = () => reply({});
  assert.equal((await getClaudeMcpServerTools('docs', remote)).errorCode, 'invalid_response');
});

test('a response body that never ends is a failure and does not hold back other servers', async (t) => {
  writeConfig({
    mcpServers: {
      slow: { type: 'http', url: 'https://slow.example.test/mcp' },
      slowSse: { type: 'sse', url: 'https://slow.example.test/sse' },
      docs: remote,
    },
  });
  let aborted = 0;
  stubFetch(t, (target, body, signal) => {
    if (!target.includes('slow.')) return reply({});
    return new Response(new ReadableStream({
      start(controller) {
        signal.addEventListener('abort', () => { aborted++; controller.error(signal.reason); });
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });

  const started = Date.now();
  const statuses = await getMcpServersStatus(null, false);
  assert.deepEqual(statuses.map(({ status, errorCode }) => [status, errorCode]),
    [['failed', 'timeout'], ['failed', 'timeout'], ['connected', undefined]]);
  assert.equal(aborted, 2);
  assert.ok(Date.now() - started < 3000);
});

test('a tool query ends before the 65s Java limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}));
  const hung = getClaudeMcpServerTools('docs', remote, [signedIn]);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(55000);
  assert.equal((await hung).errorCode, 'timeout');
});

test('a stdio server that writes a secret and stops is reported without its output', async (t) => {
  const script = 'console.error("stderr-secret"); console.log("stdout-secret"); process.exit(3)';
  const config = { command: process.execPath, args: ['-e', script] };
  writeConfig({ mcpServers: { local: config } });
  const logs = captureLogs(t);
  const [status] = await getMcpServersStatus(null, false);
  const listed = await getClaudeMcpServerTools('local', config);
  assert.deepEqual([status.status, status.errorCode, listed.errorCode], ['failed', 'process_failed', 'process_failed']);
  assert.doesNotMatch(JSON.stringify([status, listed]) + logs.join('\n'), /stderr-secret|stdout-secret/);
});

test('tool lookup uses the same merged server list as the status', async (t) => {
  const project = '/work/project';
  const open = (host) => ({ type: 'http', url: `https://${host}.example.test/mcp` });
  writeConfig({
    mcpServers: { globalOnly: open('global'), both: open('global'), off: open('global') },
    projects: { [project]: { mcpServers: { both: open('project') }, disabledMcpServers: ['off'] } },
  });
  const requests = stubFetch(t, (target, { method }) => reply(method === 'tools/list' ? { tools } : {}));
  const lines = captureLogs(t);
  const lookup = async (serverId) => {
    await getMcpServerTools(serverId, project, false);
    return JSON.parse(lines.findLast((line) => line.startsWith('{')));
  };

  assert.deepEqual((await lookup('globalOnly')).tools, tools);
  requests.length = 0;
  assert.equal((await lookup('both')).success, true);
  assert.equal(requests[0].url, 'https://project.example.test/mcp');
  assert.equal((await lookup('off')).error, 'Server not found: off');
});
