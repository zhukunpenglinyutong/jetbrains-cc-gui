import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
const cli = JSON.parse(process.env.CODEX_CLI_TEST_COMMAND || 'null');
const gpt = 'gpt-6.2-sol';
const flash = 'deepseek-flash';
const reviewModel = 'deepseek-v4-pro';

test('real CLI keeps manual compaction and review on the confirmed session route', {
  skip: !cli && process.env.CODEX_CLI_REQUIRE_REAL !== '1' ? 'Requires the isolated native Codex CLI fixture' : false,
  timeout: 90_000,
}, async t => {
  assert.ok(Array.isArray(cli) && cli.length, 'Set CODEX_CLI_TEST_COMMAND to the installed CLI');
  const tmp = await realpath(tmpdir());
  const root = await mkdtemp(join(tmp, 'ccgui-codex-route-'));
  const home = join(root, 'custom-codex-home');
  const cwd = join(root, 'workspace');
  const env = { ...process.env };
  const calls = [];
  const mismatches = [];
  let expected = 'a';
  let expectNativeCompaction = false;
  const usage = 12;
  let shutdown;
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.method !== 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end('{"models":[]}');
    }
    const model = JSON.parse(Buffer.concat(chunks).toString('utf8')).model;
    const path = request.url.split('?')[0];
    const route = ['c', 'aliases'].includes(expected) ? 'b' : expected === 'native-marker' ? 'default' : expected;
    const key = ['default', 'openai'].includes(route) ? 'fixture-global-key' : 'synthetic-' + expected;
    const marker = request.headers['x-fixture-a-only'];
    const expectedMarker = route === 'a' || expected === 'native-marker' ? 'supplier-a' : undefined;
    if (!path.startsWith('/' + route + '/') || request.headers['x-fixture-route'] !== (route === 'openai' ? undefined : route)
        || request.headers.authorization !== (route === 'local' ? undefined : 'Bearer ' + key) || marker !== expectedMarker) {
      mismatches.push(calls.length);
    }
    calls.push({ path, model });
    if ((path.startsWith('/a/') && model !== gpt) || (path.startsWith('/b/') && model !== flash && model !== reviewModel)) {
      response.writeHead(400, { 'content-type': 'application/json' });
      return response.end('{"error":{"message":"Fixture rejected the model on this route","type":"invalid_request_error"}}');
    }
    const message = expectNativeCompaction ? { type: 'compaction', encrypted_content: 'fixture-summary' }
      : { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'Local fixture answer.', annotations: [] }] };
    const id = 'resp_' + randomUUID();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'response.created', response: { id, status: 'in_progress' } },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response: { id, status: 'completed', output: [message],
        usage: { input_tokens: usage, output_tokens: 5, total_tokens: usage + 5 } } },
    ]) response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    response.end();
  });
  // The fixture serves Responses over SSE. Tell older built-in clients to
  // fall back immediately instead of retrying a WebSocket handshake.
  server.on('upgrade', (_request, socket) => {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  t.after(async () => {
    await shutdown?.();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);
    assert.equal(dirname(await realpath(root)), tmp);
    assert.match(basename(root), /^ccgui-codex-route-/);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  for (const dir of [home, cwd, join(root, '.codemoss')]) await mkdir(dir, { recursive: true });
  for (const k of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) process.env[k] = root;
  process.env.CODEX_HOME = home;
  process.env.NO_PROXY = 'localhost,127.0.0.1';
  process.env.HTTP_PROXY = process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
  const baseEnv = { ...process.env, LOCAL_ROUTE_FIXTURE: 'fixture-global-key' };
  for (const key of Object.keys(baseEnv)) if (/API_KEY|TOKEN|SECRET|AUTHORIZATION|NODE_OPTIONS/i.test(key)) delete baseEnv[key];
  const {
    codexListModelsPersistent, codexCompactPersistent, codexReviewPersistent, codexSendPersistent,
    codexPreconnectPersistent, codexShutdownPersistentRuntimes, codexValidateSupplierPersistent, setCodexPristineBaseEnv,
  } = await import('./persistent-codex-service.js');
  const { CodexAppServerClient } = await import('./codex-appserver-client.js');
  shutdown = codexShutdownPersistentRuntimes;
  setCodexPristineBaseEnv(baseEnv);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const config = (name, model) => 'model="' + model + '"\nmodel_provider="fixture"\n'
    + '[model_providers.fixture]\nname="Local Fixture"\nbase_url="' + endpoint + '/' + name + '/v1"\n'
    + 'wire_api="responses"\nenv_key="LOCAL_ROUTE_FIXTURE"\nrequires_openai_auth=false\n'
    + 'http_headers={ "X-Fixture-Route"="' + name + '"' + (name === 'a' ? ', "X-Fixture-A-Only"="supplier-a"' : '') + '}\n'
    + 'request_max_retries=0\nstream_max_retries=0\n';
  const nativePath = join(home, 'config.toml');
  const nativeConfig = 'review_model="' + gpt + '"\n' + config('default', gpt);
  await writeFile(nativePath, nativeConfig);
  const supplierPath = join(root, '.codemoss', 'config.json');
  const suppliers = { codex: { current: 'a', providers: {
    a: { configToml: config('a', gpt), authJson: '{"OPENAI_API_KEY":"synthetic-a"}' },
    b: { configToml: 'model_context_window=258400\nmodel_auto_compact_token_limit=235000\nreview_model="'
        + reviewModel + '"\n' + config('b', flash),
      authJson: '{"OPENAI_API_KEY":"synthetic-b"}' },
    c: { configToml: config('b', flash), authJson: '{"OPENAI_API_KEY":"synthetic-c"}' },
    aliases: { configToml: config('b', flash) + '[model_aliases]\n"' + gpt + '"="' + flash + '"\n"'
        + flash + '"="' + reviewModel + '"\n', authJson: '{"OPENAI_API_KEY":"synthetic-aliases"}' },
  } } };
  await writeFile(supplierPath, JSON.stringify(suppliers));
  const request = CodexAppServerClient.prototype.request;
  const rootThreads = new Map();
  let pauseResume;
  t.mock.method(CodexAppServerClient.prototype, 'request', async function (method, params, ...options) {
    if (method === 'thread/start' || method === 'thread/resume') {
      const effective = await request.call(this, 'config/read', { includeLayers: true, cwd });
      const userLayer = effective.layers?.find(layer => layer.name?.type === 'user');
      assert.equal(await realpath(userLayer?.name?.file), await realpath(nativePath), 'Uses only the fixture home');
      assert.ok(effective.config.openai_base_url?.startsWith(endpoint + '/')
        || Object.values(effective.config.model_providers ?? {}).some(provider => provider.base_url?.startsWith(endpoint + '/')));
    }
    if (method === 'thread/resume' && pauseResume) {
      const pause = pauseResume;
      pauseResume = null;
      pause.entered.resolve();
      await pause.release.promise;
    }
    const result = await request.call(this, method, params, ...options);
    if (method === 'thread/start') rootThreads.set(params.model, result.thread.id);
    return result;
  });
  const route = { channelId: 'tab-a', sessionEpoch: '1', cwd, codexHome: home, codexCommandPrefix: cli, supplierId: 'a' };
  const send = (data, model) => codexSendPersistent({ ...data, model, permissionMode: 'default',
    reasoningEffort: 'high', message: 'Fixture message.', clientMessageId: randomUUID() },
  { titleDependencies: { enabled: async () => false } });
  const completed = async promise => {
    const result = await promise;
    assert.equal(result.outcome, 'completed', result.error);
  };
  // Freeze A after creating its client, before the child completes initialization.
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const initialize = CodexAppServerClient.prototype.ensureInitialized;
  const startup = t.mock.method(CodexAppServerClient.prototype, 'ensureInitialized', async function (...args) {
    entered.resolve();
    await gate.promise;
    return initialize.apply(this, args);
  });
  const catalog = codexListModelsPersistent(route);
  try {
    await Promise.race([entered.promise, catalog]);
    await assert.rejects(send({ ...route, supplierId: 'b' }, flash), { code: 'CODEX_ROUTE_BUSY' });
    assert.equal(calls.length, 0);
  } finally {
    gate.resolve();
    startup.mock.restore();
    await catalog;
  }
  await completed(send(route, gpt));
  expected = 'b';
  const small = { ...route, threadId: rootThreads.get(gpt), supplierId: 'b' };
  await completed(codexCompactPersistent({ ...small, model: flash, reasoningEffort: 'medium' }));
  await completed(codexCompactPersistent(small));
  await completed(codexReviewPersistent({ ...small, model: flash }));
  assert.deepEqual(calls.at(-1), { path: '/b/v1/responses', model: reviewModel });
  expected = 'default';
  const native = { ...small, supplierId: null, authMode: 'managed' };
  await completed(codexCompactPersistent({ ...native, model: gpt }));
  assert.deepEqual(calls.map(call => call.path), [
    '/a/v1/responses', '/b/v1/responses', '/b/v1/responses', '/b/v1/responses', '/default/v1/responses',
  ]);

  // On a resumed and already loaded thread, neither review nor compaction
  // may inherit the native global review model from another supplier.
  expected = 'c';
  const implicitReview = { ...native, supplierId: 'c', model: flash };
  await completed(codexCompactPersistent(implicitReview));
  await completed(codexReviewPersistent(implicitReview));
  await completed(codexReviewPersistent(implicitReview));
  assert.deepEqual(calls.slice(-3), Array(3).fill({ path: '/b/v1/responses', model: flash }));
  expected = 'default';
  await completed(codexReviewPersistent({ ...native, model: gpt }));
  assert.deepEqual(calls.at(-1), { path: '/default/v1/responses', model: gpt });
  const login = { ...native, authMode: 'cli_login', model: gpt };
  await completed(codexCompactPersistent(login));
  await completed(codexReviewPersistent(login));
  await completed(send(login, gpt));
  assert.deepEqual(calls.at(-1), { path: '/default/v1/responses', model: gpt });
  const pause = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  pauseResume = pause;
  expected = 'c';
  const refresh = codexListModelsPersistent(implicitReview);
  await pause.entered.promise;
  const before = calls.length;
  const review = codexReviewPersistent(implicitReview);
  pause.release.resolve();
  await refresh;
  await completed(review);
  assert.deepEqual(calls.slice(before), [{ path: '/b/v1/responses', model: flash }]);

  await assert.rejects(codexCompactPersistent(native), { code: 'CODEX_COMPACT_MODEL_REQUIRED' });
  assert.equal(calls.length, before + 1);
  await completed(send(implicitReview, flash));

  expected = 'aliases';
  const aliases = { ...small, supplierId: 'aliases' };
  await completed(send(aliases, gpt));
  await completed(codexReviewPersistent(aliases));
  await completed(codexCompactPersistent(aliases));
  await completed(send(aliases));
  assert.deepEqual(calls.slice(-4), Array(4).fill({ path: '/b/v1/responses', model: flash }));

  await codexShutdownPersistentRuntimes();
  const cliLogin = '__codex_cli_login__';
  suppliers.codex.current = cliLogin;
  suppliers.codex.localConfigAuthorized = true;
  await writeFile(supplierPath, JSON.stringify(suppliers));
  await writeFile(nativePath, config('local', gpt).replace('env_key="LOCAL_ROUTE_FIXTURE"\n', ''));
  const local = { ...small, supplierId: cliLogin };
  expected = 'local';
  const beforeLocal = calls.length;
  assert.deepEqual(await codexValidateSupplierPersistent(local), { supported: true });
  assert.equal(calls.length, beforeLocal);
  await completed(codexCompactPersistent(local));
  await completed(codexReviewPersistent(local));
  await completed(send(local));
  assert.deepEqual(calls.slice(beforeLocal), Array(3).fill({ path: '/local/v1/responses', model: gpt }));
  await codexShutdownPersistentRuntimes();

  // A named native thread can be resumed with another supplier only if its
  // effective provider table cannot carry over an exclusive native header.
  await writeFile(nativePath, nativeConfig.replace('"X-Fixture-Route"="default"', '"X-Fixture-Route"="default", "X-Fixture-A-Only"="supplier-a"'));
  const named = { ...login, channelId: 'named-native', threadId: undefined };
  expected = 'native-marker';
  const beforeConflict = calls.length;
  await completed(send(named, gpt));
  assert.equal(calls.length, beforeConflict + 1);
  const conflict = { ...named, threadId: rootThreads.get(gpt), supplierId: 'b' };
  assert.deepEqual(await codexValidateSupplierPersistent(conflict),
    { supported: false, errorCode: 'CODEX_PROVIDER_HEADERS_CONFLICT' });
  await assert.rejects(codexPreconnectPersistent(conflict),
    { code: 'CODEX_PROVIDER_HEADERS_CONFLICT' });
  assert.equal(calls.length, beforeConflict + 1);

  await codexShutdownPersistentRuntimes();
  const builtinConfig = 'model="' + gpt + '"\nmodel_provider="openai"\ncli_auth_credentials_store="file"\n'
    + 'openai_base_url="' + endpoint + '/openai/v1"\n';
  await writeFile(nativePath, builtinConfig);
  await writeFile(join(home, 'auth.json'), '{"OPENAI_API_KEY":"fixture-global-key"}');

  expected = 'openai';
  const builtin = { ...login, channelId: 'builtin-native', threadId: undefined };
  await completed(send(builtin, gpt));
  const builtinThread = { ...builtin, threadId: rootThreads.get(gpt) };
  await codexShutdownPersistentRuntimes();
  const beforeReverse = calls.length;
  const reverse = { ...builtinThread, channelId: 'builtin-to-managed', supplierId: 'b' };
  const validation = await codexValidateSupplierPersistent(reverse);
  suppliers.codex.current = 'b';
  await writeFile(supplierPath, JSON.stringify(suppliers));
  assert.deepEqual(await codexValidateSupplierPersistent(reverse), validation);
  const switchError = await codexPreconnectPersistent(reverse).then(() => null, error => error);
  assert.deepEqual(validation, switchError
    ? { supported: false, errorCode: 'CODEX_PROVIDER_SWITCH_UNSUPPORTED' } : { supported: true });
  assert.equal(calls.length, beforeReverse);
  if (switchError) {
    assert.equal(switchError.code, 'CODEX_PROVIDER_SWITCH_UNSUPPORTED');
    await completed(send(builtinThread, gpt));
    assert.deepEqual(calls.slice(beforeReverse), [{ path: '/openai/v1/responses', model: gpt }]);
  } else {
    // Older CLIs accept this resume. Verify that its next turn actually uses B.
    expected = 'b';
    await completed(send(reverse, flash));
    assert.deepEqual(calls.slice(beforeReverse), [{ path: '/b/v1/responses', model: flash }]);
  }
  await codexShutdownPersistentRuntimes();

  await t.test('restores a managed conversation to the configured built-in destination', {
    skip: process.env.CODEX_CLI_TEST_VERSION === '0.146.0' && 'CLI predates provider-mismatch recovery',
  }, async () => {
    expected = 'b';
    const managed = { ...small, channelId: 'managed-to-builtin', threadId: undefined };
    await completed(send(managed, flash));
    expected = 'openai';
    const restored = { ...builtin, channelId: managed.channelId, threadId: rootThreads.get(flash) };
    const beforeRestore = calls.length;
    assert.deepEqual(await codexValidateSupplierPersistent(restored), { supported: true });
    await codexPreconnectPersistent(restored);
    assert.equal(calls.length, beforeRestore);
    expectNativeCompaction = true;
    try {
      await completed(codexCompactPersistent(restored));
    } finally {
      expectNativeCompaction = false;
    }
    await completed(codexReviewPersistent(restored));
    await completed(send(restored, gpt));
    assert.deepEqual(calls.slice(beforeRestore), Array(3).fill({ path: '/openai/v1/responses', model: gpt }));
  });
  assert.deepEqual(mismatches, [], 'Every request must use the selected supplier as a unit');
  assert.equal(await readFile(nativePath, 'utf8'), builtinConfig);
});
