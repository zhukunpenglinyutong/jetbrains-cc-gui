import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CodexAppServerClient, ClassifiedError } from './codex-appserver-client.js';
import { CodexAppServerService } from './codex-appserver-service.js';
import { ASYNC_QUESTION_DISMISSED } from './codex-async-questions.js';
import { readCodexSteerIds, __testing as steerLedgerTesting } from './codex-steer-ledger.js';
import { startPeerWithStreams, THREAD_ID, CHILD_THREAD_ID } from './testing/codex-stdio-peer.js';

const here = dirname(fileURLToPath(import.meta.url));

// Steer attempts are recorded in the shared steer ledger; keep the test run
// out of the real ~/.codemoss directory.
const steerLedgerBaseDir = mkdtempSync(join(tmpdir(), 'codex-steer-ledger-'));
steerLedgerTesting.setBaseDir(steerLedgerBaseDir);
after(() => {
  steerLedgerTesting.setBaseDir(null);
  rmSync(steerLedgerBaseDir, { recursive: true, force: true });
});

/**
 * In-process service + peer harness. Every test gets isolated streams and a
 * peer dispatch counter so wire-level assertions (turn/start count, resume
 * count) are direct.
 */
function makeService({
  scenario = 'early-notification',
  clientOpts = {},
  serviceOpts = {},
  peerOpts = {},
} = {}) {
  const dispatchCounts = new Map();
  const dispatched = [];
  const events = [];
  let client = null;
  let peer = null;

  // Each runtime generation gets fresh streams and a fresh peer, mirroring
  // production where a generation owns a fresh child process.
  const service = new CodexAppServerService({
    sessionEpoch: '7',
    channelId: 'channel-test',
    stopBudgetMs: 400,
    ...serviceOpts,
    clientFactory: (launch = {}) => {
      const clientToPeer = new PassThrough();
      const peerToClient = new PassThrough();
      const peerStderr = new PassThrough();
      const childEvents = new EventEmitter();
      peer = startPeerWithStreams({
        scenario,
        input: clientToPeer,
        output: peerToClient,
        stderr: peerStderr,
        onExit: (code) => {
          childEvents.emit('exit', code, null);
          peerToClient.end();
          peerStderr.end();
          setImmediate(() => childEvents.emit('close', code, null));
        },
        ...peerOpts,
      });
      const originalDispatch = peer.dispatch.bind(peer);
      peer.dispatch = (method, params, id) => {
        dispatchCounts.set(method, (dispatchCounts.get(method) || 0) + 1);
        dispatched.push({ method, params });
        return originalDispatch(method, params, id);
      };
      client = new CodexAppServerClient({
        command: ['in-process-peer'],
        contextSupportProbe: async () => true,
        ...clientOpts,
        ...(launch.modelProvider && launch.nativeConfig
          ? { modelProvider: launch.modelProvider, nativeConfig: launch.nativeConfig } : {}),
        spawnFn: () => ({
          stdin: clientToPeer,
          stdout: peerToClient,
          stderr: peerStderr,
          pid: -1,
          on: childEvents.on.bind(childEvents),
          emit: childEvents.emit.bind(childEvents),
          kill: () => true,
        }),
      });
      return client;
    },
  });
  service.on('codex_event', (event) => events.push(event));
  return { service, getPeer: () => peer, events, dispatchCounts, dispatched, getClient: () => client };
}

function eventsOf(events, kind) {
  return events.filter((event) => event.kind === kind);
}

function legacyProviderFixture({ rejectedError = null, beforeReplacement = null, recordedProvider,
  acceptedProvider = 'OpenAI' } = {}) {
  const nativeConfig = { model_providers: { ccgui_session: { name: 'Selected supplier',
    base_url: 'https://bound.example.invalid/v1', wire_api: 'responses', env_key: 'CODEX_API_KEY' } } };
  const fixture = makeService({ serviceOpts: { launchOptions: { nativeConfig, modelProvider: 'ccgui_session' } } });
  const factory = fixture.service.clientFactory;
  const clients = [];
  const resumes = [];
  fixture.service.clientFactory = async options => {
    if (options.modelProvider === acceptedProvider) await beforeReplacement?.();
    const client = factory(options);
    clients.push({ client, options });
    const request = client.request.bind(client);
    client.request = async (method, params, ...rest) => {
      if (method === 'thread/read' && recordedProvider !== undefined) {
        return { thread: { id: params.threadId, modelProvider: recordedProvider } };
      }
      if (method === 'thread/resume') {
        resumes.push(structuredClone(params));
        if (options.modelProvider !== acceptedProvider) {
          throw rejectedError ?? new ClassifiedError('RPC_ERROR', 'This chat uses OpenAI, but the current provider differs', {
            method, rpcCode: -32600, data: { type: 'modelProviderMismatch',
              modelProvider: 'OpenAI', currentModelProvider: 'ccgui_session' },
          });
        }
      }
      return request(method, params, ...rest);
    };
    return client;
  };
  return { ...fixture, clients, resumes, nativeConfig };
}

test('a legacy provider resume shared by preconnect and send keeps the thread and sends exactly once', async () => {
  const fixture = legacyProviderFixture();
  const { service, clients, resumes, nativeConfig, dispatchCounts } = fixture;
  const beforeConfig = structuredClone(nativeConfig);
  try {
    await service.ensureRuntime();
    const preconnect = service.preconnect({ threadId: THREAD_ID });
    const send = service.send({ threadId: THREAD_ID, input: [] });
    await preconnect;
    assert.equal((await send).outcome, 'completed');
    assert.equal(resumes.length, 2);
    assert.equal(clients.length, 2);
    assert.equal(clients[0].client.closeRequested, true);
    assert.equal(clients[1].options.modelProvider, 'OpenAI');
    assert.deepEqual(clients[1].options.nativeConfig.model_providers.OpenAI, nativeConfig.model_providers.ccgui_session);
    assert.deepEqual(nativeConfig, beforeConfig);
    assert.equal(service.rootThreadId, THREAD_ID);
    assert.equal(service.bootstrapInFlight, false);
    assert.equal(dispatchCounts.get('thread/start') ?? 0, 0);
    assert.equal(dispatchCounts.get('turn/start'), 1);
    assert.equal(eventsOf(fixture.events, 'operationDone').length, 1);
    await service.resetRuntime();
    await service.preconnect({ threadId: THREAD_ID });
    assert.equal(clients.length, 3);
    assert.equal(clients[2].options.modelProvider, 'OpenAI', 'cold startup retains the native history alias');
    assert.equal(resumes.length, 3, 'cold restore does not repeat the rejected provider');
    assert.equal((await service.send({ threadId: THREAD_ID, input: [] })).outcome, 'completed');
    assert.equal(dispatchCounts.get('turn/start'), 2);
  } finally { await service.resetRuntime(); }
});

for (const recordedProvider of ['OpenAI', 'codemoss_session']) {
  test(`a thread recorded under ${recordedProvider} resumes under that id without a rejected resume`, async () => {
    // Pre-supplier chats used OpenAI; chats from 0.6.6 used codemoss_session before the rename.
    const fixture = legacyProviderFixture({ recordedProvider, acceptedProvider: recordedProvider });
    const { service, clients, resumes, nativeConfig } = fixture;
    try {
      await service.preconnect({ threadId: THREAD_ID });
      assert.deepEqual(resumes.map(params => params.modelProvider), [recordedProvider]);
      assert.equal(clients.length, 2);
      assert.equal(clients[1].options.modelProvider, recordedProvider);
      assert.deepEqual(clients[1].options.nativeConfig.model_providers[recordedProvider],
        nativeConfig.model_providers.ccgui_session);
      assert.equal((await service.send({ threadId: THREAD_ID, input: [] })).outcome, 'completed');
    } finally { await service.resetRuntime(); }
  });
}

test('a thread recorded under a reserved built-in provider keeps the bound supplier id', async () => {
  // Codex rejects redefining openai, so aliasing would only stop a resume older CLIs accept.
  const fixture = legacyProviderFixture({ recordedProvider: 'openai', acceptedProvider: 'ccgui_session' });
  const { service, clients, resumes } = fixture;
  try {
    await service.preconnect({ threadId: THREAD_ID });
    assert.deepEqual(resumes.map(params => params.modelProvider), ['ccgui_session']);
    assert.equal(clients.length, 1);
  } finally { await service.resetRuntime(); }
});

test('a reserved-provider mismatch preserves the history and explains recovery', async () => {
  const rejectedError = new ClassifiedError('RPC_ERROR', 'Provider mismatch', {
    method: 'thread/resume', rpcCode: -32600, data: { type: 'modelProviderMismatch',
      modelProvider: 'openai', currentModelProvider: 'ccgui_session' },
  });
  const { service, clients, dispatchCounts } = legacyProviderFixture({ recordedProvider: 'openai', rejectedError });
  try {
    await assert.rejects(service.preconnect({ threadId: THREAD_ID }), {
      code: 'CODEX_PROVIDER_SWITCH_UNSUPPORTED',
      message: /Keep its current supplier, or start a new conversation/,
    });
    assert.equal(clients.length, 1);
    assert.equal(dispatchCounts.get('turn/start') ?? 0, 0);
  } finally { await service.resetRuntime(); }
});

test('an alias with inherited headers is rejected before opening a replacement writer', async () => {
  const { service, clients, resumes } = legacyProviderFixture({ recordedProvider: 'OpenAI' });
  try {
    await service.ensureRuntime();
    service.activeConfig = { model_providers: { OpenAI: { http_headers: { 'X-Old-Route': 'fixture' } } } };
    await assert.rejects(service.preconnect({ threadId: THREAD_ID }), { code: 'CODEX_PROVIDER_HEADERS_CONFLICT' });
    assert.equal(clients.length, 1);
    assert.equal(resumes.length, 0);
  } finally { await service.resetRuntime(); }
});

test('a provider mismatch reported only in the Codex 0.169 message still resumes the legacy thread', async () => {
  // 0.169 moved the check into config loading and no longer attaches the structured mismatch data.
  const fixture = legacyProviderFixture({ rejectedError: new ClassifiedError('RPC_ERROR',
    "failed to load configuration: Cannot change this thread's model provider from `OpenAI` to `ccgui_session` on resume.",
    { method: 'thread/resume', rpcCode: -32600 }) });
  const { service, clients } = fixture;
  try {
    await service.preconnect({ threadId: THREAD_ID });
    assert.equal(clients.length, 2);
    assert.equal(clients[1].options.modelProvider, 'OpenAI');
    assert.equal((await service.send({ threadId: THREAD_ID, input: [] })).outcome, 'completed');
    assert.equal(service.rootThreadId, THREAD_ID);
  } finally { await service.resetRuntime(); }
});

test('reset while preparing a legacy provider replacement cannot resurrect the runtime or send a turn', async () => {
  let release;
  let preparing = false;
  const gate = new Promise(resolve => { release = resolve; });
  const fixture = legacyProviderFixture({ beforeReplacement: async () => { preparing = true; await gate; } });
  try {
    const connecting = fixture.service.preconnect({ threadId: THREAD_ID });
    const rejected = assert.rejects(connecting, /runtime changed during provider recovery/);
    await waitFor(() => preparing, 1000, 'provider replacement preparation');
    await fixture.service.resetRuntime();
    release();
    await rejected;
    assert.equal(fixture.clients.at(-1).client.closeRequested, true);
    assert.equal(fixture.clients.at(-1).client.child, null, 'released replacement never spawns');
    assert.equal(fixture.service.state, 'stopped');
    assert.equal(fixture.dispatchCounts.get('turn/start') ?? 0, 0);
  } finally { release(); await fixture.service.resetRuntime(); }
});

test('cancelling a shared send allows the legacy preconnect to recover without sending the cancelled message', async () => {
  let release;
  let preparing = false;
  const gate = new Promise(resolve => { release = resolve; });
  const fixture = legacyProviderFixture({ beforeReplacement: async () => { preparing = true; await gate; } });
  const { service } = fixture;
  try {
    await service.ensureRuntime();
    const connecting = service.preconnect({ threadId: THREAD_ID });
    const operation = service.enqueueOperation({ kind: 'send', threadId: THREAD_ID, markerPayload: { input: [] } });
    await waitFor(() => preparing && service.bootstrapInFlight, 1000, 'shared provider recovery');
    await service.stopOperation(operation.clientOperationId);
    release();
    await connecting;
    assert.equal((await operation.promise).outcome, 'cancelled');
    assert.equal(service.rootThreadId, THREAD_ID);
    assert.equal(service.bootstrapInFlight, false);
    assert.equal(fixture.dispatchCounts.get('turn/start') ?? 0, 0);
    assert.equal((await service.send({ threadId: THREAD_ID, input: [] })).outcome, 'completed');
  } finally { release(); await service.resetRuntime(); }
});

test('text-only provider errors are preserved without guessing a replacement or replaying work', async () => {
  const failure = new ClassifiedError('RPC_ERROR', 'This chat uses OpenAI, but the current provider differs', {
    method: 'thread/resume', rpcCode: -32600,
  });
  const fixture = legacyProviderFixture({ rejectedError: failure });
  try {
    await assert.rejects(fixture.service.preconnect({ threadId: THREAD_ID }), error => error.cause === failure);
    assert.equal(fixture.clients.length, 1);
    assert.equal(fixture.resumes.length, 1);
    assert.equal(fixture.dispatchCounts.get('turn/start') ?? 0, 0);
  } finally { await fixture.service.resetRuntime(); }
});

test('native configuration and guardian warnings remain visible without finishing a running turn', async () => {
  const fixture = makeService({ scenario: 'never-respond' });
  const operation = fixture.service.enqueueOperation({ kind: 'send', markerPayload: { input: [{ type: 'text', text: 'Keep working' }] } });
  await waitFor(() => operation.nativeTurnId, 1000, 'warning test turn');
  const peer = fixture.getPeer();
  try {
    const client = fixture.getClient();
    client.sanitizeDiagnostic = text => text.replaceAll('fixture-secret', '[redacted]');
    for (const method of ['warning', 'configWarning', 'guardianWarning', 'deprecationNotice']) {
      peer.notify({ method, params: { threadId: operation.threadId,
        summary: 'Check native configuration', message: 'Check native configuration', details: 'fixture-secret is obsolete' } });
    }
    const warnings = eventsOf(fixture.events, 'nativeWarning');
    assert.equal(warnings.length, 4);
    assert.ok(warnings.every(event => event.payload.message.includes('Check native configuration')));
    assert.ok(warnings.every(event => !event.payload.message.includes('fixture-secret')));
    assert.equal(fixture.service.busy, true);
  } finally { await fixture.service.resetRuntime(); }
});

const OUTDATED_CLI_USER_AGENT = 'codemoss_intellij/0.159.0 (Mac OS 27.0.1; arm64) unknown (codemoss_intellij; 0.6.4)';

async function completeSend({ service, getPeer }, threadId) {
  const operation = service.enqueueOperation({ kind: 'send', threadId, markerPayload: { input: [] } });
  await waitFor(() => operation.nativeTurnId, 1000, 'turn identity');
  getPeer().notify({ method: 'turn/completed', params: { threadId: operation.threadId,
    turn: { id: operation.nativeTurnId, status: 'completed' } } });
  assert.equal((await operation.promise).outcome, 'completed');
  return operation;
}

test('tells the first send about an outdated CLI and not the sends after it', async () => {
  const fixture = makeService({ scenario: 'never-respond', peerOpts: { userAgent: OUTDATED_CLI_USER_AGENT } });
  try {
    const first = await completeSend(fixture);
    await completeSend(fixture, first.threadId);
    const warnings = eventsOf(fixture.events, 'nativeWarning');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].payload.method, 'cliVersionOutdated');
    assert.equal(warnings[0].payload.version, '0.159.0');
    assert.equal(warnings[0].payload.minimumVersion, '0.160.0');
    assert.match(warnings[0].payload.message, /Codex CLI 0\.159\.0 .*0\.160\.0/);
  } finally { await fixture.service.resetRuntime(); }
});

test('keeps the outdated CLI notice for the first send when a read started the runtime', async () => {
  // Java drops events for a channel with no callback, which is the case before the first send.
  const fixture = makeService({ scenario: 'never-respond', peerOpts: { userAgent: OUTDATED_CLI_USER_AGENT } });
  try {
    await fixture.service.ensureRuntime();
    assert.equal(eventsOf(fixture.events, 'nativeWarning').length, 0);
    await completeSend(fixture);
    assert.equal(eventsOf(fixture.events, 'nativeWarning').length, 1);
  } finally { await fixture.service.resetRuntime(); }
});

test('repeats the outdated CLI notice for a new runtime, which may run a different CLI', async () => {
  const fixture = makeService({ scenario: 'never-respond', peerOpts: { userAgent: OUTDATED_CLI_USER_AGENT } });
  try {
    await completeSend(fixture);
    await fixture.service.resetRuntime();
    await completeSend(fixture);
    assert.equal(eventsOf(fixture.events, 'nativeWarning').length, 2);
  } finally { await fixture.service.resetRuntime(); }
});

for (const [label, userAgent] of [
  ['a CLI at the recommended minimum', 'codemoss_intellij/0.160.0 (Mac OS 27.0.1; arm64) unknown'],
  ['a user agent without a release version', 'codex-test-peer/1.0'],
  ['a local CLI build', 'codemoss_intellij/0.0.0 (Mac OS 27.0.1; arm64) unknown'],
]) {
  test(`stays quiet about the CLI version for ${label}`, async () => {
    const fixture = makeService({ scenario: 'never-respond', peerOpts: { userAgent } });
    try {
      await completeSend(fixture);
      assert.equal(eventsOf(fixture.events, 'nativeWarning').length, 0);
    } finally { await fixture.service.resetRuntime(); }
  });
}

test('idle deletion refuses an active turn and its queued successor without interrupting either', async () => {
  const { service, dispatchCounts } = makeService({ scenario: 'never-respond' });
  const first = service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } });
  let second;
  try {
    await waitFor(() => first.nativeTurnId, 1000, 'active turn before deletion');
    second = service.enqueueOperation({ kind: 'compact', threadId: first.threadId });
    await assert.rejects(service.releaseThread(first.threadId, { onlyIfIdle: true }), { code: 'SESSION_RUNNING' });
    assert.equal(first.settled, false);
    assert.equal(second.settled, false);
    assert.equal(service.queue.includes(second), true);
    assert.equal(dispatchCounts.get('turn/interrupt') ?? 0, 0);
    assert.equal(service.idleReleaseInProgress, false);
  } finally {
    await service.resetRuntime();
    await Promise.all([first.promise, second?.promise]);
  }
});

test('idle deletion preserves a child question after its parent turn has completed', async () => {
  const { service, events, dispatchCounts } = makeService({ scenario: 'child-interaction' });
  try {
    const send = service.send({ input: [], clientMessageId: 'idle-delete-child' });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'child question');
    const request = eventsOf(events, 'interactionRequested')[0];
    assert.equal((await send).outcome, 'completed');
    assert.equal(service.busy, false);
    await assert.rejects(service.releaseThread(service.rootThreadId, { onlyIfIdle: true }), { code: 'SESSION_RUNNING' });
    assert.equal(service.pendingInteractions.size, 1);
    assert.equal(dispatchCounts.get('turn/interrupt') ?? 0, 0);
    assert.equal(service.respondInteraction(request.payload.rpcId, { decision: 'decline' }), true);
    await service.releaseThread(service.rootThreadId, { onlyIfIdle: true });
  } finally { await service.resetRuntime(); }
});

test('idle deletion preserves a running verified child after its approval and parent have completed', async () => {
  const { service, events, getPeer, getClient, dispatchCounts } = makeService({ scenario: 'child-interaction' });
  try {
    await service.ensureRuntime();
    const peer = getPeer();
    const notify = peer.notify.bind(peer);
    let childTerminal;
    peer.notify = notification => {
      if (notification.method === 'turn/completed' && notification.params.threadId === CHILD_THREAD_ID) {
        childTerminal = notification;
        return;
      }
      return notify(notification);
    };
    const send = service.send({ input: [], clientMessageId: 'idle-delete-running-child' });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'child approval');
    const request = eventsOf(events, 'interactionRequested')[0];
    assert.equal((await send).outcome, 'completed');
    notify({ method: 'turn/started', params: { threadId: CHILD_THREAD_ID,
      turn: { id: 'turn-child-0001', status: 'inProgress' } } });
    await waitFor(() => service.threads.get(CHILD_THREAD_ID)?.state === 'running');
    assert.equal(service.respondInteraction(request.payload.rpcId, { decision: 'accept' }), true);
    await waitFor(() => childTerminal, 1000, 'child continues after approval');
    const child = service.threads.get(CHILD_THREAD_ID);
    assert.equal(child.relationVerified, true);
    assert.equal(child.rootThreadId, THREAD_ID);
    assert.equal(service.busy, false);
    assert.equal(service.pendingInteractions.size, 0);
    assert.equal(service.operations.size, 0);
    const client = getClient();
    assert.equal(service.canChangeRoute(), false, 'a running child still owns the current route');
    await assert.rejects(service.releaseThread(THREAD_ID, { onlyIfIdle: true }), { code: 'SESSION_RUNNING' });
    assert.equal(client.alive, true);
    assert.equal(child.state, 'running');
    assert.equal(service.idleReleaseInProgress, false);
    assert.equal(dispatchCounts.get('turn/interrupt') ?? 0, 0);
    notify(childTerminal);
    await waitFor(() => child.state === 'idle');
    assert.equal(service.canChangeRoute(), true);
    assert.deepEqual(await service.releaseThread(THREAD_ID, { onlyIfIdle: true }), { released: THREAD_ID });
    assert.equal(client.alive, false);
  } finally { await service.resetRuntime(); }
});

test('idle deletion waits for every native child to finish', async () => {
  const { service, getPeer, getClient } = makeService();
  try {
    await service.preconnect({ threadId: THREAD_ID });
    const peer = getPeer();
    for (const threadId of [CHILD_THREAD_ID, 'second-native-child']) {
      peer.notify({ method: 'turn/started', params: { threadId, turn: { id: `${threadId}-turn`, status: 'inProgress' } } });
    }
    await waitFor(() => service.threads.get('second-native-child')?.state === 'running');
    peer.notify({ method: 'turn/completed', params: { threadId: CHILD_THREAD_ID,
      turn: { id: `${CHILD_THREAD_ID}-turn`, status: 'completed' } } });
    await waitFor(() => service.threads.get(CHILD_THREAD_ID)?.state === 'idle');
    await assert.rejects(service.releaseThread(THREAD_ID, { onlyIfIdle: true }), { code: 'SESSION_RUNNING' });
    assert.equal(getClient().alive, true);
    peer.notify({ method: 'turn/completed', params: { threadId: 'second-native-child',
      turn: { id: 'second-native-child-turn', status: 'completed' } } });
    await waitFor(() => service.threads.get('second-native-child')?.state === 'idle');
    assert.deepEqual(await service.releaseThread(THREAD_ID, { onlyIfIdle: true }), { released: THREAD_ID });
  } finally { await service.resetRuntime(); }
});

test('idle deletion protects an in-flight resume on an already ready runtime', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  let releaseResume;
  let connecting;
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    const gate = new Promise(resolve => { releaseResume = resolve; });
    client.request = (method, params, options) => method === 'thread/resume'
      ? gate.then(() => request(method, params, options)) : request(method, params, options);
    connecting = service.preconnect({ threadId: THREAD_ID });
    await waitFor(() => service.threadResumes.size === 1);
    await assert.rejects(service.releaseThread(THREAD_ID, { onlyIfIdle: true }), { code: 'SESSION_RUNNING' });
    assert.equal(client.alive, true);
    assert.equal(service.idleReleaseInProgress, false);
    releaseResume();
    await connecting;
    assert.equal(dispatchCounts.get('thread/resume'), 1);
    await service.releaseThread(THREAD_ID, { onlyIfIdle: true });
  } finally {
    releaseResume?.();
    await connecting?.catch(() => {});
    await service.resetRuntime();
  }
});

test('an idle deletion retires its owner before new sends or preconnects can revive it', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  try {
    await service.preconnect({ threadId: THREAD_ID });
    const client = getClient();
    const releasing = service.releaseThread(THREAD_ID, { onlyIfIdle: true });
    assert.throws(() => service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } }), { code: 'THREAD_RELEASING' });
    await assert.rejects(service.preconnect({ threadId: THREAD_ID }), { code: 'THREAD_RELEASING' });
    assert.deepEqual(await releasing, { released: THREAD_ID });
    await assert.rejects(service.ensureRuntime(), { code: 'THREAD_RELEASING' });
    assert.equal(client.alive, false);
    assert.equal(service.client, null);
    assert.equal(service.state, 'stopped');
    assert.equal(dispatchCounts.get('initialize'), 1);
    assert.equal(dispatchCounts.get('turn/start') ?? 0, 0);
  } finally { await service.resetRuntime(); }
});

test('an initializing owner is protected until its preconnect has completed', async () => {
  const { service, dispatchCounts } = makeService();
  try {
    const connecting = service.preconnect({ threadId: THREAD_ID });
    await assert.rejects(service.releaseThread(THREAD_ID, { onlyIfIdle: true }), { code: 'SESSION_RUNNING' });
    await connecting;
    await service.releaseThread(THREAD_ID, { onlyIfIdle: true });
    assert.equal(dispatchCounts.get('initialize'), 1);
  } finally { await service.resetRuntime(); }
});

test('a failed idle runtime can be released without starting a replacement child', async () => {
  const { service, dispatchCounts } = makeService({ scenario: 'disconnect-mid-turn' });
  try {
    assert.equal((await service.send({ input: [] })).outcome, 'failed');
    await waitFor(() => service.state === 'failed', 1000, 'failed runtime');
    await service.releaseThread(service.rootThreadId, { onlyIfIdle: true });
    assert.equal(service.client, null);
    assert.equal(service.state, 'stopped');
    assert.equal(dispatchCounts.get('initialize'), 1);
    assert.equal(dispatchCounts.get('turn/start'), 1);
  } finally { await service.resetRuntime(); }
});

async function asyncQuestionFixture(serviceOpts = {}) {
  const fixture = makeService({ scenario: 'never-respond', serviceOpts });
  const operation = fixture.service.enqueueOperation({ kind: 'send',
    markerPayload: { input: [{ type: 'text', text: 'Ask A, B or C' }] } });
  await waitFor(() => operation.nativeTurnId, 1000, 'async question turn');
  const peer = fixture.getPeer();
  for (const id of peer.pendingAcks.keys()) peer.ackPending(id, { turn: { id: operation.nativeTurnId } });
  const params = { threadId: operation.threadId, turnId: operation.nativeTurnId,
    item: { type: 'agentMessage', id: 'async-question-item', text: 'Choose an answer', delivery: 'async',
      questions: [{ title: 'Choose A, B or C', options: ['A', 'B', 'C'] }, { title: 'Any comment?', options: null }] } };
  const publish = () => peer.notify({ method: 'item/completed', params });
  publish();
  await waitFor(() => eventsOf(fixture.events, 'interactionRequested').length, 1000, 'async dialog');
  return { ...fixture, operation, peer, params, publish,
    request: eventsOf(fixture.events, 'interactionRequested')[0],
    result: { answers: { 'question-1': { answers: ['B'] }, 'question-2': { answers: ['Test comment'] } } } };
}

test('Codex 0.163 async agent messages open one nonblocking choice/free-text dialog and steer only their turn', async () => {
  const fixture = await asyncQuestionFixture();
  try {
    const { service, peer, request, result, operation } = fixture;
    const replies = [];
    const originalDispatch = peer.dispatch.bind(peer);
    peer.dispatch = (method, params, id) => {
      if (method === 'turn/steer') { replies.push(params); peer.reply(id, { turnId: params.expectedTurnId }); return; }
      return originalDispatch(method, params, id);
    };
    assert.equal(request.payload.params.isBlocking, false);
    assert.deepEqual(request.payload.params.questions[0].options.map(option => option.label), ['A', 'B', 'C']);
    assert.deepEqual(request.payload.params.questions[1].options, []);
    fixture.publish();
    assert.equal(eventsOf(fixture.events, 'interactionRequested').length, 1);
    assert.equal(await service.respondInteraction(request.payload.rpcId, { answers: { unknown: { answers: ['A'] } } }), false);
    assert.equal(service.pendingInteractions.size, 1);
    assert.deepEqual(await service.respondInteraction(request.payload.rpcId, result), { replied: true });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].expectedTurnId, operation.nativeTurnId);
    assert.ok(replies[0].input[0].text.startsWith('Answers to your questions (request: async-question-item):\n\n'));
    assert.match(replies[0].input[0].text, /Choose A, B or C\nB/);
    assert.match(replies[0].input[0].text, /Any comment\?\nTest comment/);
    assert.equal(service.respondInteraction(request.payload.rpcId, result), false);
    fixture.publish();
    assert.equal(eventsOf(fixture.events, 'interactionRequested').length, 1);
    assert.equal(eventsOf(fixture.events, 'interactionResolved').length, 1);
    assert.equal(service.busy, true);
  } finally { await fixture.service.resetRuntime(); }
});

test('async answers after a terminal use a tracked follow-up instead of an unowned native turn', async () => {
  const fixture = await asyncQuestionFixture();
  try {
    const { service, peer, operation, request, result } = fixture;
    peer.notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed' } } });
    await operation.promise;
    const response = await service.respondInteraction(request.payload.rpcId, result);
    assert.equal(response.replied, true);
    assert.equal(response.followUp.threadId, operation.threadId);
    assert.match(response.followUp.text, /\nB\n/);
    assert.equal(fixture.dispatchCounts.get('turn/start'), 1);
    assert.equal(fixture.dispatchCounts.get('turn/steer') ?? 0, 0);
  } finally { await fixture.service.resetRuntime(); }
});

/** Routes turn/steer to {@code onSteer}; every other method keeps the scenario's behaviour. */
function interceptSteer(peer, onSteer) {
  const steers = [];
  const originalDispatch = peer.dispatch.bind(peer);
  peer.dispatch = (method, params, id) => {
    if (method !== 'turn/steer') return originalDispatch(method, params, id);
    steers.push(params);
    return onSteer(params, id);
  };
  return steers;
}

test('dismissing an async question tells its running turn instead of interrupting it', async () => {
  const fixture = await asyncQuestionFixture();
  try {
    const { service, peer, operation, request } = fixture;
    fixture.getClient().replyServerRequest = () => { throw new Error('async questions are not reverse RPCs'); };
    const steers = interceptSteer(peer, (params, id) => peer.reply(id, { turnId: params.expectedTurnId }));
    assert.deepEqual(await service.respondInteraction(request.payload.rpcId, { answers: {} }), { replied: true });
    assert.equal(service.pendingInteractions.size, 0);
    assert.equal(steers.length, 1);
    assert.equal(steers[0].expectedTurnId, operation.nativeTurnId);
    const notice = steers[0].input[0].text;
    assert.ok(notice.startsWith('Answers to your questions (request: async-question-item):\n\n'));
    assert.ok(notice.includes(`Choose A, B or C\n${ASYNC_QUESTION_DISMISSED}`));
    assert.ok(notice.includes(`Any comment?\n${ASYNC_QUESTION_DISMISSED}`));
    assert.equal(fixture.dispatchCounts.get('turn/interrupt') ?? 0, 0);
    assert.equal(operation.cancelRequested, false);
    assert.equal(service.busy, true);
  } finally { await fixture.service.resetRuntime(); }
});

test('a dismissal its still-running turn refuses falls back to stopping that turn', async () => {
  const fixture = await asyncQuestionFixture();
  try {
    const { service, peer, operation, request } = fixture;
    interceptSteer(peer, (_params, id) => peer.replyError(id, { code: -32602, message: 'Turn is not steerable' }));
    assert.deepEqual(await service.respondInteraction(request.payload.rpcId, { answers: {} }), { replied: true });
    assert.equal(service.pendingInteractions.size, 0);
    assert.equal(eventsOf(fixture.events, 'interactionResolved').length, 1);
    // The agent never learned the question was closed, so it must not wait for an answer forever.
    await waitFor(() => fixture.dispatchCounts.get('turn/interrupt') === 1, 1000, 'refused dismissal interrupt');
    assert.equal((await operation.promise).outcome, 'interrupted');
  } finally { await fixture.service.resetRuntime(); }
});

test('a dismissal whose notice may still land only closes the question', async () => {
  const fixture = await asyncQuestionFixture({ asyncQuestionSteerTimeoutMs: 50 });
  try {
    const { service, peer, operation, request } = fixture;
    interceptSteer(peer, () => {});
    assert.deepEqual(await service.respondInteraction(request.payload.rpcId, { answers: {} }), { replied: true });
    assert.equal(service.pendingInteractions.size, 0);
    assert.equal(fixture.dispatchCounts.get('turn/interrupt') ?? 0, 0);
    assert.equal(operation.cancelRequested, false);
  } finally { await fixture.service.resetRuntime(); }
});

test('a written answer whose steer times out is reported unconfirmed and can never be steered twice', async () => {
  const fixture = await asyncQuestionFixture({ asyncQuestionSteerTimeoutMs: 50 });
  try {
    const { service, peer, request, result } = fixture;
    // The peer receives the steer but never acknowledges it: it may still take effect.
    const steers = interceptSteer(peer, () => {});
    await assert.rejects(service.respondInteraction(request.payload.rpcId, result), { code: 'DELIVERY_UNCONFIRMED' });
    assert.equal(service.hasPendingInteraction(request.payload.rpcId), false);
    assert.equal(eventsOf(fixture.events, 'interactionResolved').length, 1);
    assert.equal(service.respondInteraction(request.payload.rpcId, result), false);
    assert.equal(steers.length, 1);
  } finally { await fixture.service.resetRuntime(); }
});

test('a steer Codex accepted while its turn was ending still counts as delivered', async () => {
  const fixture = await asyncQuestionFixture();
  try {
    const { service, peer, operation, request, result } = fixture;
    interceptSteer(peer, (params, id) => {
      peer.notify({ method: 'turn/completed', params: { threadId: operation.threadId,
        turn: { id: operation.nativeTurnId, status: 'interrupted' } } });
      setTimeout(() => peer.reply(id, { turnId: params.expectedTurnId }), 20);
    });
    assert.deepEqual(await service.respondInteraction(request.payload.rpcId, result), { replied: true });
    assert.equal(service.pendingInteractions.size, 0);
  } finally { await fixture.service.resetRuntime(); }
});

test('typed async question cancellation releases its waiting operation', async () => {
  const fixture = await asyncQuestionFixture();
  try {
    assert.equal(fixture.service.respondInteractionError(fixture.request.payload.rpcId, -32800, 'Question expired'), true);
    await waitFor(() => fixture.dispatchCounts.get('turn/interrupt') === 1, 1000, 'expired question interrupt');
    assert.equal((await fixture.operation.promise).outcome, 'interrupted');
    assert.equal(fixture.service.pendingInteractions.size, 0);
    assert.equal(fixture.dispatchCounts.get('turn/steer') ?? 0, 0);
  } finally { await fixture.service.resetRuntime(); }
});

test('cancelling a question from a completed turn never interrupts the subsequent turn', async () => {
  const fixture = await asyncQuestionFixture();
  try {
    fixture.peer.notify({ method: 'turn/completed', params: { threadId: fixture.operation.threadId,
      turn: { id: fixture.operation.nativeTurnId, status: 'completed' } } });
    await fixture.operation.promise;
    const next = fixture.service.enqueueOperation({ kind: 'send', markerPayload: { input: [{ type: 'text', text: 'Next turn' }] } });
    await waitFor(() => next.nativeTurnId, 1000, 'subsequent turn');
    assert.deepEqual(await fixture.service.respondInteraction(fixture.request.payload.rpcId, { answers: {} }), { replied: true });
    assert.equal(fixture.dispatchCounts.get('turn/interrupt') ?? 0, 0);
    assert.equal(fixture.dispatchCounts.get('turn/steer') ?? 0, 0);
    assert.equal(next.cancelRequested, false);
  } finally { await fixture.service.resetRuntime(); }
});

test('stopping or resetting an async question cannot leave an answerable stale dialog', async () => {
  for (const reset of [false, true]) {
    const fixture = await asyncQuestionFixture();
    try {
      if (reset) await fixture.service.resetRuntime();
      else {
        fixture.peer.notify({ method: 'turn/completed', params: { threadId: fixture.operation.threadId,
          turn: { id: fixture.operation.nativeTurnId, status: 'interrupted' } } });
        await fixture.operation.promise;
      }
      assert.equal(fixture.service.pendingInteractions.size, 0);
      assert.equal(fixture.service.respondInteraction(fixture.request.payload.rpcId, fixture.result), false);
    } finally { await fixture.service.resetRuntime(); }
  }
});

test('history, foreign-thread and unstructured text items cannot become actionable async dialogs', async () => {
  const fixture = await asyncQuestionFixture();
  try {
    fixture.peer.notify({ method: 'item/completed', params: { ...fixture.params, threadId: 'foreign-thread' } });
    fixture.peer.notify({ method: 'item/completed', params: { ...fixture.params,
      item: { type: 'agentMessage', id: 'plain-text', text: 'A B C' } } });
    fixture.peer.notify({ method: 'turn/completed', params: { threadId: fixture.operation.threadId,
      turn: { id: fixture.operation.nativeTurnId, status: 'completed' } } });
    await fixture.operation.promise;
    fixture.peer.notify({ method: 'item/completed', params: { ...fixture.params,
      item: { ...fixture.params.item, id: 'historical-question' } } });
    assert.equal(eventsOf(fixture.events, 'interactionRequested').length, 1);
  } finally { await fixture.service.resetRuntime(); }
});

test('Ultra reaches the native turn unchanged and a later ordinary turn clears it without restarting', async () => {
  const { service, dispatched } = makeService();
  try {
    const settings = { model: 'gpt-6-astra', effort: 'ultra', approvalPolicy: 'on-request',
      sandbox: 'workspace-write', collaborationMode: { mode: 'default', settings: {
        model: 'gpt-6-astra', reasoning_effort: 'ultra', developer_instructions: null,
      } } };
    const first = service.send({ input: [{ type: 'text', text: 'review independent modules' }], settings });
    settings.effort = 'high';
    settings.collaborationMode.settings.reasoning_effort = 'high';
    const second = service.send({ input: [{ type: 'text', text: 'follow up' }], settings });
    assert.equal((await first).outcome, 'completed');
    assert.equal((await second).outcome, 'completed');
    const turns = dispatched.filter(entry => entry.method === 'turn/start').map(entry => entry.params);
    assert.deepEqual(turns.map(turn => turn.effort), ['ultra', 'high']);
    assert.deepEqual(turns.map(turn => turn.collaborationMode.settings.reasoning_effort), ['ultra', 'high']);
    assert.deepEqual(turns.map(turn => turn.input[0].text), ['review independent modules', 'follow up']);
    assert.ok(turns.every(turn => turn.approvalPolicy === 'on-request' && turn.sandboxPolicy.type === 'workspaceWrite'));
    assert.equal(dispatched.filter(entry => entry.method === 'thread/start').length, 1);
    assert.equal(dispatched.filter(entry => entry.method === 'initialize').length, 1);
  } finally { await service.resetRuntime(); }
});

test('Ultra fan-out exposes every native child and keeps concurrent approvals and terminals isolated', async () => {
  const markers = [];
  const { service, events, getPeer, dispatched } = makeService({ scenario: 'reverse-approval',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const childCount = 80;
  try {
    const pending = service.send({ input: [{ type: 'text', text: 'delegate the review' }],
      settings: { model: 'gpt-6-astra', effort: 'ultra' } });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1);
    const peer = getPeer();
    const operation = service.operations.get(service.activeOperationId);
    const root = service.rootThreadId;
    peer.scenario = { ...peer.scenario, async onThreadRead(params, ctx) {
      ctx.reply(ctx.currentId, { thread: { id: params.threadId, parentThreadId: root } });
    } };
    for (let index = 0; index < childCount; index += 1) {
      const childId = `ultra-child-${index}`;
      peer.notify({ method: 'item/started', params: { threadId: root, turnId: operation.nativeTurnId,
        item: { id: `activity-${index}`, type: 'subAgentActivity', kind: 'started',
          agentThreadId: childId, agentPath: `/root/reviewer_${index}`, model: 'gpt-6-astra', reasoningEffort: 'ultra' } } });
      peer.notify({ method: 'turn/started', params: { threadId: childId, turn: { id: `child-turn-${index}` } } });
      peer.serverRequest(`child-approval-${index}`, 'item/commandExecution/requestApproval', {
        threadId: childId, turnId: `child-turn-${index}`, itemId: `command-${index}`, command: 'git status',
      });
    }
    await waitFor(() => eventsOf(events, 'interactionRequested').length === childCount + 1);
    const activities = markers.filter(marker => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemType === 'subAgentActivity');
    assert.equal(activities.length, childCount, 'started children are visible before their work completes');
    assert.equal(new Set(activities.map(message => message.message.content[0].input.agentThreadId)).size, childCount);
    const approvals = eventsOf(events, 'interactionRequested').filter(event => event.threadId !== root);
    assert.equal(approvals.length, childCount);
    assert.ok(approvals.every(event => event.rootThreadId === root && event.clientOperationId == null));
    for (const [index, approval] of approvals.entries()) {
      assert.equal(service.respondInteraction(approval.payload.rpcId, { decision: index % 2 ? 'accept' : 'decline' }), true);
      peer.notify({ method: 'turn/completed', params: { threadId: approval.threadId,
        turn: { id: approval.turnId, status: index % 2 ? 'completed' : 'interrupted' } } });
    }
    assert.equal(service.busy, true, 'child terminals cannot finish the root operation');
    assert.equal(eventsOf(events, 'operationDone').length, 0);
    service.stopOperation(operation.clientOperationId);
    await waitFor(() => dispatched.some(entry => entry.method === 'turn/interrupt'));
    const interrupts = dispatched.filter(entry => entry.method === 'turn/interrupt');
    assert.deepEqual(interrupts.map(entry => entry.params), [{ threadId: root, turnId: operation.nativeTurnId }],
      'native root interruption owns cancellation, without independent plugin orchestration');
    peer.notify({ method: 'turn/completed', params: { threadId: root,
      turn: { id: operation.nativeTurnId, status: 'interrupted' } } });
    assert.equal((await pending).outcome, 'interrupted');
    assert.equal(eventsOf(events, 'operationDone').length, 1);
  } finally { await service.resetRuntime(); }
});

test('editor context stays operation-scoped and separate from native user input', async () => {
  let probes = 0;
  const { service, dispatched } = makeService({ clientOpts: { contextSupportProbe: async () => { probes += 1; return true; } } });
  const context = { ide_context: { kind: 'application', value: 'Active file: First.java' } };
  try {
    const first = service.send({ input: [{ type: 'text', text: 'first' }], additionalContext: context });
    context.ide_context.value = 'Active file: Next.java';
    const second = service.send({ input: [{ type: 'text', text: 'second' }], additionalContext: context });
    assert.equal((await first).outcome, 'completed');
    assert.equal((await second).outcome, 'completed');
    const turns = dispatched.filter(entry => entry.method === 'turn/start');
    assert.deepEqual(turns.map(entry => entry.params.input), ['first', 'second'].map(text => [{ type: 'text', text }]));
    assert.deepEqual(turns.map(entry => entry.params.additionalContext.ide_context.value), ['Active file: First.java', 'Active file: Next.java']);
    assert.equal(probes, 1);
    await service.resetRuntime();
    await service.send({ input: [{ type: 'text', text: 'cold' }], additionalContext: context });
    assert.equal(probes, 2, 'a replacement executable must be probed again');
  } finally { await service.resetRuntime(); }
});

test('legacy editor context is prefixed once without retrying turn/start', async () => {
  const { service, dispatched } = makeService({ clientOpts: { contextSupportProbe: async () => false } });
  try {
    await service.send({ input: [{ type: 'text', text: 'inspect' }],
      additionalContext: { ide_context: { kind: 'application', value: 'Active file: App.java' } } });
    const turns = dispatched.filter(entry => entry.method === 'turn/start');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].params.additionalContext, undefined);
    assert.match(turns[0].params.input[0].text, /^# Context from my IDE setup:\n/);
    assert.match(turns[0].params.input[0].text, /\n## My request for Codex:\ninspect$/);
  } finally { await service.resetRuntime(); }
});

test('stopping during schema discovery cannot create a thread or send a turn', async () => {
  let releaseProbe;
  let announceProbe;
  const probing = new Promise(resolveProbe => { announceProbe = resolveProbe; });
  const { service, dispatched } = makeService({ clientOpts: { contextSupportProbe: () => {
    announceProbe();
    return new Promise(resolveProbe => { releaseProbe = resolveProbe; });
  } } });
  try {
    const pending = service.send({ input: [{ type: 'text', text: 'cancel this' }],
      additionalContext: { ide_context: { kind: 'application', value: 'App.java' } } });
    await probing;
    service.stopOperation(service.activeOperationId);
    assert.equal((await pending).outcome, 'cancelled');
    releaseProbe(true);
    await new Promise(resolveTick => setImmediate(resolveTick));
    assert.equal(dispatched.some(entry => ['thread/start', 'thread/resume', 'turn/start'].includes(entry.method)), false);
  } finally { releaseProbe?.(false); await service.resetRuntime(); }
});

test('an immediately cancelled send never starts schema discovery', async () => {
  let probes = 0;
  const { service, dispatched } = makeService({ clientOpts: { contextSupportProbe: async () => { probes += 1; return true; } } });
  try {
    await service.ensureRuntime();
    const pending = service.send({ input: [{ type: 'text', text: 'cancel immediately' }],
      additionalContext: { ide_context: { kind: 'application', value: 'App.java' } } });
    service.stopOperation(service.activeOperationId);
    assert.equal((await pending).outcome, 'cancelled');
    await new Promise(resolveTick => setImmediate(resolveTick));
    assert.equal(probes, 0);
    assert.equal(dispatched.some(entry => ['thread/start', 'turn/start'].includes(entry.method)), false);
  } finally { await service.resetRuntime(); }
});

test('empty editor state never starts a schema probe or reuses the preceding context', async () => {
  let probes = 0;
  const { service, dispatched } = makeService({ clientOpts: { contextSupportProbe: async () => { probes += 1; return true; } } });
  try {
    await service.send({ input: [{ type: 'text', text: 'with context' }],
      additionalContext: { ide_context: { kind: 'application', value: 'App.java' } } });
    await service.send({ input: [{ type: 'text', text: 'without context' }], additionalContext: {} });
    const turns = dispatched.filter(entry => entry.method === 'turn/start');
    assert.deepEqual(turns[1].params.input, [{ type: 'text', text: 'without context' }]);
    assert.equal(turns[1].params.additionalContext, undefined);
    assert.equal(probes, 1);
  } finally { await service.resetRuntime(); }
});

test('restored usage cannot steal sends around a manual compaction', async () => {
  const markers = [];
  const { service, events } = makeService({ scenario: 'resume-replayed-usage',
    serviceOpts: { emitMarker: (operation, marker) => markers.push({ kind: operation.kind, marker }) } });
  try {
    await service.bindThread(THREAD_ID);
    for (const operation of ['send', 'compact', 'send']) {
      const pending = operation === 'compact' ? service.compact({ threadId: THREAD_ID })
        : service.send({ threadId: THREAD_ID, input: [{ type: 'text', text: 'restored request' }] });
      await waitFor(() => !service.busy && service.operations.size === 0, 1000, 'restored operation terminal');
      assert.equal((await pending).outcome, 'completed');
    }
    const terminals = eventsOf(events, 'operationDone');
    assert.equal(terminals.length, 3);
    assert(terminals.every(event => event.turnId !== 'restored-previous-turn'));
    const messages = markers.filter(entry => typeof entry.marker === 'string' && entry.marker.startsWith('[MESSAGE]'))
      .map(entry => JSON.parse(entry.marker.slice('[MESSAGE]'.length)));
    assert.equal(messages.filter(message => message.message?.content?.some(block => block.text === 'Visible restored response')).length, 2);
    assert.equal(messages.filter(message => message.message?.content?.some(block => block.thinking === 'Visible restored reasoning')).length, 2);
    assert.equal(messages.filter(message => message.message?.content?.some(block => block.name === 'bash')).length, 2);
    assert.equal(messages.some(message => message.codexTurnId === 'restored-previous-turn'), false);
    assert.equal(messages.some(message => JSON.stringify(message).includes('Old turn plan')), false);
  } finally { await service.resetRuntime(); }
});

test('native thread naming uses the owned root and relays name notifications', async () => {
  const fixture = makeService();
  await fixture.service.send({ input: [{ type: 'text', text: 'hello' }] });
  const threadId = fixture.service.rootThreadId;
  try {
    await fixture.service.setThreadName(threadId, 'Inspect commands');
    assert.deepEqual(fixture.dispatched.find(call => call.method === 'thread/name/set')?.params,
      { threadId, name: 'Inspect commands' });
    assert.equal(eventsOf(fixture.events, 'threadNameUpdated')[0].payload.threadName, 'Inspect commands');
    await assert.rejects(fixture.service.setThreadName('another-thread', 'wrong'), /no longer active/);
    assert.equal(fixture.dispatchCounts.get('thread/name/set'), 1);
  } finally {
    await fixture.service.resetRuntime();
  }
});

test('module context and role initialize native threads without entering user turns', async () => {
  const instructions = 'Selected role\n\n## Project Modules\n\n- main\n- test';
  const { service, dispatched } = makeService({ serviceOpts: { launchOptions: { developerInstructions: instructions } } });
  service.updateSettings({ developerInstructions: instructions });
  try {
    for (const text of ['first prompt', 'next prompt']) {
      assert.equal((await service.send({ input: [{ type: 'text', text }] })).outcome, 'completed');
    }
    await service.resetRuntime();
    assert.equal((await service.send({ input: [{ type: 'text', text: 'cold prompt' }] })).outcome, 'completed');
    const initialization = dispatched.filter((entry) => ['thread/start', 'thread/resume'].includes(entry.method));
    assert.deepEqual(initialization.map((entry) => entry.method), ['thread/start', 'thread/resume']);
    assert.equal(initialization[1].params.excludeTurns, true, 'Cold sends must not hydrate the historical transcript');
    for (const entry of initialization) assert.equal(entry.params.developerInstructions, instructions);
    const turns = dispatched.filter((entry) => entry.method === 'turn/start');
    assert.deepEqual(turns.map((entry) => entry.params.input), ['first prompt', 'next prompt', 'cold prompt']
      .map((text) => [{ type: 'text', text }]));
  } finally { await service.resetRuntime(); }
});

test('buffered final items complete the turn before a process exit retires its writer', async () => {
  const { service, getClient, getPeer, events, dispatchCounts } = makeService({ scenario: 'never-respond' });
  try {
    const sending = service.send({ input: [{ type: 'text', text: 'tail prompt' }] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    const peer = getPeer();
    for (const id of peer.pendingAcks.keys()) peer.ackPending(id, { turn: { id: operation.nativeTurnId } });
    peer.output.pause();
    peer.notify({ method: 'item/completed', params: { threadId: operation.threadId, turnId: operation.nativeTurnId,
      item: { type: 'agentMessage', id: 'tail', text: '完整结束正文 🧪' } } });
    peer.notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed' } } });
    peer.exit(0);
    assert.equal(getClient().exitSettled, false);
    peer.output.resume();
    assert.equal((await sending).outcome, 'completed');
    await getClient().waitForExit();
    assert.equal(eventsOf(events, 'operationDone').length, 1);
    assert.equal(dispatchCounts.get('turn/start'), 1);
    assert.ok(eventsOf(events, 'itemCompleted').some((event) => event.payload.item.text === '完整结束正文 🧪'));
    assert.equal(service.busy, false);
    assert.equal(service.queue.length, 0);
  } finally { await service.resetRuntime(); }
});

test('concurrent callers waiting for an exited writer create only one replacement runtime', async () => {
  for (const retirement of ['exit', 'reset']) {
    const { service, getClient, dispatchCounts } = makeService();
    try {
      await service.ensureRuntime();
      const generation = service.runtimeGeneration;
      const previous = getClient();
      const draining = retirement === 'reset' ? service.resetRuntime() : null;
      if (!draining) previous.child.emit('exit', 0, null);
      const waiting = [service.ensureRuntime(), service.ensureRuntime()];
      assert.equal(service.runtimeGeneration, generation);
      if (draining) await draining;
      else previous.child.emit('close', 0, null);
      await Promise.all(waiting);
      assert.equal(service.runtimeGeneration, generation + 1, retirement);
      assert.equal(dispatchCounts.get('initialize'), 2, retirement);
      assert.equal(service.state, 'ready');
    } finally { await service.resetRuntime(); }
  }
});

test('asynchronous native client preparation stays single flight across concurrent callers', async () => {
  const { service, dispatchCounts } = makeService();
  const create = service.clientFactory;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let preparations = 0;
  service.clientFactory = async () => { preparations += 1; await gate; return create(); };
  const results = Promise.allSettled([service.ensureRuntime(), service.ensureRuntime()]);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(preparations, 1);
    release();
    assert.equal((await results).every(result => result.status === 'fulfilled'), true);
    assert.equal(dispatchCounts.get('initialize'), 1);
    assert.equal(service.runtimeGeneration, 1);
  } finally { release(); await results; await service.resetRuntime().catch(() => {}); }
});

test('concurrent resets retire one writer before the next explicitly queued send starts', { timeout: 3000 }, async () => {
  const { service, getClient, dispatchCounts, events } = makeService();
  let previous;
  try {
    await service.ensureRuntime();
    previous = getClient();
    // Hold the actual close boundary so both controls await the same retiring writer.
    previous.child.emit('exit', 0, null);
    const resetting = [service.resetRuntime(), service.resetRuntime()];
    const sending = service.send({ input: [{ type: 'text', text: 'explicit request during cleanup' }] });
    previous.child.emit('close', 0, null);
    await Promise.all(resetting);
    assert.equal((await sending).outcome, 'completed');
    assert.equal(dispatchCounts.get('initialize'), 2);
    assert.equal(dispatchCounts.get('turn/start'), 1);
    assert.equal(eventsOf(events, 'operationDone').length, 1);
  } finally {
    previous?.child.emit('close', 0, null);
    await service.resetRuntime();
  }
});

test('releasing a runtime during environment preparation prevents a late child from starting', async () => {
  const { service, dispatchCounts } = makeService();
  const create = service.clientFactory;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  service.clientFactory = async () => { await gate; return create(); };
  const result = service.ensureRuntime().then(() => null, error => error);
  let waitingError;
  const waiting = service.ensureRuntime().then(() => null, error => { waitingError = error; return error; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    await service.resetRuntime();
    release();
    assert.equal((await result)?.code, 'RUNTIME_RESET');
    assert.equal(dispatchCounts.get('initialize') ?? 0, 0);
    assert.equal(service.client, null);
    assert.equal(service.state, 'stopped');
    assert.equal(waitingError?.code, 'RUNTIME_RESET', 'concurrent preparation waiters finish when their runtime is released');
  } finally {
    release();
    if (!waitingError) service.emit('runtimeStateChanged', { state: 'failed' });
    await Promise.all([result, waiting]);
    await service.resetRuntime().catch(() => {});
  }
});

test('image views settle live cards without a native status field', async () => {
  const markers = [];
  const { service } = makeService({ scenario: 'image-view',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) } });
  try {
    assert.equal((await service.send({ input: [{ type: 'text', text: 'inspect an image' }] })).outcome, 'completed');
    const messages = markers.filter(marker => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)));
    const uses = messages.filter(message => message.message.content[0].name === 'imageView');
    assert.equal(uses.length, 2, 'started and completed snapshots share a card identity');
    const result = messages.find(message => message.message.content[0].tool_use_id === 'image-view');
    assert.ok(result, 'completed snapshot carries a paired result');
    assert.equal(result.message.content[0].is_error, false);
  } finally { await service.resetRuntime(); }
});

test('empty native reasoning starts visibly and completes under the same message identity', async () => {
  const markers = [];
  const { service, getClient, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const reasoningMessages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
    .filter(message => message.message?.content?.some(block => block.type === 'thinking'));
  try {
    const send = service.send({ input: [{ type: 'text', text: 'reason through the request' }] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    const params = { threadId: operation.threadId, turnId: operation.nativeTurnId,
      item: { id: 'reasoning-empty', type: 'reasoning', summary: [], content: [] } };
    getClient().emit('notification', { method: 'item/started', params });
    assert.equal(reasoningMessages().length, 1, 'the native lifecycle is visible without plaintext');
    assert.deepEqual(reasoningMessages()[0].message.content,
      [{ type: 'thinking', thinking: '', text: '', native: true, status: 'inProgress' }]);
    getClient().emit('notification', { method: 'item/completed', params });
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: operation.threadId, turn: { id: operation.nativeTurnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    assert.equal(reasoningMessages().length, 2);
    assert.equal(reasoningMessages()[1].uuid, reasoningMessages()[0].uuid);
    assert.equal(reasoningMessages()[1].message.content[0].status, 'completed');
  } finally { await service.resetRuntime(); }
});

test('received native reasoning survives empty updated and terminal snapshots', async (t) => {
  for (const [field, method] of [['summary', 'item/reasoning/summaryTextDelta'], ['content', 'item/reasoning/textDelta']]) {
    for (const status of ['completed', 'failed', 'interrupted']) {
      await t.test(`${field} remains readable when ${status}`, async () => {
        const markers = [];
        const { service, getClient, getPeer } = makeService({ scenario: 'never-respond',
          serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
        const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
          .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
          .filter(message => message.codexItemId === 'streamed-reasoning');
        try {
          const send = service.send({ input: [{ type: 'text', text: 'keep the native summary' }] });
          await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
          const operation = [...service.operations.values()][0];
          for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
          const identity = { threadId: operation.threadId, turnId: operation.nativeTurnId };
          const item = { id: 'streamed-reasoning', type: 'reasoning', summary: [], content: [] };
          getClient().emit('notification', { method: 'item/started', params: { ...identity, item } });
          for (const delta of ['原生摘要', ' 🧪']) {
            getClient().emit('notification', { method, params: { ...identity, itemId: item.id, delta,
              ...(field === 'summary' ? { summaryIndex: 0 } : { contentIndex: 0 }) } });
          }
          getClient().emit('notification', { method: 'item/updated', params: { ...identity, item } });
          assert.equal(messages().at(-1).message.content[0].thinking, '原生摘要 🧪', 'empty updates cannot erase received text');
          getClient().emit('notification', { method: 'item/completed', params: { ...identity, item: { ...item, status } } });
          getClient().emit('notification', { method: 'turn/completed', params: {
            threadId: operation.threadId, turn: { id: operation.nativeTurnId, status } } });
          assert.equal((await send).outcome, status);
          const completed = messages().at(-1);
          assert.deepEqual(completed.message.content,
            [{ type: 'thinking', thinking: '原生摘要 🧪', text: '原生摘要 🧪', native: true, status }]);
          assert.equal(completed.uuid, messages()[0].uuid);
          assert.equal(completed.codexAuthoritative, true);
        } finally { await service.resetRuntime(); }
      });
    }
  }
});

test('high-frequency reasoning deltas emit coalesced snapshots and preserve the final text', async (t) => {
  let now = 1_000_000;
  let clockMock = null;
  const markers = [];
  const { service, getClient, getPeer, events } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
    .filter(message => message.codexItemId === 'burst-reasoning');
  try {
    const send = service.send({ input: [{ type: 'text', text: 'long reasoning' }] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    clockMock = t.mock.method(Date, 'now', () => now);
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    const identity = { threadId: operation.threadId, turnId: operation.nativeTurnId, itemId: 'burst-reasoning' };
    getClient().emit('notification', { method: 'item/started', params: { ...identity,
      item: { id: identity.itemId, type: 'reasoning', summary: [], content: [] } } });

    const before = messages().length;
    const deltas = Array.from({ length: 200 }, (_, index) => `d${index % 10}`);
    for (const delta of deltas) {
      getClient().emit('notification', { method: 'item/reasoning/textDelta', params: { ...identity, delta } });
    }
    assert.equal(messages().length - before, 1, 'only one snapshot emits within the interval');
    assert.equal(events.filter(event => event.kind === 'item/reasoning/textDelta').length, 0,
      'raw per-delta events do not flood the webview bridge');
    assert.equal(messages().at(-1).message.content[0].thinking, deltas[0]);

    now += 500;
    getClient().emit('notification', { method: 'item/reasoning/textDelta', params: { ...identity, delta: '!' } });
    assert.equal(messages().length - before, 2, 'the next interval emits one full snapshot');
    assert.equal(messages().at(-1).message.content[0].thinking, `${deltas.join('')}!`);

    getClient().emit('notification', { method: 'item/completed', params: { ...identity,
      item: { id: identity.itemId, type: 'reasoning', summary: [], content: [] } } });
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: operation.threadId, turn: { id: operation.nativeTurnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    assert.equal(messages().at(-1).message.content[0].thinking, `${deltas.join('')}!`);
    assert.equal(messages().at(-1).codexAuthoritative, true);
    assert.equal(service.streamBuffers.size, 0);
  } finally { clockMock?.mock.restore(); await service.resetRuntime(); }
});

test('high-frequency agent message deltas also coalesce into throttled snapshots', async (t) => {
  let now = 2_000_000;
  let clockMock = null;
  const markers = [];
  const { service, getClient, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
    .filter(message => message.codexItemId === 'burst-answer');
  try {
    const send = service.send({ input: [{ type: 'text', text: 'long answer' }] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    clockMock = t.mock.method(Date, 'now', () => now);
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    const identity = { threadId: operation.threadId, turnId: operation.nativeTurnId, itemId: 'burst-answer' };
    getClient().emit('notification', { method: 'item/started', params: { ...identity,
      item: { id: identity.itemId, type: 'agentMessage', content: [] } } });

    const before = messages().length;
    const deltas = Array.from({ length: 100 }, (_, index) => `a${index % 10}`);
    for (const delta of deltas) {
      getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, delta } });
    }
    assert.equal(messages().length - before, 1, 'only one snapshot emits within the interval');

    now += 500;
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, delta: '!' } });
    assert.equal(messages().at(-1).message.content[0].text, `${deltas.join('')}!`);
  } finally { clockMock?.mock.restore(); await service.resetRuntime(); }
});

test('turn settlement flushes buffered reasoning deltas before closing the item', async (t) => {
  let now = 3_000_000;
  let clockMock = null;
  const markers = [];
  const { service, getClient, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
    .filter(message => message.codexItemId === 'interrupted-reasoning');
  try {
    const send = service.send({ input: [{ type: 'text', text: 'interrupt reasoning' }] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    clockMock = t.mock.method(Date, 'now', () => now);
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    const identity = { threadId: operation.threadId, turnId: operation.nativeTurnId, itemId: 'interrupted-reasoning' };
    getClient().emit('notification', { method: 'item/started', params: { ...identity,
      item: { id: identity.itemId, type: 'reasoning', summary: [], content: [] } } });
    getClient().emit('notification', { method: 'item/reasoning/textDelta', params: { ...identity, delta: 'first' } });
    getClient().emit('notification', { method: 'item/reasoning/textDelta', params: { ...identity, delta: ' tail' } });
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: operation.threadId, turn: { id: operation.nativeTurnId, status: 'interrupted' } } });

    assert.equal((await send).outcome, 'interrupted');
    const terminal = messages().at(-1);
    assert.equal(terminal.message.content[0].thinking, 'first tail');
    assert.equal(terminal.message.content[0].status, 'interrupted');
    assert.equal(service.streamBuffers.size, 0);
  } finally { clockMock?.mock.restore(); await service.resetRuntime(); }
});

test('buffered answer tail survives stop, abort, and failure paths', async (t) => {
  for (const mode of ['stop', 'aborted', 'failed']) {
    await t.test(mode, async () => {
      const markers = [];
      const fixture = makeService({ scenario: 'never-respond',
        serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
      const { service, getClient } = fixture;
      const itemId = `tail-${mode}`;
      const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
        .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
        .filter(message => message.codexItemId === itemId);
      try {
        const { send, operation, identity } = await beginStreamingTurn(fixture);
        getClient().emit('notification', { method: 'item/started', params: { ...identity,
          item: { id: itemId, type: 'agentMessage', content: [] } } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
        if (mode === 'stop') {
          service.stopOperation(operation.clientOperationId);
          getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
            turn: { id: identity.turnId, status: 'interrupted' } } });
        } else if (mode === 'aborted') {
          getClient().emit('notification', { method: 'turn/aborted', params: { threadId: identity.threadId,
            turn: { id: identity.turnId } } });
        } else {
          getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
            turn: { id: identity.turnId, status: 'failed', error: { message: 'stream failed' } } } });
        }
        const result = await send;
        assert.equal(result.outcome, mode === 'failed' ? 'failed' : 'interrupted');
        assert.equal(messages().at(-1).message.content[0].text, 'first tail');
        assert.equal(messages().at(-1).uuid, messages()[0].uuid);
        assert.equal(service.streamBuffers.size, 0);
        assert.equal([...service.itemSnapshots.values()].some(item => item.id === itemId), false);
      } finally { await service.resetRuntime(); }
    });
  }
});

test('normal completion without item/completed flushes every answer before stream end', { timeout: 5_000 }, async () => {
  const markers = [];
  const fixture = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getClient } = fixture;
  const messagesFor = itemId => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
    .filter(message => message.codexItemId === itemId);
  try {
    const { send, identity } = await beginStreamingTurn(fixture);
    for (const [itemId, deltas] of [['answer-a', ['a1', 'a2']], ['answer-b', ['b1', 'b2']]]) {
      getClient().emit('notification', { method: 'item/started', params: { ...identity,
        item: { id: itemId, type: 'agentMessage', content: [] } } });
      for (const delta of deltas) {
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta } });
      }
    }
    getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
      turn: { id: identity.turnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    assert.equal(messagesFor('answer-a').at(-1).message.content[0].text, 'a1a2');
    assert.equal(messagesFor('answer-b').at(-1).message.content[0].text, 'b1b2');
    const finalA = markers.findLastIndex(marker => typeof marker === 'string'
      && marker.startsWith('[MESSAGE] ') && marker.includes('"codexItemId":"answer-a"'));
    const streamEnd = markers.indexOf('[STREAM_END]');
    const operationDone = markers.findIndex(marker => marker && typeof marker === 'object' && marker.marker === 'OPERATION_DONE');
    assert.ok(finalA >= 0 && finalA < streamEnd, 'final answer precedes stream end');
    assert.ok(streamEnd < operationDone, 'stream end precedes operation done');
    const countAfterDone = messagesFor('answer-b').length;
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.equal(messagesFor('answer-b').length, countAfterDone, 'terminal cleanup clears pending timers');
    assert.equal(service.streamBuffers.size, 0);
  } finally { await service.resetRuntime(); }
});

test('fully sent answer is not duplicated during terminal cleanup', async (t) => {
  let now = 4_000_000;
  let clockMock = null;
  const markers = [];
  const fixture = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getClient } = fixture;
  const itemId = 'already-sent';
  const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
    .filter(message => message.codexItemId === itemId);
  try {
    const { send, identity } = await beginStreamingTurn(fixture);
    clockMock = t.mock.method(Date, 'now', () => now);
    getClient().emit('notification', { method: 'item/started', params: { ...identity,
      item: { id: itemId, type: 'agentMessage', content: [] } } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
    now += 500;
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
    assert.equal(messages().length, 2, 'both fragments were already emitted');
    getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
      turn: { id: identity.turnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    assert.equal(messages().length, 2, 'terminal cleanup does not emit the same body again');
    assert.equal(messages().at(-1).message.content[0].text, 'first tail');
  } finally { clockMock?.mock.restore(); await service.resetRuntime(); }
});

test('authoritative final items override buffered text and handle empty corrections', async (t) => {
  const cases = [
    { label: 'different text', item: { text: 'final' }, expected: 'final' },
    { label: 'empty text', item: { text: '' }, expected: '' },
    { label: 'empty content array', item: { content: [] }, expected: '' },
    { label: 'different content array', item: { content: [{ type: 'text', text: 'final content' }] }, expected: 'final content' },
    { label: 'missing body', item: {}, expected: 'first tail' },
  ];
  for (const testCase of cases) {
    await t.test(testCase.label, async () => {
      const markers = [];
      const fixture = makeService({ scenario: 'never-respond',
        serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
      const { service, getClient } = fixture;
      const itemId = `authoritative-${testCase.label.replaceAll(' ', '-')}`;
      const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
        .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
        .filter(message => message.codexItemId === itemId);
      try {
        const { send, identity } = await beginStreamingTurn(fixture);
        getClient().emit('notification', { method: 'item/started', params: { ...identity,
          item: { id: itemId, type: 'agentMessage', content: [] } } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
        getClient().emit('notification', { method: 'item/completed', params: { ...identity,
          item: { id: itemId, type: 'agentMessage', ...testCase.item } } });
        getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
          turn: { id: identity.turnId, status: 'completed' } } });
        assert.equal((await send).outcome, 'completed');
        const final = messages().at(-1);
        assert.equal(final.codexAuthoritative, true);
        assert.equal(final.message.content[0].text, testCase.expected);
      } finally { await service.resetRuntime(); }
    });
  }
});

test('authoritative completion without turnId resolves the active buffered item', async (t) => {
  const cases = [
    { label: 'final text', item: { text: 'final' }, expected: 'final', texts: ['first', 'final'] },
    { label: 'empty text', item: { text: '' }, expected: '', texts: ['first', ''] },
    { label: 'empty content array', item: { content: [] }, expected: '', texts: ['first', ''] },
    { label: 'content array', item: { content: [{ type: 'text', text: 'final content' }] },
      expected: 'final content', texts: ['first', 'final content'] },
    { label: 'string content', item: { content: 'final' }, expected: 'final', texts: ['first', 'final'] },
    { label: 'empty string content', item: { content: '' }, expected: '', texts: ['first', ''] },
    { label: 'missing body', item: {}, expected: 'first tail', texts: ['first', 'first tail'] },
  ];
  for (const testCase of cases) {
    await t.test(testCase.label, async () => {
      const markers = [];
      const fixture = makeService({ scenario: 'never-respond',
        serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
      const { service, getClient } = fixture;
      const itemId = `missing-turn-${testCase.label.replaceAll(' ', '-')}`;
      const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
        .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
        .filter(message => message.codexItemId === itemId);
      const texts = () => messages().map(message => message.message.content[0].text);
      try {
        const { send, identity } = await beginStreamingTurn(fixture);
        getClient().emit('notification', { method: 'item/started', params: { ...identity,
          item: { id: itemId, type: 'agentMessage', content: [] } } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
        getClient().emit('notification', { method: 'item/completed', params: {
          threadId: identity.threadId,
          item: { id: itemId, type: 'agentMessage', ...testCase.item },
        } });
        getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
          turn: { id: identity.turnId, status: 'completed' } } });
        assert.equal((await send).outcome, 'completed');
        const beforeWait = texts();
        assert.deepEqual(beforeWait, testCase.texts);
        await new Promise(resolve => setTimeout(resolve, 650));
        assert.deepEqual(texts(), beforeWait, 'terminal cleanup must not resend the stale buffer');
        assert.equal(messages().at(-1).message.content[0].text, testCase.expected);
        assert.equal(messages().at(-1).codexAuthoritative, true);
      } finally {
        await service.resetRuntime();
      }
    });
  }
});

test('a missing-turn completion cannot pick between two turns that reused an item id', { timeout: 5_000 }, async () => {
  const markers = [];
  const fixture = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getClient } = fixture;
  const itemId = 'reused-missing-turn-item';
  const oldTurnId = 'old-turn-reused-item';
  const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
    .filter(message => message.codexItemId === itemId);
  try {
    const { send, identity } = await beginStreamingTurn(fixture);
    getClient().emit('notification', { method: 'item/started', params: { ...identity,
      item: { id: itemId, type: 'agentMessage', content: [] } } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
    // A late started frame from an older turn leaves a second possible owner
    // for this item id. A turnId-less completion is now ambiguous and must not
    // overwrite the active turn.
    getClient().emit('notification', { method: 'item/started', params: {
      threadId: identity.threadId, turnId: oldTurnId,
      item: { id: itemId, type: 'agentMessage', text: 'stale' },
    } });
    getClient().emit('notification', { method: 'item/completed', params: {
      threadId: identity.threadId,
      item: { id: itemId, type: 'agentMessage', text: 'stale-final' },
    } });
    getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
      turn: { id: identity.turnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    const beforeWait = messages().map(message => message.message.content[0].text);
    assert.deepEqual(beforeWait, ['first', 'first tail']);
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.deepEqual(messages().map(message => message.message.content[0].text), beforeWait,
      'the ambiguous completion must not mutate or resend the active item');
  } finally {
    await service.resetRuntime();
  }
});

test('authoritative string content and completed items reject late deltas', async (t) => {
  for (const [label, content, expected] of [
    ['string content', 'final', 'final'],
    ['empty string content', '', ''],
  ]) {
    await t.test(label, async () => {
      const markers = [];
      const fixture = makeService({ scenario: 'never-respond',
        serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
      const { service, getClient } = fixture;
      const itemId = `string-content-${label.replaceAll(' ', '-')}`;
      const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
        .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
        .filter(message => message.codexItemId === itemId);
      try {
        const { send, identity } = await beginStreamingTurn(fixture);
        getClient().emit('notification', { method: 'item/started', params: { ...identity,
          item: { id: itemId, type: 'agentMessage', content: [] } } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
        getClient().emit('notification', { method: 'item/completed', params: { ...identity,
          item: { id: itemId, type: 'agentMessage', content } } });
        getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
          turn: { id: identity.turnId, status: 'completed' } } });
        assert.equal((await send).outcome, 'completed');
        assert.deepEqual(messages().map(message => message.message.content[0].text), ['first', expected]);
        assert.equal(messages().at(-1).codexAuthoritative, true);
      } finally {
        await service.resetRuntime();
      }
    });
  }
});

test('a late delta cannot modify an authoritatively completed item', { timeout: 5_000 }, async () => {
  const markers = [];
  const fixture = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getClient } = fixture;
  const itemId = 'completed-before-late-delta';
  const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
    .filter(message => message.codexItemId === itemId);
  try {
    const { send, identity } = await beginStreamingTurn(fixture);
    getClient().emit('notification', { method: 'item/started', params: { ...identity,
      item: { id: itemId, type: 'agentMessage', content: [] } } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
    getClient().emit('notification', { method: 'item/completed', params: { ...identity,
      item: { id: itemId, type: 'agentMessage', text: 'final' } } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'late' } });
    getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
      turn: { id: identity.turnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.deepEqual(messages().map(message => message.message.content[0].text), ['first', 'final']);
  } finally {
    await service.resetRuntime();
  }
});

test('alternating reasoning fields share one clock and keep both fields intact', async (t) => {
  let now = 5_000_000;
  let clockMock = null;
  const markers = [];
  const fixture = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getClient } = fixture;
  const itemId = 'alternating-reasoning';
  const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
    .filter(message => message.codexItemId === itemId);
  try {
    const { send, identity } = await beginStreamingTurn(fixture);
    clockMock = t.mock.method(Date, 'now', () => now);
    getClient().emit('notification', { method: 'item/started', params: { ...identity,
      item: { id: itemId, type: 'reasoning', summary: [], content: [] } } });
    let expectedSummary = '';
    let expectedContent = '';
    for (let index = 0; index < 200; index += 1) {
      if (index % 2 === 0) {
        const delta = `s${index}`;
        expectedSummary += delta;
        getClient().emit('notification', { method: 'item/reasoning/summaryTextDelta',
          params: { ...identity, itemId, delta } });
      } else {
        const delta = `c${index}`;
        expectedContent += delta;
        getClient().emit('notification', { method: 'item/reasoning/textDelta',
          params: { ...identity, itemId, delta } });
      }
    }
    assert.equal(messages().length, 2, 'started plus the first delta snapshot only');
    getClient().emit('notification', { method: 'item/completed', params: { ...identity,
      item: { id: itemId, type: 'reasoning', summary: [], content: [] } } });
    getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
      turn: { id: identity.turnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    assert.equal(messages().length, 3, 'started, first update, and completion');
    const final = messages().at(-1);
    assert.deepEqual(final.message.content.map(block => block.thinking), [expectedSummary, expectedContent]);
  } finally { clockMock?.mock.restore(); await service.resetRuntime(); }
});

test('late events from an old turn cannot flush or overwrite a reused item id', { timeout: 10_000 }, async () => {
  const markers = [];
  const fixture = makeService({ scenario: 'unique-turn',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getClient } = fixture;
  try {
    const first = await beginStreamingTurn(fixture);
    getClient().emit('notification', { method: 'turn/completed', params: { threadId: first.identity.threadId,
      turn: { id: first.identity.turnId, status: 'completed' } } });
    await first.send;

    const second = await beginStreamingTurn(fixture, { threadId: first.identity.threadId });
    const itemId = 'shared-item';
    getClient().emit('notification', { method: 'item/started', params: { ...second.identity,
      item: { id: itemId, type: 'agentMessage', content: [] } } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...second.identity, itemId, delta: 'first' } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...second.identity, itemId, delta: ' tail' } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: {
      ...first.identity, itemId, delta: ' stale-delta',
    } });
    getClient().emit('notification', { method: 'item/updated', params: {
      ...first.identity, item: { id: itemId, type: 'agentMessage', text: 'stale-update' },
    } });
    getClient().emit('notification', { method: 'item/completed', params: { threadId: first.identity.threadId,
      turnId: first.identity.turnId, item: { id: itemId, type: 'agentMessage', text: 'stale' } } });

    await new Promise(resolve => setTimeout(resolve, 700));
    const turnMessages = markers.filter(marker => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemId === itemId && message.codexTurnId === second.identity.turnId);
    assert.equal(turnMessages.at(-1).message.content[0].text, 'first tail');
    assert.equal(turnMessages.some(message => message.message.content[0].text === 'stale'), false);
    assert.equal(turnMessages.some(message => message.message.content[0].text.includes('stale')), false);
    assert.equal(service.streamBuffers.size, 1, 'the new turn buffer remains active');

    getClient().emit('notification', { method: 'turn/completed', params: { threadId: second.identity.threadId,
      turn: { id: second.identity.turnId, status: 'completed' } } });
    await second.send;
    assert.equal(service.streamBuffers.size, 0);
  } finally { await service.resetRuntime(); }
});

test('buffered answer tail survives runtime exit, reset, and thread release', async (t) => {
  for (const mode of ['exit', 'reset', 'release']) {
    await t.test(mode, async () => {
      const markers = [];
      const fixture = makeService({ scenario: 'never-respond',
        serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
      const { service, getClient } = fixture;
      const itemId = `runtime-${mode}`;
      const messages = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
        .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
        .filter(message => message.codexItemId === itemId);
      try {
        const { send, identity } = await beginStreamingTurn(fixture);
        getClient().emit('notification', { method: 'item/started', params: { ...identity,
          item: { id: itemId, type: 'agentMessage', content: [] } } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
        getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
        if (mode === 'exit') getClient().child.emit('exit', 1, null);
        else if (mode === 'reset') await service.resetRuntime({ reason: 'test-reset' });
        else await service.releaseThread(identity.threadId);
        await send;
        assert.equal(messages().at(-1).message.content[0].text, 'first tail');
        assert.equal(service.streamBuffers.size, 0);
      } finally { await service.resetRuntime(); }
    });
  }
});

test('nonempty native reasoning completion remains authoritative over streamed text', async () => {
  const markers = [];
  const { service, getClient, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    const send = service.send({ input: [] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    const identity = { threadId: operation.threadId, turnId: operation.nativeTurnId, itemId: 'authoritative-reasoning' };
    getClient().emit('notification', { method: 'item/reasoning/summaryTextDelta', params: { ...identity, delta: 'draft summary' } });
    getClient().emit('notification', { method: 'item/reasoning/textDelta', params: { ...identity, delta: 'draft content' } });
    getClient().emit('notification', { method: 'item/completed', params: { ...identity,
      item: { id: identity.itemId, type: 'reasoning', summary: ['Final summary.'], content: ['Final content.'] } } });
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: operation.threadId, turn: { id: operation.nativeTurnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    const completed = markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length))).at(-1);
    assert.deepEqual(completed.message.content.map(block => block.thinking), ['Final summary.', 'Final content.']);
    assert.equal(completed.codexAuthoritative, true);
  } finally { await service.resetRuntime(); }
});

test('reasoning retention never supplies another item or an empty agent message with its body', async () => {
  const markers = [];
  const { service, getClient, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    const send = service.send({ input: [] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    const identity = { threadId: operation.threadId, turnId: operation.nativeTurnId };
    getClient().emit('notification', { method: 'item/reasoning/summaryTextDelta', params: {
      ...identity, itemId: 'reasoning-source', delta: 'Only the source item owns this.' } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: {
      ...identity, itemId: 'cleared-answer', delta: 'Temporary answer.' } });
    for (const item of [
      { id: 'reasoning-empty-other', type: 'reasoning', summary: [], content: [] },
      { id: 'cleared-answer', type: 'agentMessage', text: '' },
      { id: 'reasoning-source', type: 'reasoning', summary: [], content: [] },
    ]) getClient().emit('notification', { method: 'item/completed', params: { ...identity, item } });
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: operation.threadId, turn: { id: operation.nativeTurnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    const messages = markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)));
    const latest = id => messages.filter(message => message.codexItemId === id).at(-1).message.content[0];
    assert.equal(latest('reasoning-empty-other').thinking, '');
    assert.equal(latest('cleared-answer').text, '');
    assert.equal(latest('reasoning-source').thinking, 'Only the source item owns this.');
  } finally { await service.resetRuntime(); }
});

test('reasoning retention never borrows plaintext from the same item id in an older turn', async () => {
  const markers = [];
  const { service, getClient, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    await service.preconnect({ threadId: THREAD_ID });
    getClient().emit('notification', { method: 'item/completed', params: {
      threadId: THREAD_ID, turnId: 'old-turn', item: {
        id: 'reused-reasoning', type: 'reasoning', summary: ['Old turn summary.'], content: [] },
    } });
    const send = service.send({ threadId: THREAD_ID, input: [] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    const identity = { threadId: THREAD_ID, turnId: operation.nativeTurnId, itemId: 'reused-reasoning' };
    const item = { id: identity.itemId, type: 'reasoning', summary: [], content: [] };
    getClient().emit('notification', { method: 'item/started', params: { ...identity, item } });
    const started = markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length))).at(-1);
    assert.equal(started.message.content[0].thinking, '');
    getClient().emit('notification', { method: 'item/reasoning/summaryTextDelta', params: {
      ...identity, delta: 'Current turn summary.' } });
    getClient().emit('notification', { method: 'item/completed', params: { ...identity, item } });
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: THREAD_ID, turn: { id: operation.nativeTurnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    const completed = markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length))).at(-1);
    assert.equal(completed.message.content[0].thinking, 'Current turn summary.');
    assert.doesNotMatch(JSON.stringify(markers), /Old turn summary/);
  } finally { await service.resetRuntime(); }
});

test('retained native reasoning continues through the privacy projection', async () => {
  const markers = [];
  const { service, getClient, getPeer, events } = makeService({ scenario: 'never-respond', serviceOpts: {
    emitMarker: (_operation, marker) => markers.push(marker),
    privacyIndex: { redact: value => value === undefined ? value
      : JSON.parse(JSON.stringify(value).replaceAll('synthetic-secret', '[redacted]')) },
  } });
  try {
    const send = service.send({ input: [] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    const identity = { threadId: operation.threadId, turnId: operation.nativeTurnId, itemId: 'private-reasoning' };
    getClient().emit('notification', { method: 'item/reasoning/summaryTextDelta', params: { ...identity, delta: 'synthetic-secret' } });
    getClient().emit('notification', { method: 'item/completed', params: { ...identity,
      item: { id: identity.itemId, type: 'reasoning', summary: [], content: [] } } });
    const completed = markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length))).at(-1);
    assert.equal(completed.message.content[0].thinking, '[redacted]');
    assert.doesNotMatch(JSON.stringify([...service.itemSnapshots.values(), ...markers, ...events]), /synthetic-secret/);
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: operation.threadId, turn: { id: operation.nativeTurnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
  } finally { await service.resetRuntime(); }
});

test('started-only native reasoning settles on cancellation, failure and successful completion', async () => {
  for (const outcome of ['cancelled', 'failed', 'completed']) {
    const markers = [];
    const { service, getClient, getPeer } = makeService({ scenario: 'never-respond',
      serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
    try {
      const send = service.send({ input: [{ type: 'text', text: 'reason before stopping' }] });
      await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
      const operation = [...service.operations.values()][0];
      for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
      getClient().emit('notification', { method: 'item/started', params: {
        threadId: operation.threadId, turnId: operation.nativeTurnId,
        item: { id: 'reasoning-interrupted', type: 'reasoning', summary: [], content: [] } } });
      if (outcome === 'cancelled') service.stopOperation(operation.clientOperationId);
      else getClient().emit('notification', { method: 'turn/completed', params: {
        threadId: operation.threadId, turn: { id: operation.nativeTurnId, status: outcome,
          ...(outcome === 'failed' ? { error: { message: 'native reasoning failed' } } : {}) } } });
      assert.equal((await send).outcome, outcome === 'cancelled' ? 'interrupted' : outcome);
      const messages = markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
        .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
        .filter(message => message.message?.content?.some(block => block.type === 'thinking'));
      assert.equal(messages.length, 2, `${outcome} closes the started reasoning card`);
      assert.equal(messages[1].uuid, messages[0].uuid);
      assert.equal(messages[1].message.content[0].status, outcome === 'cancelled' ? 'interrupted' : outcome);
      assert.equal(messages[1].message.content[0].thinking, '');
    } finally { await service.resetRuntime(); }
  }
});

test('image generation starts visibly and keeps its native PNG result under the same card identity', async () => {
  const markers = [];
  const { service, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) } });
  try {
    const send = service.send({ input: [{ type: 'text', text: 'generate an image' }] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    const peer = getPeer();
    for (const id of peer.pendingAcks.keys()) peer.ackPending(id, { turn: { id: operation.nativeTurnId } });
    peer.notify({ method: 'item/started', params: { threadId: operation.threadId, turnId: operation.nativeTurnId,
      item: { type: 'imageGeneration', id: 'generate', status: 'in_progress', result: '' } } });
    await waitFor(() => markers.some(marker => typeof marker === 'string' && marker.includes('"name":"imageGeneration"')));
    peer.notify({ method: 'item/completed', params: { threadId: operation.threadId, turnId: operation.nativeTurnId,
      item: { type: 'imageGeneration', id: 'generate', status: 'completed', result: 'cG5n',
        revisedPrompt: 'A square', savedPath: '/tmp/generated.png' } } });
    peer.notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed' } } });
    assert.equal((await send).outcome, 'completed');
    const messages = markers.filter(marker => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)));
    const calls = messages.filter(message => message.message.content[0].name === 'imageGeneration');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].uuid, calls[1].uuid);
    assert.deepEqual(calls[0].message.content[0].input, {});
    assert.equal(calls[1].message.content[0].input.result, undefined);
    const result = messages.find(message => message.message.content[0].tool_use_id === 'generate');
    assert.equal(result.message.content[0].is_error, false);
    assert.deepEqual(result.message.content[0].content, [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'cG5n' } },
      { type: 'text', text: '/tmp/generated.png' },
    ]);
  } finally { await service.resetRuntime(); }
});

test('late start ack supplies the missing identity and honors the original Stop without retrying', async () => {
  const { service, getPeer, getClient, dispatchCounts } = makeService({ scenario: 'silent-start' });
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => request(method, params, method === 'turn/start' ? { ...options, timeoutMs: 25 } : options);
    const operation = service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } });
    await waitFor(() => getPeer().pendingAcks.size === 1);
    service.stopOperation(operation.clientOperationId);
    await waitFor(() => !client.pendingRequests.has(operation.rpcId));
    getPeer().ackPending(operation.rpcId, { turn: { id: 'turn-test-0001' } });
    const result = await operation.promise;
    assert.equal(result.outcome, 'interrupted');
    assert.equal(dispatchCounts.get('turn/start'), 1);
    assert.equal(dispatchCounts.get('turn/interrupt'), 1);
  } finally { await service.resetRuntime(); }
});

test('settings ack without effective confirmation closes the writer before a control operation', async () => {
  const { service, getPeer, getClient, dispatchCounts } = makeService({ serviceOpts: { stopBudgetMs: 40 } });
  try {
    await service.send({ input: [], clientMessageId: 'seed' });
    const client = getClient();
    const peer = getPeer();
    const dispatch = peer.dispatch.bind(peer);
    peer.dispatch = (method, params, id) => method === 'thread/settings/update' ? peer.reply(id, {}) : dispatch(method, params, id);
    service.updateSettings({ model: 'another-model' });
    const result = await service.compact();
    assert.notEqual(result.outcome, 'completed');
    assert.equal(dispatchCounts.get('thread/compact/start') ?? 0, 0);
    assert.equal(client.alive, false);
  } finally { await service.resetRuntime(); }
});

test('native project fallback names remain ahead of the plugin compatibility fallback', async () => {
  const { service, getPeer, dispatched } = makeService();
  try {
    const startup = service.ensureRuntime();
    const peer = getPeer();
    const dispatch = peer.dispatch.bind(peer);
    peer.dispatch = (method, params, id) => method === 'config/read'
      ? peer.reply(id, { config: { project_doc_fallback_filenames: ['TEAM.md', 'README.instructions.md'],
        projects: { fixture: { trust_level: 'untrusted' } } } }) : dispatch(method, params, id);
    await startup;
    await service.send({ input: [], clientMessageId: 'fallback-test' });
    const config = dispatched.find(({ method }) => method === 'thread/start').params.config;
    assert.deepEqual(config.project_doc_fallback_filenames, ['TEAM.md', 'README.instructions.md', 'CLAUDE.md']);
    assert.equal(config.projects, undefined);
  } finally { await service.resetRuntime(); }
});

async function waitFor(predicate, timeoutMs = 4000, message = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timeout waiting for ${message}`);
}

async function beginStreamingTurn(fixture, { threadId = null } = {}) {
  const { service, getPeer } = fixture;
  const send = service.send({ threadId, input: [{ type: 'text', text: 'stream' }] });
  await waitFor(() => [...service.operations.values()].find(operation => !operation.settled && operation.nativeTurnId));
  const operation = [...service.operations.values()].find(candidate => !candidate.settled && candidate.nativeTurnId);
  for (const id of getPeer().pendingAcks.keys()) {
    getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
  }
  return {
    send,
    operation,
    identity: { threadId: operation.threadId, turnId: operation.nativeTurnId },
  };
}

test('a confirmed long turn survives the dispatch confirmation budget', async () => {
  const { service, getPeer } = makeService({
    scenario: 'never-respond', serviceOpts: { stopBudgetMs: 60 },
  });
  try {
    const operation = service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } });
    await waitFor(() => operation.nativeTurnId);
    const peer = getPeer();
    for (const id of peer.pendingAcks.keys()) peer.ackPending(id, { turn: { id: operation.nativeTurnId } });
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(service.state, 'ready');
    assert.equal(operation.settled, false, 'a running turn has no local execution deadline');
    peer.notify({ method: 'turn/completed', params: {
      threadId: operation.threadId, turn: { id: operation.nativeTurnId, status: 'completed' },
    } });
    assert.equal((await operation.promise).outcome, 'completed');
  } finally { await service.resetRuntime(); }
});

test('an accepted compact waits for native preparation without using the Stop budget as its execution deadline', async () => {
  const { service, events, dispatchCounts } = makeService({
    scenario: 'delayed-compact-start', serviceOpts: { stopBudgetMs: 40 },
  });
  try {
    await service.preconnect({ threadId: THREAD_ID });
    const result = await service.compact();
    assert.equal(result.outcome, 'completed');
    assert.equal(service.state, 'ready');
    assert.equal(dispatchCounts.get('thread/compact/start'), 1);
    assert.equal(eventsOf(events, 'runtimeUnhealthy').length, 0);
    assert.equal(eventsOf(events, 'operationDone').length, 1);
  } finally { await service.resetRuntime(); }
});

test('Stop still retires an accepted compact when its native identity remains unavailable', async () => {
  const { service, events, dispatchCounts } = makeService({
    scenario: 'delayed-compact-start', serviceOpts: { stopBudgetMs: 40 },
  });
  try {
    await service.preconnect({ threadId: THREAD_ID });
    const operation = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID });
    await waitFor(() => eventsOf(events, 'operationAcked').length === 1);
    assert.equal(operation.nativeTurnId, null);
    service.stopOperation(operation.clientOperationId);
    const result = await operation.promise;
    assert.equal(result.outcome, 'failed');
    assert.equal(dispatchCounts.get('thread/compact/start'), 1);
    assert.equal(dispatchCounts.get('turn/interrupt') ?? 0, 0);
    assert.equal(eventsOf(events, 'runtimeUnhealthy').length, 1);
    assert.equal(eventsOf(events, 'operationDone').length, 1);
  } finally { await service.resetRuntime(); }
});

test('late compact acceptance clears dispatch uncertainty while keeping the FIFO occupied', async () => {
  const { service, getClient, getPeer, events } = makeService({
    scenario: 'delayed-compact-start', serviceOpts: { stopBudgetMs: 50 },
  });
  try {
    await service.preconnect({ threadId: THREAD_ID });
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => request(method, params,
      method === 'thread/compact/start' ? { ...options, timeoutMs: 10 } : options);
    const peer = getPeer();
    const prepare = peer.scenario.onCompactStart;
    peer.scenario = { ...peer.scenario, onCompactStart: async (params, ctx) => {
      await ctx.sleep(35);
      await prepare(params, ctx);
    } };
    const operation = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID });
    await waitFor(() => eventsOf(events, 'operationAcked').length === 1);
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(operation.settled, false);
    assert.equal(service.busy, true);
    assert.equal((await operation.promise).outcome, 'completed');
    assert.equal(eventsOf(events, 'runtimeUnhealthy').length, 0);
  } finally { await service.resetRuntime(); }
});

test('an acked compact that never announces its turn is recovered by its announcement budget', async () => {
  const { service, getPeer, events } = makeService({
    scenario: 'delayed-compact-start',
    serviceOpts: { stopBudgetMs: 40, compactAnnouncementBudgetMs: 60 },
  });
  // The announcement watchdog is unref'd (production keeps its own handles),
  // so the test must hold the loop open while the wedge budget expires.
  const keepAlive = setTimeout(() => {}, 200);
  try {
    await service.preconnect({ threadId: THREAD_ID });
    const peer = getPeer();
    // Acknowledge the submission but never announce a native turn or terminal.
    peer.scenario = { ...peer.scenario, onCompactStart: async (_params, ctx) => {
      ctx.reply(ctx.currentId, {});
    } };
    const operation = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID });
    const result = await operation.promise;
    assert.equal(result.outcome, 'failed', 'wedged compaction settles failed after the budget');
    assert.equal(eventsOf(events, 'operationDone').length, 1);
    assert.equal(eventsOf(events, 'runtimeUnhealthy').length >= 1, true,
      'wedged compact surfaced as unhealthy');
    assert.equal(service.busy, false, 'the FIFO drains after the recovery');
  } finally {
    clearTimeout(keepAlive);
    await service.resetRuntime();
  }
});

test('a compact without acceptance still retires an unconfirmed dispatch', async () => {
  const { service, getClient, getPeer, events, dispatchCounts } = makeService({
    serviceOpts: { stopBudgetMs: 40 },
  });
  try {
    await service.preconnect({ threadId: THREAD_ID });
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => request(method, params,
      method === 'thread/compact/start' ? { ...options, timeoutMs: 10 } : options);
    const peer = getPeer();
    peer.scenario = { ...peer.scenario, onCompactStart: (_params, ctx) => ctx.rememberPendingAck(ctx.currentId) };
    const operation = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID });
    await waitFor(() => operation.settled);
    assert.equal((await operation.promise).outcome, 'failed');
    assert.equal(eventsOf(events, 'operationAcked').length, 0);
    assert.equal(eventsOf(events, 'runtimeUnhealthy').length, 1);
    assert.equal(dispatchCounts.get('thread/compact/start'), 1);
  } finally { await service.resetRuntime(); }
});

test('reset settles active and queued operations and clears reverse requests', async () => {
  const { service, events } = makeService({ scenario: 'reverse-approval' });
  const first = service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } });
  await waitFor(() => eventsOf(events, 'interactionRequested').length > 0);
  const second = service.enqueueOperation({ kind: 'send', threadId: first.threadId, markerPayload: { input: [] } });
  await service.resetRuntime();
  assert.equal(first.settled, true);
  assert.equal(second.settled, true);
  assert.equal(service.operations.size, 0);
  assert.equal(service.pendingInteractions.size, 0);
  assert.equal(service.snapshot().queueLength, 0);
});

test('tool and plan deltas do not become assistant prose', async () => {
  const markers = [];
  const { service, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) },
  });
  try {
    const operation = service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } });
    await waitFor(() => operation.nativeTurnId);
    for (const method of ['item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'item/plan/delta']) {
      getPeer().notify({ method, params: { threadId: operation.threadId, turnId: operation.nativeTurnId,
        itemId: 'tool-item', delta: 'tool-only-content' } });
    }
    assert.equal(markers.some((marker) => String(marker).startsWith('[CONTENT_DELTA]')), false);
  } finally { await service.resetRuntime(); }
});

test('native token snapshots keep context and turn accounting separate', async () => {
  const markers = [];
  const { service, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) },
  });
  try {
    const operation = service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } });
    await waitFor(() => operation.nativeTurnId);
    getPeer().notify({ method: 'thread/tokenUsage/updated', params: {
      threadId: operation.threadId, turnId: operation.nativeTurnId,
      tokenUsage: { total: { inputTokens: 120, outputTokens: 20, cachedInputTokens: 30 },
        last: { inputTokens: 50, outputTokens: 10, cachedInputTokens: 15 }, modelContextWindow: 1000 },
    } });
    const result = markers.find((marker) => String(marker).includes('"type":"result"'));
    const context = markers.find((marker) => String(marker).includes('token_count'));
    assert.match(result, /"input_tokens":120/);
    assert.equal(JSON.parse(result.slice('[MESSAGE]'.length)).last_token_usage.input_tokens, 50);
    assert.match(context, /"input_tokens":50/);
    assert.match(context, /"model_context_window":1000/);
  } finally { await service.resetRuntime(); }
});

test('native token results preserve per-call writes and effective service tier without replaying old usage', async () => {
  const results = [];
  const { service, getPeer } = makeService({ scenario: 'never-respond', serviceOpts: {
    emitMarker: (_operation, marker) => {
      if (String(marker).startsWith('[MESSAGE]')) {
        const message = JSON.parse(marker.slice('[MESSAGE]'.length));
        if (message.type === 'result') results.push(message);
      }
    },
  } });
  try {
    const operation = service.enqueueOperation({ kind: 'send', settings: { serviceTier: 'fast' } });
    await waitFor(() => operation.nativeTurnId);
    const { threadId, nativeTurnId: turnId } = operation;
    service.updateSettings({ serviceTier: null });
    const notify = (tokenUsage, id = turnId) => getPeer().notify({ method: 'thread/tokenUsage/updated',
      params: { threadId, turnId: id, tokenUsage } });
    const first = { inputTokens: 150000, cacheWriteInputTokens: 10000, cachedInputTokens: 20000, outputTokens: 100 };
    const last = { input_tokens: 150000, cache_write_input_tokens: 30000, cached_input_tokens: 10000, output_tokens: 200 };
    const total = { inputTokens: 300000, cacheWriteInputTokens: 40000, cachedInputTokens: 30000, outputTokens: 300 };
    notify({ total: first, last: first });
    notify({ total, last });
    notify({ total, last, serviceTier: 'default' });
    notify({ total, last, serviceTier: 'default' });
    notify({ total: first, last: first });
    notify({ total: first, last: first }, 'prior-turn');
    getPeer().notify({ method: 'turn/completed', params: { threadId,
      turn: { id: turnId, status: 'completed', usage: { outputTokens: 305 } } } });
    await operation.promise;
    assert.deepEqual(results.map(result => [result.usage.input_tokens, result.usage.cache_write_input_tokens,
      result.last_token_usage?.cache_write_input_tokens, result.service_tier, result.requested_service_tier]),
      [[150000, 10000, 10000, undefined, 'fast'], [300000, 40000, 30000, undefined, 'fast'],
        [300000, 40000, 30000, 'default', 'fast'],
        [300000, 40000, undefined, undefined, 'fast']]);
    assert.equal(results.at(-1).usage.output_tokens, 305);

    const next = service.enqueueOperation({ kind: 'send', threadId, settings: { serviceTier: null } });
    await waitFor(() => next.nativeTurnId);
    notify({ total: { ...total, inputTokens: 310000, cacheWriteInputTokens: 42000, outputTokens: 305 } }, next.nativeTurnId);
    assert.equal(results.at(-1).usage.output_tokens, 0);
    assert.equal(results.at(-1).usage.cache_read_input_tokens, 0);
    assert.equal(results.at(-1).usage.input_tokens, 10000);
    assert.equal(results.at(-1).usage.cache_write_input_tokens, 2000);
    assert.equal(results.at(-1).requested_service_tier, 'default');
    getPeer().notify({ method: 'thread/settings/updated', params: { threadId, threadSettings: { serviceTier: 'priority' } } });
    notify({ total: { ...total, inputTokens: 320000, cacheWriteInputTokens: 43000, outputTokens: 305 },
      last: { inputTokens: 10000, cacheWriteInputTokens: 1000 } }, next.nativeTurnId);
    assert.equal(results.at(-1).requested_service_tier, 'fast');
  } finally { await service.resetRuntime(); }
});

test('last-only calls accumulate even when identical and reconcile with thread totals and the served tier', async () => {
  const markers = [];
  const { service, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    const operation = service.enqueueOperation({ kind: 'send', settings: { serviceTier: 'fast' } });
    await waitFor(() => operation.nativeTurnId);
    const { threadId, nativeTurnId: turnId } = operation;
    const last = { inputTokens: 150000, cacheWriteInputTokens: 5000 };
    const total = { inputTokens: 450000, cacheWriteInputTokens: 15000 };
    for (const tokenUsage of [{ last }, { last }, { last, total }]) {
      getPeer().notify({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage } });
    }
    getPeer().notify({ method: 'turn/completed', params: { threadId,
      turn: { id: turnId, status: 'completed', usage: { ...total, service_tier: 'default' } } } });
    await operation.promise;
    const results = markers.filter(marker => String(marker).includes('"type":"result"'))
      .map(marker => JSON.parse(marker.slice('[MESSAGE]'.length)));
    assert.deepEqual(results.map(result => [result.usage.input_tokens, result.usage.cache_write_input_tokens,
      result.last_token_usage?.input_tokens, result.service_tier ?? result.requested_service_tier]), [
      [150000, 5000, 150000, 'fast'], [300000, 10000, 150000, 'fast'],
      [450000, 15000, 150000, 'fast'], [450000, 15000, undefined, 'default'],
    ]);
  } finally { await service.resetRuntime(); }
});

test('completion-only usage carries the served tier and no invented request breakdown', async () => {
  const markers = [];
  const { service, getPeer } = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    const operation = service.enqueueOperation({ kind: 'send', settings: { serviceTier: 'fast' } });
    await waitFor(() => operation.nativeTurnId);
    getPeer().notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed', serviceTier: null,
        usage: { input_tokens: 30000, cache_write_input_tokens: 5000 } } } });
    await operation.promise;
    const result = JSON.parse(markers.find(marker => marker.includes('"type":"result"')).slice('[MESSAGE]'.length));
    assert.equal(result.service_tier, 'default');
    assert.equal(result.usage.cache_write_input_tokens, 5000);
    assert.equal(result.last_token_usage, undefined);
  } finally { await service.resetRuntime(); }
});

test('native live events and cached items use the same privacy projection as markers', async () => {
  const { service, getPeer, events } = makeService({ scenario: 'never-respond', serviceOpts: {
    privacyIndex: { redact: (value) => JSON.parse(JSON.stringify(value).replaceAll('synthetic-secret', '[redacted]')) },
  } });
  try {
    const operation = service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } });
    await waitFor(() => operation.nativeTurnId);
    getPeer().notify({ method: 'item/completed', params: { threadId: operation.threadId,
      turnId: operation.nativeTurnId, item: { id: 'secret-output', type: 'functionCallOutput', output: 'synthetic-secret' } } });
    assert.doesNotMatch(JSON.stringify(events), /synthetic-secret/);
    assert.doesNotMatch(JSON.stringify([...service.itemSnapshots.values()]), /synthetic-secret/);
  } finally { await service.resetRuntime(); }
});

test('read-only thread inspection does not resume the selected thread', async () => {
  const { service, dispatchCounts } = makeService();
  await service.bindThread('saved-thread');
  try {
    await service.readOnly('thread/read', { threadId: 'saved-thread' });
    assert.equal(dispatchCounts.get('thread/resume') || 0, 0);
    assert.equal(dispatchCounts.get('turn/start') || 0, 0);
  } finally { await service.resetRuntime(); }
});

test('a send queued during an idle launch rebuild runs on the new child', async () => {
  const { service } = makeService();
  try {
    await service.send({ input: [{ type: 'text', text: 'seed' }] });
    service.notifyLaunchConfigChange({}, 'new-provider');
    const operation = service.enqueueOperation({ kind: 'send', threadId: service.rootThreadId,
      markerPayload: { input: [{ type: 'text', text: 'next' }] } });
    const result = await Promise.race([operation.promise,
      new Promise((resolve) => setTimeout(() => resolve({ outcome: 'timed-out' }), 1000))]);
    assert.equal(result.outcome, 'completed');
    assert.equal(service.runtimeGeneration, 2);
  } finally { await service.resetRuntime(); }
});

test('a send queued behind an active turn is not cancelled by the deferred rebuild', async () => {
  const { service } = makeService({ scenario: 'reverse-approval' });
  try {
    await service.ensureRuntime();
    let releaseApproval;
    const gate = new Promise((resolvePromise) => { releaseApproval = resolvePromise; });
    service.client.onServerRequest = async () => {
      await gate;
      return { decision: 'accept' };
    };
    const first = service.send({ input: [{ type: 'text', text: 'active' }], clientMessageId: 'cm-1' });
    await waitFor(() => service.busy, 3000, 'turn active');

    service.notifyLaunchConfigChange({ codexHome: '/tmp/other' }, 'fp-2');
    const second = service.enqueueOperation({ kind: 'send', threadId: service.rootThreadId,
      markerPayload: { input: [{ type: 'text', text: 'next' }] } });

    releaseApproval();
    const firstResult = await first;
    assert.equal(firstResult.outcome, 'completed');
    const secondResult = await Promise.race([second.promise,
      new Promise((resolve) => setTimeout(() => resolve({ outcome: 'timed-out' }), 3000))]);
    assert.equal(secondResult.outcome, 'completed', 'queued send must not be cancelled by the rebuild');
    await waitFor(() => service.runtimeGeneration === 2, 3000, 'rebuild after the queue drains');
  } finally { await service.resetRuntime(); }
});


// ---------------------------------------------------------------------------
// 4.1 persistent connection and thread reuse
// ---------------------------------------------------------------------------

test('three consecutive sends share one connection and one thread', async () => {
  const { service, dispatchCounts, events } = makeService({ scenario: 'early-notification' });
  try {
    const first = await service.send({ input: [{ type: 'text', text: 'one' }], clientMessageId: 'cm-1' });
    assert.equal(first.outcome, 'completed');
    const threadId = eventsOf(events, 'threadStarted')[0]?.threadId;
    assert.ok(threadId, 'thread started and surfaced');

    const second = await service.send({ threadId, input: [{ type: 'text', text: 'two' }], clientMessageId: 'cm-2' });
    const third = await service.send({ threadId, input: [{ type: 'text', text: 'three' }], clientMessageId: 'cm-3' });
    assert.equal(second.outcome, 'completed');
    assert.equal(third.outcome, 'completed');

    assert.equal(dispatchCounts.get('thread/start'), 1, 'exactly one thread/start');
    assert.equal(dispatchCounts.get('initialize'), 1, 'connection reused across turns');
    assert.equal(dispatchCounts.get('turn/start'), 3, 'three distinct turns');
    assert.equal(service.runtimeGeneration, 1, 'one runtime generation');
  } finally {
    await service.resetRuntime();
  }
});

// ---------------------------------------------------------------------------
// 4.2 notifications before ack bind the operation
// ---------------------------------------------------------------------------

test('turn/started before the ack binds the operation; terminal settles once', async () => {
  const { service, events } = makeService({ scenario: 'early-notification' });
  try {
    const result = await service.send({ input: [{ type: 'text', text: 'hi' }], clientMessageId: 'cm-1' });
    assert.equal(result.outcome, 'completed');

    const started = eventsOf(events, 'turnStarted');
    assert.equal(started.length, 1);
    assert.ok(started[0].clientOperationId, 'notification bound to the operation before the ack');
    const done = eventsOf(events, 'operationDone');
    assert.equal(done.length, 1, 'exactly one operation done');
    assert.equal(done[0].payload.outcome, 'completed');
  } finally {
    await service.resetRuntime();
  }
});

test('completed native items retain stable ids in the legacy display marker', async () => {
  const markers = [];
  const { service } = makeService({
    scenario: 'early-notification',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) },
  });
  try {
    const result = await service.send({
      input: [{ type: 'text', text: 'show item' }],
      clientMessageId: 'cm-item-1',
    });
    assert.equal(result.outcome, 'completed');
    const itemMarker = markers.find((marker) => String(marker).includes('item-agent-1'));
    assert.ok(itemMarker, 'native item id is preserved in the marker');
    assert.match(itemMarker, /Hello from peer/);
  } finally {
    await service.resetRuntime();
  }
});

// ---------------------------------------------------------------------------
// 4.3 session FIFO
// ---------------------------------------------------------------------------

test('messages sent during an active turn queue and dispatch in order', async () => {
  const { service, dispatchCounts } = makeService({ scenario: 'reverse-approval' });
  try {
    await service.ensureRuntime();
    // Block the approval so the first turn stays active.
    let releaseApproval;
    const gate = new Promise((resolvePromise) => { releaseApproval = resolvePromise; });
    service.client.onServerRequest = async () => {
      await gate;
      return { decision: 'accept' };
    };

    const first = service.send({ input: [{ type: 'text', text: 'first' }], clientMessageId: 'cm-1' });
    await waitFor(() => service.busy, 3000, 'first turn active');
    const second = service.send({ input: [{ type: 'text', text: 'second' }], clientMessageId: 'cm-2' });
    assert.equal(service.queue.length, 1, 'second message queued, not dispatched');

    releaseApproval();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.outcome, 'completed');
    assert.equal(r2.outcome, 'completed');
    assert.equal(dispatchCounts.get('turn/start'), 2, 'second turn dispatched only after the first terminal');
    assert.equal(service.busy, false);
  } finally {
    await service.resetRuntime();
  }
});

// ---------------------------------------------------------------------------
// 4.4 single finalization
// ---------------------------------------------------------------------------

test('duplicate terminal and late items settle the operation exactly once', async () => {
  const { service, events } = makeService({ scenario: 'duplicate-terminal' });
  try {
    const result = await service.send({ input: [{ type: 'text', text: 'x' }], clientMessageId: 'cm-1' });
    assert.equal(result.outcome, 'completed');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(eventsOf(events, 'operationDone').length, 1, 'one finalization despite duplicates');
    assert.equal(service.busy, false);
  } finally {
    await service.resetRuntime();
  }
});

test('a broken input pipe ends acknowledged and queued operations without exposing credentials', async () => {
  const { service, getClient, getPeer, events } = makeService({ scenario: 'never-respond',
    clientOpts: { env: { OPENAI_API_KEY: 'synthetic-pipe-secret' } } });
  let failures = 0;
  service.on('runtimeFailed', () => { failures += 1; });
  try {
    const first = service.send({ input: [{ type: 'text', text: 'first' }], clientMessageId: 'pipe-first' });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    for (const id of getPeer().pendingAcks.keys()) {
      getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    }
    await waitFor(() => eventsOf(events, 'operationAcked').length === 1);
    const second = service.send({ input: [{ type: 'text', text: 'queued' }], clientMessageId: 'pipe-second' });
    // The peer's readable side shares its in-memory pipe; emit the transport
    // event here to avoid manufacturing an unrelated readline error.
    getClient().emit('stdinError', new Error(getClient().sanitizeDiagnostic('broken pipe synthetic-pipe-secret')));
    assert.equal(service.busy, false);
    assert.equal(service.queue.length, 0);
    assert.equal((await first).outcome, 'failed');
    assert.equal((await second).outcome, 'failed');
    assert.equal(failures, 1);
    assert.equal(eventsOf(events, 'operationDone').length, 2);
    assert.ok(!JSON.stringify(eventsOf(events, 'operationDone')).includes('synthetic-pipe-secret'));
    await getClient().waitForExit();
    assert.equal(failures, 1);
  } finally { await service.resetRuntime(); }
});

// ---------------------------------------------------------------------------
// CLI startup fallback
// ---------------------------------------------------------------------------

/** A client whose handshake dies exactly like a broken Codex CLI install. */
function makeDeadClient(label, stderr) {
  const dead = new EventEmitter();
  dead.command = [label];
  dead.close = () => {};
  dead.closeRequested = false;
  dead.processExited = true;
  dead.exitSettled = true;
  dead.waitForExit = async () => {};
  dead.ensureInitialized = async () => {
    const error = new ClassifiedError('CHILD_EXITED', 'codex app-server exited (code=1, signal=null)');
    error.startupFailure = true;
    error.details = { exitPhase: 'startup', command: [label], stderr };
    throw error;
  };
  return dead;
}

test('a CLI that dies before READY falls back to the next resolved candidate', async () => {
  const fixture = makeService({ scenario: 'early-notification', serviceOpts: { startupAttempts: 2 } });
  const { service } = fixture;
  const workingFactory = service.clientFactory;
  const fallbacks = [];
  service.on('runtimeFallback', (event) => fallbacks.push(event));
  let calls = 0;
  service.clientFactory = async () => {
    calls += 1;
    return calls === 1 ? makeDeadClient('broken-cli', 'spawn vendor/codex ENOENT') : workingFactory();
  };
  service.clientFactory.advance = () => ({ label: 'working-cli', command: ['working-cli'] });
  try {
    await service.ensureRuntime();
    assert.equal(service.state, 'ready');
    assert.equal(calls, 2, 'the fallback candidate started a runtime');
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0].from, 'broken-cli');
    assert.equal(fallbacks[0].to, 'working-cli');
    assert.match(fallbacks[0].reason, /codex app-server exited/);
  } finally { await service.resetRuntime(); }
});

test('exhausted candidates settle the turn with every CLI attempt and the fix hint', async () => {
  const fixture = makeService({ scenario: 'early-notification', serviceOpts: { startupAttempts: 2 } });
  const { service } = fixture;
  let calls = 0;
  service.clientFactory = async () => {
    calls += 1;
    return makeDeadClient(calls === 1 ? 'first-cli' : 'second-cli', 'spawn vendor/codex ENOENT');
  };
  service.clientFactory.advance = () => ({ label: 'second-cli', command: ['second-cli'] });
  try {
    const result = await service.send({ input: [{ type: 'text', text: 'hello' }], clientMessageId: 'cm-cli' });
    assert.equal(result.outcome, 'failed');
    // The canonical line stays first: other consumers match on it.
    assert.match(result.error, /^codex runtime failure: codex app-server exited \(code=1, signal=null\)/);
    assert.match(result.error, /first-cli: codex app-server exited/);
    assert.match(result.error, /second-cli: codex app-server exited/);
    assert.match(result.error, /spawn vendor\/codex ENOENT/);
    assert.match(result.error, /Codex CLI check/);
    assert.ok(result.error.includes('https://learn.chatgpt.com/docs/codex/cli#getting-started'));
    assert.ok(!result.error.includes('npm install'));
  } finally { await service.resetRuntime(); }
});

test('a transport event before the handshake rejects does not pre-empt the fallback', async () => {
  // The real client emits `exited` synchronously from its child handler, before
  // the pending handshake promise rejects. Failing the runtime from that event
  // would abort the startup loop and report a bare exit code instead of moving
  // on to the next CLI candidate.
  const fixture = makeService({ scenario: 'early-notification', serviceOpts: { startupAttempts: 2 } });
  const { service } = fixture;
  const workingFactory = service.clientFactory;
  const fallbacks = [];
  service.on('runtimeFallback', (event) => fallbacks.push(event));
  let calls = 0;
  service.clientFactory = async () => {
    calls += 1;
    if (calls > 1) {
      return workingFactory();
    }
    const dead = makeDeadClient('broken-cli', 'spawn vendor/codex ENOENT');
    const reject = dead.ensureInitialized;
    dead.ensureInitialized = async () => {
      const error = await reject().then(() => null, (failure) => failure);
      dead.emit('exited', error);
      throw error;
    };
    return dead;
  };
  service.clientFactory.advance = () => ({ label: 'working-cli', command: ['working-cli'] });
  try {
    await service.ensureRuntime();
    assert.equal(service.state, 'ready');
    assert.equal(calls, 2);
    assert.equal(fallbacks.length, 1);
    // The failed candidate must not have finalized the runtime: a stuck
    // failure gate would swallow every later failure of the recovered runtime.
    assert.equal(service.failureSettled, false);
  } finally { await service.resetRuntime(); }
});

test('a startup error is not retried when only one candidate was resolved', async () => {
  const fixture = makeService({ scenario: 'early-notification' });
  const { service } = fixture;
  let calls = 0;
  service.clientFactory = async () => {
    calls += 1;
    return makeDeadClient('only-cli', '');
  };
  service.clientFactory.advance = () => ({ label: 'never-used', command: ['never-used'] });
  try {
    const result = await service.send({ input: [{ type: 'text', text: 'hello' }], clientMessageId: 'cm-one' });
    assert.equal(result.outcome, 'failed');
    assert.equal(calls, 1);
    assert.match(result.error, /only-cli/);
  } finally { await service.resetRuntime(); }
});

test('child exit after ack fails the runtime once and settles pending once', async () => {
  const { service, events } = makeService({ scenario: 'disconnect-mid-turn' });
  let runtimeFailures = 0;
  service.on('runtimeFailed', () => { runtimeFailures += 1; });
  try {
    const result = await service.send({ input: [{ type: 'text', text: 'x' }], clientMessageId: 'cm-1' });
    assert.equal(result.outcome, 'failed');
    assert.equal(service.state, 'failed');
    assert.equal(eventsOf(events, 'operationDone').length, 1, 'one failure finalization');
    assert.equal(runtimeFailures, 1, 'runtime failure surfaced once');
  } finally {
    if (service.client) {
      service.client.close();
    }
  }
});

// ---------------------------------------------------------------------------
// 4.5 stop semantics
// ---------------------------------------------------------------------------

test('stop before write cancels locally with zero operation RPC', async () => {
  const { service, dispatchCounts } = makeService({ scenario: 'reverse-approval' });
  try {
    await service.ensureRuntime();
    let releaseApproval;
    const gate = new Promise((resolvePromise) => { releaseApproval = resolvePromise; });
    service.client.onServerRequest = async () => {
      await gate;
      return { decision: 'accept' };
    };

    const first = service.send({ input: [{ type: 'text', text: 'first' }], clientMessageId: 'cm-1' });
    await waitFor(() => service.busy, 3000, 'first turn active');

    const queued = service.send({ input: [{ type: 'text', text: 'second' }], clientMessageId: 'cm-2' });
    const queuedOp = [...service.operations.values()].find(
      (op) => op.clientMessageId === 'cm-2'
    );
    assert.ok(queuedOp, 'queued operation registered');
    const stopResult = service.stopOperation(queuedOp.clientOperationId);
    assert.equal(stopResult.reason, 'cancelled-locally');
    assert.equal(service.queue.length, 0, 'dequeued without dispatch');

    releaseApproval();
    await first;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(dispatchCounts.get('turn/start'), 1, 'stopped operation never wrote turn/start');
  } finally {
    await service.resetRuntime();
  }
});

test('stop with a known native turn interrupts and waits for the terminal', async () => {
  const { service, events, dispatchCounts } = makeService({ scenario: 'reverse-approval' });
  try {
    await service.ensureRuntime();
    const pending = service.send({ input: [{ type: 'text', text: 'long work' }], clientMessageId: 'cm-1' });
    await waitFor(() => {
      const op = [...service.operations.values()][0];
      return op && op.dispatchPhase === 'nativeTurnKnown';
    }, 3000, 'native turn known');

    const stopResult = service.stopOperation([...service.operations.values()][0].clientOperationId);
    assert.equal(stopResult.reason, 'interrupted');
    const result = await pending;
    assert.equal(result.outcome, 'interrupted', 'native terminal (not the ack) ends the turn');
    assert.equal(dispatchCounts.get('turn/interrupt'), 1);
    const done = eventsOf(events, 'operationDone');
    assert.equal(done.length, 1);
    assert.equal(done[0].payload.outcome, 'interrupted');
  } finally {
    await service.resetRuntime();
  }
});

test('stop with unknown identity keeps the cancel intent, then closes the child', async () => {
  const { service, getClient, events } = makeService({ scenario: 'silent-start' });
  try {
    const sendPromise = service.send({ input: [{ type: 'text', text: 'unknown identity' }], clientMessageId: 'cm-1' });
    await waitFor(() => service.busy, 3000, 'operation dispatched');
    const op = [...service.operations.values()][0];
    assert.equal(op.dispatchPhase, 'writtenUnconfirmed');

    const stopResult = service.stopOperation(op.clientOperationId);
    assert.equal(stopResult.reason, 'cancel-intent-armed');

    const result = await sendPromise;
    assert.equal(result.outcome, 'failed', 'unreconcilable operation fails once after child exit');
    const done = eventsOf(events, 'operationDone');
    assert.equal(done.length, 1);
    const unhealthy = eventsOf(events, 'runtimeUnhealthy');
    assert.equal(unhealthy.length >= 1, true, 'uncertain runtime surfaced as unhealthy');
    assert.ok(!getClient()?.alive, 'child closed after the budget');
  } finally {
    if (service.client) {
      service.client.close();
    }
  }
});

test('stop during an unconfirmed bootstrap never starts the operation', async () => {
  const { service, dispatchCounts, getClient } = makeService({ scenario: 'resume-metadata-only' });
  try {
    await service.ensureRuntime();
    // Gate the resume so the bootstrap window is observable.
    let releaseResume;
    const gate = new Promise((resolvePromise) => { releaseResume = resolvePromise; });
    const client = getClient();
    const originalRequest = client.request.bind(client);
    client.request = (method, params, opts) => {
      if (method === 'thread/resume') {
        return gate.then(() => originalRequest(method, params, opts));
      }
      return originalRequest(method, params, opts);
    };

    const op = service.enqueueOperation({ kind: 'send', threadId: 'th-test-root-0001', clientMessageId: 'cm-1' });
    await waitFor(() => service.bootstrapInFlight, 2000, 'bootstrap in flight');
    const stopResult = service.stopOperation(op.clientOperationId);
    assert.equal(stopResult.reason, 'waiting-for-bootstrap');

    releaseResume();
    const result = await op.promise;
    assert.equal(result.outcome, 'cancelled', 'cancelled after bootstrap without any RPC');
    assert.equal(dispatchCounts.get('turn/start') ?? 0, 0, 'no turn/start after stopped bootstrap');
    assert.equal(dispatchCounts.get('thread/resume'), 1, 'resume confirmed exactly once');
  } finally {
    await service.resetRuntime();
  }
});

// ---------------------------------------------------------------------------
// 4.6 recovery and rebuild
// ---------------------------------------------------------------------------

test('after a disconnect the next send resumes the thread without resending tasks', async () => {
  const { service, dispatchCounts, events } = makeService({ scenario: 'disconnect-mid-turn' });
  try {
    const first = await service.send({ input: [{ type: 'text', text: 'doomed turn' }], clientMessageId: 'cm-1' });
    assert.equal(first.outcome, 'failed');
    const threadId = eventsOf(events, 'turnStarted')[0]?.threadId;

    // Swap to a healthy scenario client for the recovery path.
    const clientToPeer = new PassThrough();
    const peerToClient = new PassThrough();
    const peerStderr = new PassThrough();
    const peer = startPeerWithStreams({
      scenario: 'early-notification',
      input: clientToPeer,
      output: peerToClient,
      stderr: peerStderr,
      onExit: () => {},
    });
    service.clientFactory = () => new CodexAppServerClient({
      command: ['in-process-peer'],
      spawnFn: () => ({
        stdin: clientToPeer, stdout: peerToClient, stderr: peerStderr, pid: -1, on: () => {}, kill: () => true,
      }),
    });

    const second = await service.send({ threadId, input: [{ type: 'text', text: 'fresh turn' }], clientMessageId: 'cm-2' });
    assert.equal(second.outcome, 'completed');
    assert.equal(dispatchCounts.get('thread/resume') ?? 0, 0, 'first peer saw no resume');
    assert.equal(service.runtimeGeneration, 2, 'a fresh runtime generation');
  } finally {
    if (service.client) {
      service.client.close();
    }
  }
});

test('reset during a route rebuild does not restart a released runtime', async () => {
  const { service } = makeService({ scenario: 'early-notification' });
  try {
    await service.ensureRuntime();
    const generation = service.runtimeGeneration;
    const change = service.notifyLaunchConfigChange({}, 'replacement', { routeChanged: true });
    assert.equal(change.rebuild, 'immediate');
    await service.resetRuntime();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.runtimeGeneration, generation);
    assert.equal(service.state, 'stopped');
    assert.equal(service.client, null);
  } finally {
    await service.resetRuntime();
  }
});

test('launch-config change rebuilds at the idle boundary and cold-resumes', async () => {
  const { service, events } = makeService({ scenario: 'early-notification' });
  try {
    const first = await service.send({ input: [{ type: 'text', text: 'before rebuild' }], clientMessageId: 'cm-1' });
    assert.equal(first.outcome, 'completed');
    const generationBefore = service.runtimeGeneration;

    const rebuild = service.notifyLaunchConfigChange({ codexHome: '/tmp/other' }, 'fingerprint-2');
    assert.equal(rebuild.rebuild, 'immediate', 'rebuild ran immediately at the idle boundary');
    await waitFor(() => service.runtimeGeneration === generationBefore + 1, 3000, 'runtime rebuilt');
    assert.equal(service.state, 'ready');

    // Cold resume reapplies the role: threadResumed after the rebuild.
    const resumed = eventsOf(events, 'threadResumed');
    assert.equal(resumed.length >= 1, true, 'thread cold-resumed after rebuild');
  } finally {
    await service.resetRuntime();
  }
});

test('launch-config change during an active turn waits for the boundary', async () => {
  const { service } = makeService({ scenario: 'reverse-approval' });
  try {
    await service.ensureRuntime();
    let releaseApproval;
    const gate = new Promise((resolvePromise) => { releaseApproval = resolvePromise; });
    service.client.onServerRequest = async () => {
      await gate;
      return { decision: 'accept' };
    };
    const first = service.send({ input: [{ type: 'text', text: 'active' }], clientMessageId: 'cm-1' });
    await waitFor(() => service.busy, 3000, 'turn active');

    const generationBefore = service.runtimeGeneration;
    const rebuild = service.notifyLaunchConfigChange({ codexHome: '/tmp/other' }, 'fp-2');
    assert.equal(rebuild.rebuild, 'deferred', 'rebuild deferred while busy');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(service.runtimeGeneration, generationBefore, 'no rebuild mid-turn');

    releaseApproval();
    await first;
    await waitFor(() => service.runtimeGeneration === generationBefore + 1, 3000, 'rebuild after terminal');
  } finally {
    await service.resetRuntime();
  }
});

// ---------------------------------------------------------------------------
// 4.8 settings revision gate
// ---------------------------------------------------------------------------

test('preconnect and compact share a single thread resume before claiming its writer', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  let releaseResume;
  try {
    await service.ensureRuntime();
    const gate = new Promise(resolve => { releaseResume = resolve; });
    const client = getClient();
    const request = client.request.bind(client);
    let resumes = 0;
    client.request = (method, params, options) => {
      if (method !== 'thread/resume') return request(method, params, options);
      resumes += 1;
      if (resumes > 1) return Promise.reject(new Error(`thread ${params.threadId} already has an active writer`));
      return gate.then(() => request(method, params, options));
    };
    const threadId = 'th-test-root-0001';
    const preconnect = service.preconnect({ threadId });
    await waitFor(() => resumes === 1);
    const compact = service.compact({ threadId });
    await new Promise(resolve => setImmediate(resolve));
    releaseResume();
    await preconnect;
    assert.equal((await compact).outcome, 'completed');
    assert.equal(resumes, 1);
    assert.equal(dispatchCounts.get('thread/compact/start'), 1);
    assert.equal(dispatchCounts.get('turn/start') ?? 0, 0);
  } finally {
    releaseResume?.();
    await service.resetRuntime();
  }
});

test('a shared resume rejection fails compact truthfully and a later explicit request can resume', async () => {
  const { service, getClient } = makeService();
  let releaseResume;
  try {
    await service.ensureRuntime();
    const gate = new Promise(resolve => { releaseResume = resolve; });
    const client = getClient();
    const request = client.request.bind(client);
    let resumes = 0;
    client.request = (method, params, options) => {
      if (method !== 'thread/resume') return request(method, params, options);
      resumes += 1;
      if (resumes === 1) return gate.then(() => { throw new Error(`thread ${params.threadId} already has an active writer`); });
      return request(method, params, options);
    };
    const threadId = 'th-test-root-0001';
    const preconnect = service.preconnect({ threadId });
    const failedResume = assert.rejects(preconnect, /already has an active writer/);
    await waitFor(() => resumes === 1);
    const compact = service.compact({ threadId });
    await new Promise(resolve => setImmediate(resolve));
    releaseResume();
    await failedResume;
    const result = await compact;
    assert.equal(result.outcome, 'failed');
    assert.match(result.error, /already has an active writer/);
    assert.equal(resumes, 1);
    assert.equal((await service.compact({ threadId })).outcome, 'completed');
    assert.equal(resumes, 2);
  } finally {
    releaseResume?.();
    await service.resetRuntime();
  }
});

function explainClosingThread(threadId) {
  return new ClassifiedError('RPC_ERROR', `thread ${threadId} is closing; retry thread/resume after the thread is closed`, {
    method: 'thread/resume', rpcCode: -32600,
  });
}

test('preconnect and send share closing retries and start the user turn only once', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  let resumes = 0;
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => {
      if (method === 'thread/resume' && ++resumes === 1) return Promise.reject(explainClosingThread(params.threadId));
      return request(method, params, options);
    };
    const preconnect = service.preconnect({ threadId: THREAD_ID });
    const sending = service.send({ threadId: THREAD_ID, input: [{ type: 'text', text: 'continue once' }] });
    await preconnect;
    assert.equal((await sending).outcome, 'completed');
    assert.equal(resumes, 2);
    assert.equal(dispatchCounts.get('thread/start') ?? 0, 0);
    assert.equal(dispatchCounts.get('turn/start'), 1);
  } finally {
    await service.resetRuntime();
  }
});

test('closing retries preserve their original provider parameters until the idle rebuild', async () => {
  const { service, getClient, dispatchCounts } = makeService({ serviceOpts: {
    runtimeFingerprint: 'original',
    launchOptions: { nativeConfig: { model: 'original-model', model_providers: {
      'original-provider': { name: 'Original fixture', wire_api: 'responses' },
    } }, modelProvider: 'original-provider', developerInstructions: 'original role' },
  } });
  const resumes = [];
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => {
      if (method === 'thread/resume') {
        resumes.push(structuredClone(params));
        if (resumes.length === 1) return Promise.reject(explainClosingThread(params.threadId));
      }
      return request(method, params, options);
    };
    const sending = service.send({ threadId: THREAD_ID, input: [{ type: 'text', text: 'finish with the original provider' }] });
    await waitFor(() => resumes.length === 1);
    const rebuild = service.notifyLaunchConfigChange({
      nativeConfig: { model: 'replacement-model', model_providers: {
        'replacement-provider': { name: 'Replacement fixture', wire_api: 'responses' },
      } }, modelProvider: 'replacement-provider', developerInstructions: 'replacement role',
    }, 'replacement');
    assert.equal(rebuild.rebuild, 'deferred');
    assert.equal((await sending).outcome, 'completed');
    assert.equal(resumes.length, 2);
    assert.equal(resumes[0].modelProvider, 'original-provider');
    assert.equal(resumes[0].excludeTurns, true, 'Closing recovery must keep paginated history metadata-only');
    assert.deepEqual(resumes[1], resumes[0]);
    await waitFor(() => service.runtimeGeneration === 2 && service.state === 'ready');
    assert.equal(dispatchCounts.get('turn/start'), 1);
  } finally {
    await service.resetRuntime();
  }
});

test('persistent closing rejections exhaust three resume attempts without replacing the thread or sending a turn', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  let resumes = 0;
  try {
    await service.ensureRuntime();
    await service.bindThread(THREAD_ID);
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => {
      if (method !== 'thread/resume') return request(method, params, options);
      resumes += 1;
      return Promise.reject(explainClosingThread(params.threadId));
    };
    const result = await service.send({ input: [{ type: 'text', text: 'wait for the original' }] });
    assert.equal(result.outcome, 'failed');
    assert.match(result.error, /^thread\/resume: thread .* is closing/);
    assert.equal(resumes, 3);
    assert.equal(service.desiredThreadId, THREAD_ID);
    assert.equal(service.threads.get(THREAD_ID).state, 'unloaded');
    assert.equal(dispatchCounts.get('thread/start') ?? 0, 0);
    assert.equal(dispatchCounts.get('turn/start') ?? 0, 0);
  } finally {
    await service.resetRuntime();
  }
});

for (const [label, error] of [
  ['writer occupancy', new ClassifiedError('RPC_ERROR', `thread ${THREAD_ID} already has an active writer`, {
    method: 'thread/resume', rpcCode: -32600,
  })],
  ['missing history', new ClassifiedError('RPC_ERROR', `no rollout found for thread id ${THREAD_ID}`, {
    method: 'thread/resume', rpcCode: -32600,
  })],
  ['required MCP initialization', new ClassifiedError('RPC_ERROR', 'required MCP servers failed to initialize', {
    method: 'thread/resume', rpcCode: -32600,
  })],
  ['an uncertain timeout', new ClassifiedError('RPC_TIMEOUT', explainClosingThread(THREAD_ID).message, {
    method: 'thread/resume', phase: 'writtenUnconfirmed',
  })],
  ['an unrelated native code', new ClassifiedError('RPC_ERROR', explainClosingThread(THREAD_ID).message, {
    method: 'thread/resume', rpcCode: -32603,
  })],
  ['an unclassified error', new Error(explainClosingThread(THREAD_ID).message)],
]) {
  test(`resume does not silently retry ${label}`, async () => {
    const { service, getClient, dispatchCounts } = makeService();
    let resumes = 0;
    try {
      await service.ensureRuntime();
      const client = getClient();
      const request = client.request.bind(client);
      client.request = (method, params, options) => {
        if (method !== 'thread/resume') return request(method, params, options);
        resumes += 1;
        return Promise.reject(error);
      };
      const result = await service.send({ threadId: THREAD_ID, input: [{ type: 'text', text: 'do not replay' }] });
      assert.equal(result.outcome, 'failed');
      assert.match(result.error, /^thread\/resume:/);
      assert.ok(result.error.includes(error.message));
      assert.equal(resumes, 1);
      assert.equal(dispatchCounts.get('thread/start') ?? 0, 0);
      assert.equal(dispatchCounts.get('turn/start') ?? 0, 0);
    } finally {
      await service.resetRuntime();
    }
  });
}

test('a failed preconnect preserves its RPC origin, native code and original cause', async () => {
  const { service, getClient } = makeService();
  const rejection = new ClassifiedError('RPC_ERROR', 'failed to load configuration: invalid TOML', { rpcCode: -32600 });
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => method === 'thread/resume'
      ? Promise.reject(rejection) : request(method, params, options);
    await assert.rejects(service.preconnect({ threadId: THREAD_ID }), error => {
      assert.equal(error.method, 'thread/resume');
      assert.equal(error.rpcCode, -32600);
      assert.equal(error.cause, rejection);
      assert.equal(error.message, `thread/resume: ${rejection.message}`);
      return true;
    });
  } finally {
    await service.resetRuntime();
  }
});

test('all callers sharing a failed resume receive its RPC origin', async () => {
  const { service, getClient } = makeService();
  let rejectResume;
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => method === 'thread/resume'
      ? new Promise((_, reject) => { rejectResume = reject; }) : request(method, params, options);
    const preconnect = service.preconnect({ threadId: THREAD_ID });
    const failure = assert.rejects(preconnect, /^CodexAppServerError: thread\/resume: failed to load configuration/);
    const sending = service.send({ threadId: THREAD_ID, input: [{ type: 'text', text: 'share the failure' }] });
    await waitFor(() => rejectResume && service.busy);
    await new Promise(resolve => setImmediate(resolve));
    rejectResume(new Error('failed to load configuration: invalid TOML'));
    await failure;
    assert.match((await sending).error, /^thread\/resume: failed to load configuration/);
  } finally {
    await service.resetRuntime();
  }
});

test('stopping during a closing retry prevents further resume and turn requests', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  let resumes = 0;
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => {
      if (method !== 'thread/resume') return request(method, params, options);
      resumes += 1;
      return Promise.reject(explainClosingThread(params.threadId));
    };
    const operation = service.enqueueOperation({ kind: 'send', threadId: THREAD_ID,
      markerPayload: { input: [{ type: 'text', text: 'cancel before recovery' }] } });
    await waitFor(() => resumes === 1);
    service.stopOperation(operation.clientOperationId);
    assert.equal((await operation.promise).outcome, 'cancelled');
    assert.equal(resumes, 1);
    assert.equal(dispatchCounts.get('turn/start') ?? 0, 0);
  } finally {
    await service.resetRuntime();
  }
});

test('cancelling a send leaves an independent shared preconnect able to recover without a user turn', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  let resumes = 0;
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => {
      if (method === 'thread/resume' && ++resumes === 1) return Promise.reject(explainClosingThread(params.threadId));
      return request(method, params, options);
    };
    const operation = service.enqueueOperation({ kind: 'send', threadId: THREAD_ID,
      markerPayload: { input: [{ type: 'text', text: 'cancel only the send' }] } });
    await waitFor(() => resumes === 1);
    const preconnect = service.preconnect({ threadId: THREAD_ID });
    await new Promise(resolve => setImmediate(resolve));
    service.stopOperation(operation.clientOperationId);
    await preconnect;
    assert.equal((await operation.promise).outcome, 'cancelled');
    assert.equal(resumes, 2);
    assert.equal(service.threads.get(THREAD_ID).state, 'idle');
    assert.equal(dispatchCounts.get('turn/start') ?? 0, 0);
  } finally {
    await service.resetRuntime();
  }
});

test('a closing retry cannot resume through a replacement runtime', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  let resumes = 0;
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => {
      if (method !== 'thread/resume') return request(method, params, options);
      resumes += 1;
      return Promise.reject(explainClosingThread(params.threadId));
    };
    const operation = service.enqueueOperation({ kind: 'send', threadId: THREAD_ID,
      markerPayload: { input: [{ type: 'text', text: 'old generation' }] } });
    await waitFor(() => resumes === 1);
    await service.resetRuntime();
    await service.ensureRuntime();
    await operation.promise;
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.notEqual(service.client, client);
    assert.equal(service.state, 'ready');
    assert.equal(resumes, 1);
    assert.equal(dispatchCounts.get('thread/resume') ?? 0, 0);
    assert.equal(dispatchCounts.get('turn/start') ?? 0, 0);
  } finally {
    await service.resetRuntime();
  }
});

test('a retired closing retry cannot clear the replacement bootstrap while Stop awaits confirmation', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  let releaseReplacement;
  try {
    await service.ensureRuntime();
    const oldClient = getClient();
    const oldRequest = oldClient.request.bind(oldClient);
    oldClient.request = (method, params, options) => method === 'thread/resume'
      ? Promise.reject(explainClosingThread(params.threadId)) : oldRequest(method, params, options);
    const retired = service.enqueueOperation({ kind: 'send', threadId: THREAD_ID,
      markerPayload: { input: [{ type: 'text', text: 'retired request' }] } });
    await waitFor(() => service.threadResumes.has(THREAD_ID));
    const retiredResume = service.threadResumes.get(THREAD_ID).promise.catch(() => {});
    await service.resetRuntime();
    await retired.promise;
    await service.ensureRuntime();
    const replacement = getClient();
    const request = replacement.request.bind(replacement);
    replacement.request = (method, params, options) => method === 'thread/resume'
      ? new Promise(resolve => { releaseReplacement = () => resolve(request(method, params, options)); })
      : request(method, params, options);
    const operation = service.enqueueOperation({ kind: 'send', threadId: THREAD_ID,
      markerPayload: { input: [{ type: 'text', text: 'replacement request' }] } });
    await waitFor(() => releaseReplacement);
    await retiredResume;
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(service.stopOperation(operation.clientOperationId).reason, 'waiting-for-bootstrap');
    releaseReplacement();
    releaseReplacement = null;
    assert.equal((await operation.promise).outcome, 'cancelled');
    assert.equal(dispatchCounts.get('turn/start') ?? 0, 0);
  } finally {
    releaseReplacement?.();
    await service.resetRuntime();
  }
});

test('thread start keeps the sandbox mode while turns and updates send native policies', async () => {
  const { service, dispatched } = makeService();
  try {
    service.updateSettings({ sandbox: 'read-only', serviceTier: null });
    await service.send({ input: [{ type: 'text', text: 'seed' }] });
    assert.deepEqual(dispatched.find(call => call.method === 'thread/start').params,
      { sandbox: 'read-only', config: { project_doc_fallback_filenames: ['CLAUDE.md'] } });
    assert.deepEqual(dispatched.find(call => call.method === 'turn/start').params.sandboxPolicy,
      { type: 'readOnly', networkAccess: false });
    for (const [sandbox, sandboxPolicy] of [
      ['workspace-write', { type: 'workspaceWrite', writableRoots: [], networkAccess: false,
        excludeTmpdirEnvVar: false, excludeSlashTmp: false }],
      ['danger-full-access', { type: 'dangerFullAccess' }],
    ]) {
      service.updateSettings({ sandbox });
      assert.equal((await service.compact()).outcome, 'completed');
      assert.deepEqual(dispatched.filter(call => call.method === 'thread/settings/update').at(-1).params,
        { threadId: THREAD_ID, cwd: '/tmp/codex-peer', serviceTier: null, sandboxPolicy });
    }
  } finally { await service.resetRuntime(); }
});

test('resumed policies allow native extras but require identical ordered writable roots', async () => {
  const { service, dispatched } = makeService();
  try {
    await service.preconnect({ threadId: THREAD_ID });
    assert.deepEqual(dispatched.find(call => call.method === 'thread/resume').params,
      { threadId: THREAD_ID, excludeTurns: true, config: { project_doc_fallback_filenames: ['CLAUDE.md'] } });
    const sandboxPolicy = { type: 'workspaceWrite', writableRoots: ['/a', '/b'] };
    service.updateSettings({ sandboxPolicy, sandbox: 'read-only' });
    assert.equal((await service.compact()).outcome, 'completed');
    assert.deepEqual(dispatched.find(call => call.method === 'thread/settings/update').params,
      { threadId: THREAD_ID, cwd: '/tmp/codex-peer', sandboxPolicy });
    assert.equal(service.settingsMatchesEffective({ sandboxPolicy: { type: 'workspaceWrite' } }), true);
    for (const writableRoots of [['/b', '/a'], ['/a'], []]) {
      assert.equal(service.settingsMatchesEffective({ sandboxPolicy: { ...sandboxPolicy, writableRoots } }), false);
    }
    assert.equal((await service.compact()).outcome, 'completed');
    assert.equal(dispatched.filter(call => call.method === 'thread/settings/update').length, 1);
  } finally { await service.resetRuntime(); }
});

test('compact waits for the effective settings notification before starting', async () => {
  const { service, dispatchCounts, dispatched } = makeService({ scenario: 'early-notification' });
  try {
    await service.ensureRuntime();
    const send = await service.send({ input: [{ type: 'text', text: 'seed turn' }], clientMessageId: 'cm-1' });
    assert.equal(send.outcome, 'completed');
    const threadId = service.rootThreadId;

    service.updateSettings({ model: 'gpt-6.1-sol', effort: 'high' });
    const compactResult = await service.compact({ threadId });
    assert.equal(compactResult.outcome, 'completed', 'compact completed after settings applied');
    assert.equal(dispatchCounts.get('thread/settings/update'), 1, 'settings applied first');
    assert.equal(dispatchCounts.get('thread/compact/start'), 1, 'compact started after the gate');
    const settingsRequest = dispatched.find((request) => request.method === 'thread/settings/update');
    assert.equal(settingsRequest.params.threadId, threadId);
    assert.equal(settingsRequest.params.revision, undefined, 'internal revision never crosses the protocol');
  } finally {
    await service.resetRuntime();
  }
});

test('compact applies and confirms an explicitly cleared service tier', async () => {
  const { service, getClient, dispatchCounts, dispatched } = makeService();
  try {
    await service.preconnect({ threadId: THREAD_ID });
    getClient().emit('notification', { method: 'thread/settings/updated', params: {
      threadId: THREAD_ID, threadSettings: { ...service.effectiveSettings, serviceTier: 'fast' },
    } });
    service.updateSettings({ serviceTier: null });
    assert.equal((await service.compact()).outcome, 'completed');
    assert.equal(dispatchCounts.get('thread/settings/update'), 1,
      'compaction must use the tier selected after the preceding Fast turn');
    assert.equal(dispatched.find(call => call.method === 'thread/settings/update').params.serviceTier, null);
    assert.equal(service.effectiveSettings.serviceTier, 'default');
  } finally { await service.resetRuntime(); }
});

test('a resumed null service tier remains a confirmed setting rather than an unknown value', async () => {
  const { service, getClient, dispatchCounts } = makeService();
  try {
    await service.ensureRuntime();
    const client = getClient();
    const request = client.request.bind(client);
    client.request = async (method, params, options) => {
      const result = await request(method, params, options);
      if (method === 'thread/resume') {
        result.serviceTier = null;
        delete result.thread.serviceTier;
      }
      return result;
    };
    const operation = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID,
      settings: { serviceTier: null } });
    assert.equal((await operation.promise).outcome, 'completed');
    assert.equal(service.effectiveSettings.serviceTier, null);
    assert.equal(dispatchCounts.get('thread/settings/update') ?? 0, 0);
  } finally { await service.resetRuntime(); }
});

test('compact recognizes native Fast and standard tier normalization without rewriting its frozen settings', async () => {
  for (const [requested, effective] of [['fast', 'priority'], [null, 'default']]) {
    const { service, getClient, dispatchCounts } = makeService({ serviceOpts: { stopBudgetMs: 40 } });
    try {
      await service.preconnect({ threadId: THREAD_ID });
      getClient().emit('notification', { method: 'thread/settings/updated', params: {
        threadId: THREAD_ID, threadSettings: { ...service.effectiveSettings, serviceTier: effective },
      } });
      const operation = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID,
        settings: { serviceTier: requested } });
      assert.equal((await operation.promise).outcome, 'completed');
      assert.equal(dispatchCounts.get('thread/settings/update') ?? 0, 0);
      assert.equal(operation.frozenSettings.serviceTier, requested);
      assert.equal(service.settingsMatchesEffective({ serviceTier: 'flex' }), false);
    } finally { await service.resetRuntime(); }
  }
});

test('compact accepts the native built-in collaboration instructions requested with null', async () => {
  const { service, getClient, dispatchCounts } = makeService({ serviceOpts: { stopBudgetMs: 40 } });
  try {
    await service.send({ input: [{ type: 'text', text: 'seed settings' }] });
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => {
      if (method !== 'thread/settings/update') return request(method, params, options);
      queueMicrotask(() => client.emit('notification', { method: 'thread/settings/updated', params: {
        threadId: params.threadId, threadSettings: { ...params, collaborationMode: {
          ...params.collaborationMode, settings: { ...params.collaborationMode.settings,
            developer_instructions: 'Built-in instructions selected by the native mode preset' },
        } },
      } }));
      return Promise.resolve({});
    };
    service.updateSettings({ model: 'gpt-6.1-sol', effort: 'high', collaborationMode: {
      mode: 'default', settings: { model: 'gpt-6.1-sol', reasoning_effort: 'high', developer_instructions: null },
    } });
    const result = await service.compact();
    assert.equal(result.outcome, 'completed');
    assert.equal(dispatchCounts.get('thread/compact/start'), 1);
    assert.equal(service.state, 'ready');
  } finally { await service.resetRuntime(); }
});

test('a first compact restores the root settings without preconnect or bindThread', async () => {
  const { service, dispatchCounts } = makeService({ serviceOpts: { stopBudgetMs: 40 } });
  try {
    const operation = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID });
    assert.equal((await operation.promise).outcome, 'completed');
    assert.equal(dispatchCounts.get('thread/compact/start'), 1);
    assert.equal(service.rootThreadId, THREAD_ID);
    assert.equal(service.effectiveSettings.model, 'test-model');
  } finally { await service.resetRuntime(); }
});

test('compact freezes desired policies together with its per-operation working directory', async () => {
  const { service, dispatched } = makeService({ serviceOpts: { stopBudgetMs: 40 } });
  try {
    service.updateSettings({ approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'read-only',
      collaborationMode: { mode: 'plan', settings: { model: '', reasoning_effort: null, developer_instructions: null } } });
    const operation = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID,
      settings: { cwd: '/selected', cwdExplicit: true, model: 'selected-model', effort: 'max' } });
    service.updateSettings({ approvalPolicy: 'never', sandbox: 'danger-full-access' });
    assert.equal((await operation.promise).outcome, 'completed');
    const request = dispatched.find(entry => entry.method === 'thread/settings/update').params;
    assert.equal(request.cwd, '/selected');
    assert.equal(request.approvalPolicy, 'on-request');
    assert.equal(request.approvalsReviewer, 'user');
    assert.equal(request.sandboxPolicy.type, 'readOnly');
    assert.equal(request.collaborationMode.mode, 'plan');
    assert.equal(request.collaborationMode.settings.model, 'selected-model');
    assert.equal(request.collaborationMode.settings.reasoning_effort, 'max');
    assert.equal(operation.frozenSettings.approvalPolicy, 'on-request');
  } finally { await service.resetRuntime(); }
});

test('unconfirmed compact settings fail visibly before retiring the runtime rather than becoming cancelled', async () => {
  const { service, getClient, events, dispatchCounts } = makeService({ serviceOpts: { stopBudgetMs: 40 } });
  try {
    await service.send({ input: [{ type: 'text', text: 'seed settings' }] });
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => method === 'thread/settings/update'
      ? Promise.resolve({}) : request(method, params, options);
    service.updateSettings({ model: 'another-model' });
    const result = await service.compact();
    assert.equal(result.outcome, 'failed');
    assert.match(result.error, /settings.*take effect/i);
    assert.equal(eventsOf(events, 'operationDone').at(-1).payload.outcome, 'failed');
    assert.equal(dispatchCounts.get('thread/compact/start') ?? 0, 0);
    assert.equal(service.state, 'stopped');
    assert.equal((await service.send({ input: [{ type: 'text', text: 'send after failed compact' }] })).outcome, 'completed');
    assert.equal(service.runtimeGeneration, 2);
  } finally { await service.resetRuntime(); }
});

test('a cancelled settings wait cannot retire the subsequent send', async () => {
  const { service, getClient, getPeer, dispatchCounts } = makeService({
    scenario: 'never-respond', serviceOpts: { stopBudgetMs: 80 },
  });
  try {
    await service.preconnect({ threadId: THREAD_ID });
    const client = getClient();
    const request = client.request.bind(client);
    let settingsWritten = false;
    client.request = (method, params, options) => {
      if (method !== 'thread/settings/update') return request(method, params, options);
      settingsWritten = true;
      return Promise.resolve({});
    };
    service.updateSettings({ model: 'selected-model' });
    const compact = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID });
    await waitFor(() => settingsWritten);
    service.stopOperation(compact.clientOperationId);
    assert.equal((await compact.promise).outcome, 'cancelled');
    const send = service.enqueueOperation({ kind: 'send', threadId: THREAD_ID,
      markerPayload: { input: [{ type: 'text', text: 'continue after stop' }] } });
    await waitFor(() => send.nativeTurnId);
    await new Promise(resolve => setTimeout(resolve, 160));
    assert.equal(send.settled, false, 'the old control no longer owns the new turn');
    assert.equal(service.state, 'ready');
    assert.equal(service.runtimeGeneration, 1);
    assert.equal(dispatchCounts.get('thread/compact/start') ?? 0, 0);
    const peer = getPeer();
    for (const id of peer.pendingAcks.keys()) peer.ackPending(id, { turn: { id: send.nativeTurnId } });
    peer.notify({ method: 'turn/completed', params: { threadId: THREAD_ID,
      turn: { id: send.nativeTurnId, status: 'completed' } } });
    assert.equal((await send.promise).outcome, 'completed');
  } finally { await service.resetRuntime(); }
});

test('a cancelled settings RPC cannot clear the later compaction confirmation gate', async () => {
  const { service, getClient, dispatchCounts } = makeService({ serviceOpts: { stopBudgetMs: 200 } });
  let rejectFirst;
  try {
    await service.preconnect({ threadId: THREAD_ID });
    const client = getClient();
    const request = client.request.bind(client);
    let calls = 0;
    let nextSettings;
    client.request = (method, params, options) => {
      if (method !== 'thread/settings/update') return request(method, params, options);
      calls += 1;
      if (calls === 1) return new Promise((_resolve, reject) => { rejectFirst = reject; });
      nextSettings = params;
      return Promise.resolve({});
    };
    service.updateSettings({ model: 'first-model' });
    const first = service.enqueueOperation({ kind: 'compact', threadId: THREAD_ID });
    await waitFor(() => calls === 1);
    service.stopOperation(first.clientOperationId);
    assert.equal((await first.promise).outcome, 'cancelled');
    service.updateSettings({ model: 'next-model' });
    const next = service.compact({ threadId: THREAD_ID });
    await waitFor(() => calls === 2);
    rejectFirst(new ClassifiedError('RPC_TIMEOUT', 'the cancelled settings request timed out', {
      phase: 'writtenUnconfirmed',
    }));
    await new Promise(resolve => setImmediate(resolve));
    client.emit('notification', { method: 'thread/settings/updated', params: {
      threadId: THREAD_ID, threadSettings: nextSettings,
    } });
    assert.equal((await next).outcome, 'completed');
    assert.equal(service.runtimeGeneration, 1);
    assert.equal(dispatchCounts.get('thread/compact/start'), 1);
  } finally {
    rejectFirst?.(new Error('fixture cleanup'));
    await service.resetRuntime();
  }
});

test('manual compact without a loaded thread is rejected before dispatch', async () => {
  const { service, dispatchCounts } = makeService({ scenario: 'early-notification' });
  try {
    await assert.rejects(
      service.compact(),
      (error) => error?.code === 'NO_THREAD',
    );
    assert.equal(dispatchCounts.get('thread/start') ?? 0, 0);
    assert.equal(dispatchCounts.get('thread/compact/start') ?? 0, 0);
  } finally {
    await service.resetRuntime();
  }
});

test('duplicate pending compaction requests share one native operation', async () => {
  const { service, dispatchCounts } = makeService({ scenario: 'early-notification' });
  try {
    const seeded = await service.send({ input: [{ type: 'text', text: 'seed' }], clientMessageId: 'cm-seed' });
    assert.equal(seeded.outcome, 'completed');
    const threadId = service.rootThreadId;
    const first = service.compact({ threadId });
    const second = service.compact({ threadId });
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult, secondResult, 'both callers observe the same operation result');
    assert.equal(dispatchCounts.get('thread/compact/start'), 1);
  } finally {
    await service.resetRuntime();
  }
});

test('queued compact can be cancelled before its native RPC is written', async () => {
  const { service, dispatchCounts, events } = makeService({ scenario: 'reverse-approval' });
  try {
    await service.ensureRuntime();
    const first = service.send({ input: [{ type: 'text', text: 'active' }], clientMessageId: 'cm-active' });
    await waitFor(() => service.busy && service.rootThreadId, 3000, 'active turn');
    const threadId = service.rootThreadId;
    const compact = service.compact({ threadId });
    const cancellation = service.cancelPendingOperation('compact', threadId);
    assert.equal(cancellation.reason, 'cancelled-locally');
    assert.equal((await compact).outcome, 'cancelled');
    const interaction = eventsOf(events, 'interactionRequested')[0];
    assert.ok(interaction, 'active turn is waiting for an interaction');
    service.respondInteraction(interaction.payload.rpcId, { decision: 'accept' });
    await first;
    assert.equal(dispatchCounts.get('thread/compact/start') ?? 0, 0);
  } finally {
    await service.resetRuntime();
  }
});

test('manual compact exposes the native contextCompaction item before terminal', async () => {
  const markers = [];
  const { service, events } = makeService({
    scenario: 'early-notification',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) },
  });
  try {
    await service.send({ input: [{ type: 'text', text: 'seed compact' }], clientMessageId: 'cm-seed' });
    const result = await service.compact({ threadId: service.rootThreadId });
    assert.equal(result.outcome, 'completed');
    const compactItems = markers.filter((marker) => String(marker).includes('isCompactSummary'));
    const compactItem = compactItems.at(-1);
    assert.ok(compactItem, 'compact item is rendered as a native summary marker');
    assert.match(compactItem, /manual compact summary/);
    assert.match(compactItems[0], /inProgress/);
    assert.equal(JSON.parse(compactItems[0].slice('[MESSAGE] '.length)).uuid,
      JSON.parse(compactItem.slice('[MESSAGE] '.length)).uuid);
    assert.equal(eventsOf(events, 'operationDone').at(-1).payload.kind, 'compact');
    assert.equal(service.itemSnapshots.size, 0, 'a turnId-less compact snapshot is removed at settlement');
  } finally {
    await service.resetRuntime();
  }
});

test('automatic context compaction keeps the enclosing send operation active', async () => {
  const markers = [];
  const { service, events, getClient } = makeService({
    scenario: 'reverse-approval',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) },
  });
  try {
    const send = service.send({
      input: [{ type: 'text', text: 'auto compact while waiting' }],
      clientMessageId: 'cm-auto-compact',
    });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'approval request');
    getClient().emit('notification', {
      method: 'item/completed',
      params: {
        threadId: service.rootThreadId,
        turnId: 'turn-test-0001',
        item: { id: 'auto-compact-1', type: 'contextCompaction', text: 'automatic summary' },
      },
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
    const summary = markers.find((marker) => String(marker).includes('automatic summary'));
    assert.ok(summary, 'automatic compact summary is emitted');
    assert.match(summary, /"trigger":"auto"/);
    assert.equal(service.busy, true, 'automatic compaction does not release the send FIFO');
    const interaction = eventsOf(events, 'interactionRequested')[0];
    service.respondInteraction(interaction.payload.rpcId, { decision: 'accept' });
    assert.equal((await send).outcome, 'completed');
  } finally {
    await service.resetRuntime();
  }
});

test('summaryless thread/compacted emits a completed native boundary without finishing the enclosing send', async () => {
  const markers = [];
  const { service, events, getClient } = makeService({ scenario: 'reverse-approval',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) } });
  try {
    const send = service.send({ input: [{ type: 'text', text: 'compact automatically' }], clientMessageId: 'cm-empty-compact' });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'approval request');
    getClient().emit('notification', { method: 'thread/compacted',
      params: { threadId: service.rootThreadId, turnId: 'turn-test-0001' } });
    const summary = markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length))).find(message => message.isCompactSummary);
    assert.equal(summary?.summarizeMetadata?.status, 'completed');
    assert.equal(summary?.summarizeMetadata?.native, true);
    assert.equal(service.busy, true);
    const interaction = eventsOf(events, 'interactionRequested')[0];
    service.respondInteraction(interaction.payload.rpcId, { decision: 'accept' });
    await send;
  } finally { await service.resetRuntime(); }
});

test('a compact item announced before its turn binds still closes when that turn fails', async () => {
  const markers = [];
  const { service } = makeService({
    scenario: 'compact-null-turn-fails',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) },
  });
  try {
    const result = await service.compact({ threadId: 'th-test-root-0001' });
    assert.equal(result.outcome, 'failed');
    const compactMessages = markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemId === 'compact-null-failed-item');
    assert.ok(compactMessages.length >= 2, 'started and terminal compact snapshots are both emitted');
    assert.equal(compactMessages.at(-1).codexAuthoritative, true);
    assert.equal(compactMessages.at(-1).summarizeMetadata.status, 'failed');
    assert.equal(service.itemSnapshots.size, 0);
  } finally {
    await service.resetRuntime();
  }
});

test('a legacy empty content snapshot cannot mask the subsequent native text deltas', async () => {
  const markers = [];
  const { service, events } = makeService({ scenario: 'streaming-before-terminal',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) } });
  try {
    const send = service.send({ input: [{ type: 'text', text: 'show live text' }], clientMessageId: 'cm-live-text' });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'terminal gate');
    assert.equal(service.busy, true);
    await waitFor(() => markers.some(marker => String(marker).includes('first and second')),
      1500, 'coalesced live text');
    const emptyReasoning = () => markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemId === 'empty-reasoning');
    assert.equal(emptyReasoning().length, 1);
    assert.equal(emptyReasoning()[0].message.content[0].status, 'inProgress');
    const interaction = eventsOf(events, 'interactionRequested')[0];
    service.respondInteraction(interaction.payload.rpcId, { decision: 'accept' });
    await send;
    assert.ok(markers.some(marker => String(marker).includes('first and second; complete')));
    assert.equal(emptyReasoning().length, 2);
    assert.equal(emptyReasoning()[1].message.content[0].status, 'completed');
    assert.equal(emptyReasoning()[1].uuid, emptyReasoning()[0].uuid);
  } finally { await service.resetRuntime(); }
});

test('legacy itemType compaction and its deprecated completion share one boundary identity', async () => {
  const markers = [];
  const { service, events, getClient } = makeService({ scenario: 'reverse-approval',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) } });
  try {
    const send = service.send({ input: [{ type: 'text', text: 'legacy compact' }], clientMessageId: 'cm-legacy-compact' });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'terminal gate');
    getClient().emit('notification', { method: 'item/started', params: { threadId: service.rootThreadId,
      turnId: 'turn-test-0001', item: { id: 'legacy-compact', itemType: 'contextCompaction' } } });
    getClient().emit('notification', { method: 'thread/compacted', params: {
      threadId: service.rootThreadId, turnId: 'turn-test-0001' } });
    const boundaries = markers.filter(marker => String(marker).startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length))).filter(message => message.isCompactSummary);
    assert.equal(boundaries.length, 2);
    assert.equal(boundaries[0].uuid, boundaries[1].uuid);
    assert.equal(boundaries[1].summarizeMetadata.status, 'completed');
    const interaction = eventsOf(events, 'interactionRequested')[0];
    service.respondInteraction(interaction.payload.rpcId, { decision: 'accept' });
    await send;
  } finally { await service.resetRuntime(); }
});

test('send carries the frozen settings snapshot from enqueue time', async () => {
  const { service } = makeService({ scenario: 'early-notification' });
  try {
    await service.ensureRuntime();
    const frozen = { model: 'model-at-enqueue', effort: 'medium' };
    const op = service.enqueueOperation({
      kind: 'send', threadId: null, clientMessageId: 'cm-1', settings: frozen,
    });
    // Mutate desired afterwards; the frozen snapshot must not change.
    service.updateSettings({ model: 'model-changed-later' });
    assert.equal(op.frozenSettings.model, 'model-at-enqueue');
    await op.promise;
  } finally {
    await service.resetRuntime();
  }
});

// ---------------------------------------------------------------------------
// Child events do not fake parent identity (5.2 contract, verified early)
// ---------------------------------------------------------------------------

test('child thread events carry real identity without a parent operation', async () => {
  const { service, events } = makeService({ scenario: 'reverse-approval' });
  try {
    await service.ensureRuntime();
    const send = service.send({ input: [{ type: 'text', text: 'parent turn' }], clientMessageId: 'cm-1' });
    await waitFor(() => service.busy, 3000, 'parent turn active');

    // Simulate a child thread notification arriving on the same connection.
    service.client.emit('notification', {
      method: 'turn/completed',
      params: {
        threadId: 'th-test-child-9999',
        turn: { id: 'turn-child-1', status: 'completed', error: null },
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    const childTerminal = eventsOf(events, 'orphanTurnTerminal');
    assert.equal(childTerminal.length, 1, 'unknown child terminal surfaced as orphan, not parent done');
    assert.equal(childTerminal[0].threadId, 'th-test-child-9999');
    assert.equal(childTerminal[0].clientOperationId, null, 'no fabricated parent operation id');
    assert.equal(service.busy, true, 'parent FIFO untouched by the child terminal');

    // Reply to the parent approval through the typed pass-through.
    const interaction = eventsOf(events, 'interactionRequested')[0];
    assert.ok(interaction, 'approval surfaced as an interaction request');
    service.respondInteraction(interaction.payload.rpcId, { decision: 'accept' });
    const result = await send;
    assert.equal(result.outcome, 'completed');
  } finally {
    await service.resetRuntime();
  }
});

test('interaction ancestry verifies native ids and accepts a grandchild only through its actual root', async () => {
  for (const ancestry of ['valid', 'mismatched-id', 'cycle', 'foreign-root']) {
    const { service, getPeer, getClient, events } = makeService();
    try {
      await service.send({ input: [{ type: 'text', text: 'bind root' }] });
      const root = service.rootThreadId;
      const peer = getPeer();
      peer.scenario = { ...peer.scenario, async onThreadRead(params, ctx) {
        const parentThreadId = ancestry === 'cycle' ? params.threadId
          : ancestry === 'foreign-root' ? params.threadId === 'grandchild' ? 'other-root' : null
            : params.threadId === 'parent' ? root : 'parent';
        ctx.reply(ctx.currentId, { thread: { id: ancestry === 'mismatched-id' ? 'another-thread' : params.threadId,
          parentThreadId } });
      } };
      let answered = false;
      let reply;
      getClient().child.stdin.on('data', chunk => {
        for (const line of chunk.toString().trim().split('\n')) {
          const frame = JSON.parse(line);
          if (frame.id === 42 && (frame.result !== undefined || frame.error !== undefined)) reply = frame;
        }
      });
      const response = peer.waitServerResponse(42);
      response.then(() => { answered = true; });
      peer.serverRequest(42, 'item/tool/requestUserInput', { threadId: 'grandchild', turnId: 'child-turn',
        questions: [{ id: 'answer', question: 'Choose' }] });
      await waitFor(() => answered || eventsOf(events, 'interactionRequested').length > 0);
      if (ancestry !== 'valid') {
        assert.equal(eventsOf(events, 'interactionRequested').length, 0);
        assert.equal(service.snapshot().threads.find(thread => thread.threadId === 'grandchild').relationVerified, false);
        await response;
        assert.equal(reply?.error?.code, -32002);
      } else {
        const request = eventsOf(events, 'interactionRequested')[0];
        assert.equal(request?.rootThreadId, root);
        assert.equal(request?.threadId, 'grandchild');
        assert.equal(service.respondInteraction(42, { answers: {} }), true);
        await response;
        assert.equal(service.snapshot().threads.find(thread => thread.threadId === 'parent').relationVerified, true);
      }
    } finally { await service.resetRuntime(); }
  }
});

test('child interaction survives parent terminal and root release clears its pending lease', async () => {
  const { service, events } = makeService({ scenario: 'child-interaction' });
  try {
    const pending = service.send({
      input: [{ type: 'text', text: 'parent waits for child' }],
      clientMessageId: 'cm-child-interaction',
    });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'child interaction');
    const request = eventsOf(events, 'interactionRequested')[0];
    assert.equal(request.threadId, 'th-test-child-0002');
    assert.equal(request.rootThreadId, 'th-test-root-0001');
    assert.equal((await pending).outcome, 'completed', 'parent terminal does not wait for child UI');
    assert.equal(service.pendingInteractions.size, 1, 'child request remains actionable');

    await service.releaseThread('th-test-root-0001');
    assert.equal(service.pendingInteractions.size, 0, 'root release clears child interaction');
  } finally {
    await service.resetRuntime();
  }
});

test('native approval responses are validated before crossing the protocol boundary', async () => {
  const { service, events, getClient } = makeService({ scenario: 'reverse-approval' });
  try {
    const pending = service.send({
      input: [{ type: 'text', text: 'validate approval' }],
      clientMessageId: 'cm-validate',
    });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'approval request');
    const request = eventsOf(events, 'interactionRequested')[0];
    assert.equal(service.respondInteraction(request.payload.rpcId, { decision: 'grant-everything' }), false);
    assert.equal(getClient().serverRequests.has(request.payload.rpcId), true,
      'local validation must leave the native request available for one corrected answer');
    assert.equal(service.respondInteraction(request.payload.rpcId, { decision: 'accept' }), true);
    assert.equal(service.respondInteraction(request.payload.rpcId, { decision: 'accept' }), false);
    assert.equal((await pending).outcome, 'completed');
  } finally {
    await service.resetRuntime();
  }
});

test('MCP elicitation validates action/content and remains on the interaction bypass', async () => {
  const { service, events, getClient } = makeService({ scenario: 'mcp-elicitation' });
  try {
    const pending = service.send({
      input: [{ type: 'text', text: 'mcp form' }],
      clientMessageId: 'cm-mcp-form',
    });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'MCP elicitation');
    const request = eventsOf(events, 'interactionRequested')[0];
    assert.equal(service.respondInteraction(request.payload.rpcId, {
      action: 'decline',
      content: { value: 'must be rejected' },
    }), false);
    assert.equal(getClient().serverRequests.has(request.payload.rpcId), true,
      'a malformed local answer must not resolve the native elicitation');
    assert.equal(service.respondInteraction(request.payload.rpcId, {
      action: 'accept',
      content: { value: 'accepted' },
      _meta: { source: 'fixture' },
    }), true);
    assert.equal((await pending).outcome, 'completed');
  } finally {
    await service.resetRuntime();
  }
});

// ---------------------------------------------------------------------------
// 7.3 / 7.4 / 11.4 native item identity and read-only catalog/history
// ---------------------------------------------------------------------------

test('native plan deltas are replaced by the authoritative item and file changes retain paths', async () => {
  const markers = [];
  const { service, events } = makeService({
    scenario: 'native-items',
    serviceOpts: { emitMarker: (_operation, event) => markers.push(event) },
  });
  try {
    const result = await service.send({
      input: [{ type: 'text', text: 'show native items' }],
      clientMessageId: 'cm-native-items',
    });
    assert.equal(result.outcome, 'completed');
    const plans = eventsOf(events, 'planUpdated');
    assert.equal(plans.length, 2, 'delta and authoritative plan each update once');
    assert.equal(plans.at(-1).payload.item.text, 'authoritative plan');
    assert.equal(plans.at(-1).payload.authoritative, true);
    const fileEvent = eventsOf(events, 'fileChangeUpdated')[0];
    assert.equal(fileEvent.payload.item.changes['src/new.ts'].kind, 'add');
    assert.equal(fileEvent.payload.item.changes['src/old.ts'].newPath, 'src/renamed.ts');
    const fileMarker = markers.find((marker) => String(marker).includes('file_change'));
    assert.ok(fileMarker, 'fileChange emits a visible marker');
    assert.match(fileMarker, /src\/new\.ts/);
    const genericMarker = markers.find((marker) => String(marker).includes('webSearch'));
    assert.ok(genericMarker, 'generic visible items preserve their native type');
  } finally {
    await service.resetRuntime();
  }
});

test('file approval carries the same native item multi-file preview to the UI', async () => {
  const { service, events } = makeService({ scenario: 'file-approval-with-item' });
  try {
    const pending = service.send({
      input: [{ type: 'text', text: 'approve a patch' }],
      clientMessageId: 'cm-file-approval',
    });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'file approval');
    const request = eventsOf(events, 'interactionRequested')[0];
    assert.equal(request.payload.method, 'item/fileChange/requestApproval');
    assert.deepEqual(
      request.payload.params.proposedChanges.map((change) => ({ path: change.path, kind: change.kind })),
      [
        { path: 'src/added.ts', kind: 'add' },
        { path: 'src/removed.ts', kind: 'delete' },
        { path: 'src/changed.ts', kind: 'update' },
      ],
    );
    assert.equal(service.respondInteraction(request.payload.rpcId, { decision: 'decline' }), true);
    assert.equal((await pending).outcome, 'completed');
  } finally {
    await service.resetRuntime();
  }
});

test('missing file preview performs a bounded native read and remains deny-only', async () => {
  const { service, events, dispatchCounts } = makeService({ scenario: 'file-approval-missing-item' });
  try {
    const pending = service.send({
      input: [{ type: 'text', text: 'missing patch preview' }],
      clientMessageId: 'cm-file-missing',
    });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1, 3000, 'missing file preview');
    const request = eventsOf(events, 'interactionRequested')[0];
    assert.equal(dispatchCounts.get('thread/items/list'), 1, 'native item read attempted once');
    assert.equal(request.payload.params.proposedChanges, undefined);
    assert.equal(service.respondInteraction(request.payload.rpcId, { decision: 'decline' }), true);
    assert.equal((await pending).outcome, 'completed');
  } finally {
    await service.resetRuntime();
  }
});

test('a file approval resolved during preview hydration never reopens in the browser', async () => {
  const { service, getPeer, getClient, events } = makeService({ scenario: 'reverse-approval' });
  let finishPreview;
  try {
    const send = service.send({ input: [] });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1);
    const client = getClient();
    const request = client.request.bind(client);
    client.request = (method, params, options) => method === 'thread/items/list'
      ? new Promise((resolve) => { finishPreview = resolve; }) : request(method, params, options);
    getPeer().serverRequest('cancelled-preview', 'item/fileChange/requestApproval', {
      threadId: service.rootThreadId, turnId: 'turn-test-0001', itemId: 'missing-file',
    });
    await waitFor(() => finishPreview);
    getPeer().notify({ method: 'serverRequest/resolved', params: { requestId: 'cancelled-preview',
      threadId: service.rootThreadId, turnId: 'turn-test-0001' } });
    finishPreview({ data: [], nextCursor: null });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(eventsOf(events, 'interactionRequested').length, 1);
    assert.equal(service.pendingInteractions.has('cancelled-preview'), false);
    assert.equal(client.serverRequests.has('cancelled-preview'), false);
    service.respondInteraction(eventsOf(events, 'interactionRequested')[0].payload.rpcId, { decision: 'accept' });
    await send;
  } finally { finishPreview?.({ data: [], nextCursor: null }); await service.resetRuntime(); }
});

test('an interrupted turn closes unfinished tool cards and drops only its cached snapshots', async () => {
  const markers = [];
  const { service, events, getPeer } = makeService({ scenario: 'reverse-approval',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    const send = service.send({ input: [] });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1);
    for (const [id, type] of [['running-cmd', 'commandExecution'], ['running-mcp', 'mcpToolCall'], ['running-edit', 'fileChange'],
      ['running-dynamic', 'dynamicToolCall'], ['running-spawn', 'collabAgentToolCall'], ['running-web', 'webSearch'],
      ['running-image', 'imageGeneration']]) {
      getPeer().notify({ method: 'item/started', params: { threadId: service.rootThreadId,
        turnId: 'turn-test-0001', item: { id, type, command: 'npm test', status: type === 'imageGeneration' ? 'in_progress' : 'inProgress', changes: [],
          tool: type === 'collabAgentToolCall' ? 'spawnAgent' : 'inspect', arguments: {}, receiverThreadIds: ['child-fixture'] } } });
    }
    getPeer().notify({ method: 'item/started', params: { threadId: 'child-fixture', turnId: 'child-turn',
      item: { id: 'child-running', type: 'fileChange', status: 'inProgress', changes: [] } } });
    getPeer().notify({ method: 'turn/completed', params: { threadId: service.rootThreadId,
      turn: { id: 'turn-test-0001', status: 'interrupted' } } });
    assert.equal((await send).outcome, 'interrupted');
    const messages = markers.filter((marker) => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map((marker) => JSON.parse(marker.slice('[MESSAGE] '.length)));
    for (const id of ['running-cmd', 'running-mcp', 'running-dynamic', 'running-spawn', 'running-web', 'running-image']) {
      assert.ok(messages.some((message) => message.codexItemId === id), `${id} starts visibly`);
      const results = messages.filter((message) => message.codexItemId === `${id}:result`);
      assert.equal(results.length, 1);
      assert.equal(results[0].message.content[0].is_error, true);
    }
    assert.equal(messages.filter((message) => message.codexItemId === 'running-edit').at(-1).message.content[0].input.status, 'interrupted');
    assert.equal([...service.itemSnapshots.values()].some((item) => item.threadId === service.rootThreadId), false);
    assert.equal(service.itemSnapshots.get('child-fixture:child-turn:child-running').status, 'inProgress');
  } finally { await service.resetRuntime(); }
});

test('turn/aborted settles the bound operation instead of stalling the FIFO queue', async () => {
  const { service, events, getClient, getPeer } = makeService({ scenario: 'never-respond' });
  try {
    const send = service.send({ input: [{ type: 'text', text: 'abort me' }] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const operation = [...service.operations.values()][0];
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: operation.nativeTurnId } });
    getClient().emit('notification', { method: 'turn/aborted', params: {
      threadId: operation.threadId, turn: { id: operation.nativeTurnId } } });
    // No turn/completed follows: the abort alone must end the operation.
    assert.equal((await send).outcome, 'interrupted');
    assert.equal(operation.settled, true);
    assert.equal(service.busy, false);
    assert.equal(service.threads.get(operation.threadId)?.state, 'idle');
    assert.equal(eventsOf(events, 'turnAborted').length, 1);
    assert.equal(eventsOf(events, 'operationDone').length, 1);

    // A late turn/completed for the aborted turn must not resurrect settled work.
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: operation.threadId, turn: { id: operation.nativeTurnId, status: 'completed' } } });
    assert.equal(eventsOf(events, 'orphanTurnTerminal').length, 1);
    assert.equal(eventsOf(events, 'operationDone').length, 1);

    // The released FIFO head lets the next operation dispatch immediately.
    const next = service.send({ input: [{ type: 'text', text: 'after abort' }] });
    await waitFor(() => [...service.operations.values()][0]?.nativeTurnId);
    const successor = [...service.operations.values()][0];
    for (const id of getPeer().pendingAcks.keys()) getPeer().ackPending(id, { turn: { id: successor.nativeTurnId } });
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: successor.threadId, turn: { id: successor.nativeTurnId, status: 'completed' } } });
    assert.equal((await next).outcome, 'completed');
  } finally { await service.resetRuntime(); }
});

test('read-only native catalog and history calls bypass the operation FIFO', async () => {
  const { service, dispatchCounts } = makeService({ scenario: 'native-read-only' });
  try {
    const threads = await service.readOnly('thread/list', { cwd: '/tmp/codex-peer' });
    const models = await service.readOnly('model/list', {});
    const skills = await service.readOnly('skills/list', { cwd: '/tmp/codex-peer' });
    const mcp = await service.readOnly('mcpServerStatus/list', { threadId: 'th-test-root-0001' });
    assert.equal(threads.data[0].id, 'th-test-root-0001');
    assert.equal(models.data[0].id, 'test-model');
    assert.equal(skills.data[0].skills[0].name, 'test-skill');
    assert.equal(mcp.data[0].runtimeStatus, 'connected');
    assert.equal(service.busy, false);
    assert.equal(dispatchCounts.get('thread/list'), 1);
    assert.equal(dispatchCounts.get('model/list'), 1);
    await assert.rejects(service.readOnly('turn/start', {}), /unsupported Codex read-only method/);
  } finally {
    await service.resetRuntime();
  }
});
test('approval reason survives a request before item start and the final snapshot', async () => {
  const markers = [];
  const { service, events } = makeService({ scenario: 'reverse-approval',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    const send = service.send({ input: [{ type: 'text', text: 'reason fixture' }] });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1);
    const request = eventsOf(events, 'interactionRequested')[0];
    service.respondInteraction(request.payload.rpcId, { decision: 'accept' });
    await send;
    const commands = markers.filter((marker) => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map((marker) => JSON.parse(marker.slice('[MESSAGE] '.length)))
      .filter((message) => message.message?.content?.[0]?.name === 'bash');
    assert.ok(commands.length > 0);
    assert.equal(commands.at(-1).message.content[0].input.approvalReason, 'fixture approval');
  } finally { await service.resetRuntime(); }
});

test('summary-less compaction remains visible and becomes failed when its turn fails', async () => {
  const markers = [];
  const { service, events, getClient } = makeService({ scenario: 'reverse-approval',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    const send = service.send({ input: [{ type: 'text', text: 'compact fixture' }] });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1);
    getClient().emit('notification', { method: 'item/started', params: {
      threadId: service.rootThreadId, turnId: 'turn-test-0001', item: { id: 'cmp-empty', type: 'contextCompaction' } } });
    const boundary = markers.find((marker) => String(marker).includes('cmp-empty'));
    assert.match(boundary, /inProgress/);
    assert.equal(service.busy, true);
    getClient().emit('notification', { method: 'turn/completed', params: {
      threadId: service.rootThreadId, turn: { id: 'turn-test-0001', status: 'failed', error: { message: 'fixture failed' } } } });
    assert.equal((await send).outcome, 'failed');
    const final = markers.filter((marker) => String(marker).includes('cmp-empty')).at(-1);
    assert.match(final, /"status":"failed"/);
    assert.equal(JSON.parse(final.slice('[MESSAGE] '.length)).uuid, JSON.parse(boundary.slice('[MESSAGE] '.length)).uuid);
  } finally { await service.resetRuntime(); }
});
test('native error notices preserve their complete reason without ending or resending the turn', async () => {
  const { service, events, getPeer, dispatchCounts } = makeService({ scenario: 'reverse-approval' });
  let settled = false;
  try {
    const send = service.send({ input: [] }).then(result => { settled = true; return result; });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1);
    const message = 'Upstream retry reason: ' + 'a'.repeat(250) + ' complete suffix';
    for (const willRetry of [true, false]) {
      getPeer().notify({ method: 'error', params: { threadId: service.rootThreadId, turnId: 'turn-test-0001',
        error: { message }, willRetry } });
    }
    await waitFor(() => eventsOf(events, 'nativeWarning').length === 2);
    assert.deepEqual(eventsOf(events, 'nativeWarning').map(event => event.payload), [
      { message, willRetry: true }, { message, willRetry: false },
    ]);
    assert.equal(settled, false);
    assert.equal(dispatchCounts.get('turn/start'), 1);
    service.respondInteraction(eventsOf(events, 'interactionRequested')[0].payload.rpcId, { decision: 'accept' });
    assert.equal((await send).outcome, 'completed');
  } finally { await service.resetRuntime(); }
});

test('deprecated compact notification does not duplicate the current canonical boundary', async () => {
  const markers = [];
  const { service, events, getClient } = makeService({ scenario: 'reverse-approval',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    const send = service.send({ input: [{ type: 'text', text: 'duplicate compact fixture' }] });
    await waitFor(() => eventsOf(events, 'interactionRequested').length === 1);
    getClient().emit('notification', { method: 'item/completed', params: {
      threadId: service.rootThreadId, turnId: 'turn-test-0001', item: { id: 'canonical', type: 'contextCompaction' } } });
    getClient().emit('notification', { method: 'thread/compacted', params: {
      threadId: service.rootThreadId, turnId: 'turn-test-0001', summary: 'compatibility summary' } });
    const boundaries = markers.filter((marker) => String(marker).includes('isCompactSummary'));
    assert.equal(boundaries.length, 1);
    assert.match(boundaries[0], /canonical/);
    const request = eventsOf(events, 'interactionRequested')[0];
    service.respondInteraction(request.payload.rpcId, { decision: 'accept' });
    await send;
  } finally { await service.resetRuntime(); }
});

test('queue steering injects into the active turn and emits a terminal receipt', async () => {
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, events, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const peer = getPeer();
    const steers = interceptSteer(peer, (params, id) => peer.reply(id, { turnId: params.expectedTurnId }));
    const steered = await service.steerActiveTurn({
      threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      text: 'Use B',
      steerUuid: 'steer-attempt-1',
    });
    assert.deepEqual(steered, {
      steerUuid: 'steer-attempt-1',
      threadId: operation.threadId,
      turnId: operation.nativeTurnId,
    });
    assert.equal(steers.length, 1);
    assert.equal(steers[0].expectedTurnId, operation.nativeTurnId);
    assert.equal(steers[0].input[0].text, 'Use B');
    assert.equal(steers[0].clientUserMessageId, 'steer-attempt-1',
      'the attempt id must reach Codex so the persisted row carries it back');
    assert.equal((await readCodexSteerIds(operation.threadId)).has('steer-attempt-1'), false,
      'acceptance alone must not be recorded as delivery');
    assert.equal(eventsOf(events, 'steerResult').length, 0);

    peer.notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed' } } });
    await waitFor(() => eventsOf(events, 'steerResult').length === 1, 1000, 'steer receipt');
    assert.equal(eventsOf(events, 'steerResult')[0].payload.steerId, 'steer-attempt-1');
    assert.equal(eventsOf(events, 'steerResult')[0].payload.reason, 'delivery_unknown');
    assert.equal((await operation.promise).outcome, 'completed');
  } finally {
    await fixture.service.resetRuntime();
  }
});

test('a live steered row is badged before the history replay', async () => {
  // The live path must recognise the steered row too: otherwise it arrives
  // next to the optimistic bubble until the next replay stamps it.
  const markers = [];
  const fixture = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  try {
    const { service, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const peer = getPeer();
    interceptSteer(peer, (params, id) => peer.reply(id, { turnId: params.expectedTurnId }));
    await service.steerActiveTurn({
      threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      text: 'Use B',
      steerUuid: 'steer-live-1',
    });

    const partial = { id: 'partial-steer', type: 'userMessage', clientId: 'steer-live-1',
      content: [{ type: 'text', text: 'Use B' }] };
    peer.notify({ method: 'item/updated', params: { threadId: operation.threadId,
      turnId: operation.nativeTurnId, item: partial } });
    peer.notify({ method: 'item/completed', params: { threadId: operation.threadId, item: partial } });

    // Codex reports the steered row as a completed user item.
    peer.notify({ method: 'item/completed', params: { threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      item: { id: 'user-steered', type: 'userMessage', clientId: 'steer-live-1',
        content: [{ type: 'text', text: 'Use B' }] } } });
    await waitFor(() => markers.some((m) => String(m).includes('user-steered')), 1000, 'steered row');

    assert.equal(markers.some(m => String(m).includes('partial-steer')), false);
    const steered = markers.find((m) => String(m).includes('user-steered'));
    assert.match(String(steered), /"steered":true/, 'the live steered row must carry the badge');
    assert.match(String(steered), /"steerId":"steer-live-1"/,
      'the live steered row must carry the attempt id');

    // A normal row of the same turn stays untouched.
    peer.notify({ method: 'item/completed', params: { threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      item: { id: 'user-normal', type: 'userMessage', clientId: null,
        content: [{ type: 'text', text: 'original prompt' }] } } });
    await waitFor(() => markers.some((m) => String(m).includes('user-normal')), 1000, 'normal row');
    const normal = markers.find((m) => String(m).includes('user-normal'));
    assert.doesNotMatch(String(normal), /"steered":true/,
      'a normal row must not be badged');

    await service.stopOperation(operation.clientOperationId);
    await operation.promise;
  } finally {
    await fixture.service.resetRuntime();
  }
});

test('a native user row in the underscore naming settles the steer while its turn runs', async () => {
  // The projection and the history reader both recognise a userMessage item
  // under its user_message spelling, so the steer settlement must too: a
  // native row named that way is the same insertion proof. Without this the
  // folded receipt waits for the turn to end again (the same class of bug).
  const markers = [];
  const fixture = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_, marker) => markers.push(marker) } });
  try {
    const { service, events, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    interceptSteer(getPeer(), (params, id) => getPeer().reply(id, { turnId: params.expectedTurnId }));
    await service.steerActiveTurn({
      threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      text: 'Use B',
      steerUuid: 'steer-underscore',
    });
    assert.equal(eventsOf(events, 'steerResult').length, 0, 'no receipt before the row arrives');

    getPeer().notify({ method: 'item/completed', params: { threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      item: { id: 'user-underscore', itemType: 'user_message', client_id: 'steer-underscore',
        content: [{ type: 'text', text: 'Use B' }] } } });
    await waitFor(() => eventsOf(events, 'steerResult').length === 1, 1000, 'steer receipt');
    const row = markers.find(m => String(m).includes('user-underscore'));
    assert.match(String(row), /"steerId":"steer-underscore"/);
    assert.equal(eventsOf(events, 'steerResult')[0].payload.status, 'folded',
      'an underscore-named row read by the running turn must fold immediately');

    getPeer().notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed' } } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(eventsOf(events, 'steerResult').length, 1, 'turn end emits no duplicate receipt');
    await operation.promise;
  } finally {
    await fixture.service.resetRuntime();
  }
});

test('a native user row settles the steer while its turn is still running', async () => {
  // Regression: the folded receipt used to wait for the whole turn to end, so
  // a message already read into the running turn kept the queue row in
  // "Inserting into this turn…" (or, past the TTL, "Sent, not confirmed")
  // until the turn finished. A native user row is the insertion proof, so the
  // attempt must settle the moment the row arrives, not at turn end.
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, events, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    interceptSteer(getPeer(), (params, id) => getPeer().reply(id, { turnId: params.expectedTurnId }));
    await service.steerActiveTurn({
      threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      text: 'Use B',
      steerUuid: 'steer-mid-turn',
    });
    assert.equal(eventsOf(events, 'steerResult').length, 0, 'no receipt before the row arrives');

    // The row arrives while the turn is still running: this is the proof the
    // runtime read the message, so the folded receipt must be emitted now.
    getPeer().notify({ method: 'item/completed', params: { threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      item: { id: 'user-mid-turn', type: 'userMessage', clientId: 'steer-mid-turn',
        content: [{ type: 'text', text: 'Use B' }] } } });
    await waitFor(() => eventsOf(events, 'steerResult').length === 1, 1000, 'steer receipt');
    const receipt = eventsOf(events, 'steerResult')[0];
    assert.equal(receipt.payload.steerId, 'steer-mid-turn');
    assert.equal(receipt.payload.status, 'folded',
      'a row read by the running turn must fold immediately, without waiting for turn end');
    assert.equal(receipt.payload.atResult, false);

    // The later turn end must not emit a second receipt for the same attempt.
    getPeer().notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed' } } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(eventsOf(events, 'steerResult').length, 1, 'turn end emits no duplicate receipt');
    await operation.promise;
  } finally {
    await fixture.service.resetRuntime();
  }
});

test('queue steering refuses stale turn identities without sending turn/steer', async () => {
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const steers = interceptSteer(getPeer(), (params, id) => getPeer().reply(id, { turnId: params.expectedTurnId }));
    assert.equal(await service.steerActiveTurn({
      threadId: operation.threadId,
      turnId: 'turn-stale',
      text: 'Use B',
      steerUuid: 'steer-stale',
    }), null);
    for (const target of [{}, { threadId: operation.threadId }, { turnId: operation.nativeTurnId },
      { threadId: operation.threadId, turnId: operation.nativeTurnId, sessionId: 'other' }]) {
      assert.equal(await service.steerActiveTurn({ ...target, text: 'Use B', steerUuid: 'missing' }), null);
    }
    assert.equal(steers.length, 0);
    await service.stopOperation(operation.clientOperationId);
    await operation.promise;
  } finally {
    await fixture.service.resetRuntime();
  }
});

test('queue steering carries images into the native input', async () => {
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const steers = interceptSteer(getPeer(), (params, id) => getPeer().reply(id, { turnId: params.expectedTurnId }));
    const steered = await service.steerActiveTurn({
      threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      text: '',
      attachments: [{ path: 'C:/tmp/picture.png' }],
      steerUuid: 'steer-image-1',
    });
    assert.deepEqual(steers[0].input, [{ type: 'localImage', path: 'C:/tmp/picture.png' }]);
    assert.equal(steered.steerUuid, 'steer-image-1');
    await service.stopOperation(operation.clientOperationId);
    await operation.promise;
  } finally {
    await fixture.service.resetRuntime();
  }
});

test('an ack without a native row remains unconfirmed when its turn fails', async () => {
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, events, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    interceptSteer(getPeer(), (params, id) => getPeer().reply(id, { turnId: params.expectedTurnId }));
    await service.steerActiveTurn({
      threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      text: 'Use B',
      steerUuid: 'steer-failed-1',
    });
    getPeer().notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'failed' } } });
    await waitFor(() => eventsOf(events, 'steerResult').length === 1, 1000, 'steer receipt');
    const receipt = eventsOf(events, 'steerResult')[0];
    assert.equal(receipt.payload.steerId, 'steer-failed-1');
    assert.equal(receipt.payload.status, 'undelivered');
    await operation.promise;
  } finally {
    await fixture.service.resetRuntime();
  }
});

test('a reply naming a different turn keeps the attempt open for scoped proof', async () => {
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const steers = interceptSteer(getPeer(), (params, id) => getPeer().reply(id, { turnId: 'turn-someone-elses' }));
    await assert.rejects(service.steerActiveTurn({ threadId: operation.threadId,
      turnId: operation.nativeTurnId, text: 'Use B', steerUuid: 'steer-mismatch' }),
      { code: 'DELIVERY_UNCONFIRMED' });
    assert.equal(steers.length, 1);
    const key = `${operation.threadId}:${operation.nativeTurnId}`;
    assert.equal(service.activeSteers.get(key).length, 1);
    await service.stopOperation(operation.clientOperationId);
    await operation.promise;
  } finally { await fixture.service.resetRuntime(); }
});

test('a steer already read by the model is folded even when the turn later fails', async () => {
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, events, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    interceptSteer(getPeer(), (params, id) => getPeer().reply(id, { turnId: params.expectedTurnId }));
    await service.steerActiveTurn({ threadId: operation.threadId, turnId: operation.nativeTurnId,
      text: 'Use B', steerUuid: 'steer-read' });
    getPeer().notify({ method: 'item/completed', params: { threadId: operation.threadId,
      turnId: operation.nativeTurnId,
      item: { id: 'user-read', type: 'userMessage', clientId: 'steer-read',
        content: [{ type: 'text', text: 'Use B' }] } } });
    getPeer().notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'failed' } } });
    await waitFor(() => eventsOf(events, 'steerResult').length === 1, 1000, 'steer receipt');
    assert.equal(eventsOf(events, 'steerResult')[0].payload.status, 'folded',
      'a read row is folded regardless of turn failure');
    await operation.promise;
  } finally { await fixture.service.resetRuntime(); }
});

test('a terminal event that overtakes the ack retires each pending steer exactly once across turns', async () => {
  const { service, events, getClient } = makeService({ scenario: 'never-respond' });
  try {
    let operation = service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const client = getClient();
    const request = client.request.bind(client);
    let reply;
    let turns = 0;
    client.request = (method, params, options) => {
      if (method === 'turn/steer') return reply.promise;
      if (method === 'turn/start') {
        const turn = { id: 'turn-' + ++turns, status: 'inProgress' };
        client.emit('notification', { method: 'turn/started', params: { threadId: params.threadId, turn } });
        return Promise.resolve({ turn });
      }
      return request(method, params, options);
    };
    for (let i = 0; i < 5; i++) {
      if (i > 0) {
        operation = service.enqueueOperation({ kind: 'send', threadId: operation.threadId, markerPayload: { input: [] } });
        await waitFor(() => operation.nativeTurnId, 1000, 'next turn');
      }
      const { threadId, nativeTurnId: turnId } = operation;
      reply = Promise.withResolvers();
      const pending = service.steerActiveTurn({ threadId, turnId, text: 'Use B', steerUuid: 'race-' + i });
      client.emit('notification', { method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      await operation.promise;
      assert.equal(service.pendingSteerReceipts.size, 1);
      assert.equal(eventsOf(events, 'steerResult').length, i);
      reply.resolve({ turnId });
      await pending;
      const receipts = eventsOf(events, 'steerResult');
      assert.equal(receipts.length, i + 1);
      assert.equal(receipts[i].payload.reason, 'delivery_unknown');
      assert.equal(service.pendingSteerReceipts.size, 0);
    }
  } finally { await service.resetRuntime(); }
});

test('a rejection that lands after the turn ended stays the single final receipt', async () => {
  // Opinion 1: turn/completed without a user item, then a late rejection:
  // the bridge must not claim folded first and reject second.
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, events, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const peer = getPeer();
    let rejectSteer = null;
    interceptSteer(peer, (params, id) => { rejectSteer = () => peer.replyError(id, { code: -32000, message: 'no active turn' }); return null; });
    const pending = service.steerActiveTurn({ threadId: operation.threadId, turnId: operation.nativeTurnId,
      text: 'Use B', steerUuid: 'steer-reject-late' });
    peer.notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed' } } });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(eventsOf(events, 'steerResult').length, 0,
      'no folded claim while the reply is still in flight');
    rejectSteer?.();
    // The definitive refusal surfaces once, as the rejected RPC result; the
    // turn-end channel never claims folded, so there is no contradictory pair.
    await assert.rejects(pending, () => true, 'the refusal propagates as the single outcome');
    await new Promise(r => setTimeout(r, 50));
    assert.equal(eventsOf(events, 'steerResult').length, 0,
      'a refusal after the turn ended emits no folded receipt');
    await operation.promise;
  } finally { await fixture.service.resetRuntime(); }
});

test('a reply naming another turn is not credited and emits no folded receipt', async () => {
  // Opinion 1: the response turn must match the click-time turn.
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, events, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const peer = getPeer();
    let replySteer = null;
    interceptSteer(peer, (params, id) => { replySteer = () => peer.reply(id, { turnId: 'turn-of-another-click' }); return null; });
    const pending = service.steerActiveTurn({ threadId: operation.threadId, turnId: operation.nativeTurnId,
      text: 'Use B', steerUuid: 'steer-other-turn' });
    peer.notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed' } } });
    await new Promise(r => setTimeout(r, 50));
    replySteer?.();
    await assert.rejects(pending, { code: 'DELIVERY_UNCONFIRMED' });
    assert.deepEqual(eventsOf(events, 'steerResult').map(event => event.payload.reason), ['delivery_unknown']);
    assert.equal(service.pendingSteerReceipts.size, 0);
    await operation.promise;
  } finally { await fixture.service.resetRuntime(); }
});

test('a timed-out reply after the turn ended keeps the write recoverable', async () => {
  // Opinion 1: a timeout is not proof; the row stays recoverable without
  // an automatic retry.
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, events, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const peer = getPeer();
    const client = fixture.getClient();
    const originalRequest = client.request.bind(client);
    let failSteer = null;
    client.request = (method, params, options) => {
      if (method !== 'turn/steer') return originalRequest(method, params, options);
      return new Promise((_resolve, reject) => {
        failSteer = () => {
          const error = new Error('codex app-server request timed out');
          error.code = 'RPC_TIMEOUT';
          error.phase = 'writtenUnconfirmed';
          reject(error);
        };
      });
    };
    const pending = service.steerActiveTurn({ threadId: operation.threadId, turnId: operation.nativeTurnId,
      text: 'Use B', steerUuid: 'steer-timeout' });
    peer.notify({ method: 'turn/completed', params: { threadId: operation.threadId,
      turn: { id: operation.nativeTurnId, status: 'completed' } } });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(eventsOf(events, 'steerResult').length, 0, 'no receipt while the reply is pending');
    failSteer?.();
    // A timeout is not proof of delivery: the turn-end channel stays silent
    // and the RPC timeout propagates once (the persistent layer answers with
    // a conservative unconfirmed accept, so the row is recoverable, not retried).
    await assert.rejects(pending, (error) => error.code === 'RPC_TIMEOUT',
      'the timeout propagates once as an uncertain write');
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(eventsOf(events, 'steerResult').map(e => e.payload.reason), ['delivery_unknown']);
    assert.equal(service.pendingSteerReceipts.size, 0);
    await operation.promise;
  } finally { await fixture.service.resetRuntime(); }
});


test('a non-send turn refuses to advertise or accept a steer', async () => {
  // Opinion 7: only a normal send turn can steer. A compaction/review turn
  // that bound the same native id must still refuse, so the kind gate is
  // exercised independently of the native-id check.
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const steers = interceptSteer(getPeer(), (params, id) => getPeer().reply(id, { turnId: params.expectedTurnId }));
    operation.kind = 'review';
    assert.equal(service.canSteerActiveTurn({ threadId: operation.threadId, turnId: operation.nativeTurnId }), false,
      'a review turn must not advertise steer support');
    assert.equal(await service.steerActiveTurn({ threadId: operation.threadId, turnId: operation.nativeTurnId,
      text: 'Use B', steerUuid: 'steer-review' }), null);
    assert.equal(steers.length, 0);
    operation.kind = 'send';
    await service.stopOperation(operation.clientOperationId);
    await operation.promise;
  } finally { await fixture.service.resetRuntime(); }
});

test('queue steering refuses skills and incomplete image sets before writing to the native turn', async () => {
  const fixture = makeService({ scenario: 'never-respond' });
  try {
    const { service, getPeer } = fixture;
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'keep working' }] } });
    await waitFor(() => operation.nativeTurnId, 1000, 'active turn');
    const steers = interceptSteer(getPeer(), (params, id) => getPeer().reply(id, { turnId: params.expectedTurnId }));
    const result = await service.steerActiveTurn({ threadId: operation.threadId, turnId: operation.nativeTurnId,
      text: '$check these files', steerUuid: 'steer-skill',
      skills: [{ name: 'check', path: '/one/SKILL.md' }] });
    assert.equal(result, null);
    assert.equal(await service.steerActiveTurn({
      threadId: operation.threadId, turnId: operation.nativeTurnId,
      text: 'compare both', steerUuid: 'steer-files',
      attachments: [{ path: '/one.png' }, { path: '' }],
    }), null);
    assert.equal(steers.length, 0);
    await service.stopOperation(operation.clientOperationId);
    await operation.promise;
  } finally { await fixture.service.resetRuntime(); }
});

for (const reply of ['timeout', 'wrong turn', 'refusal']) {
  test(`scoped user item wins over late ${reply} and survives a ledger reload`, async () => {
    const { service, events, getClient } = makeService({ scenario: 'never-respond' });
    try {
      const op = service.enqueueOperation({ kind: 'send', markerPayload: { input: [] } });
      await waitFor(() => op.nativeTurnId, 1000, 'active turn');
      const client = getClient();
      const request = client.request.bind(client);
      const rpc = Promise.withResolvers();
      client.request = (method, ...args) => method === 'turn/steer' ? rpc.promise : request(method, ...args);
      const target = { threadId: op.threadId, turnId: op.nativeTurnId };
      const steerUuid = 'scope-' + reply;
      const pending = service.steerActiveTurn({ ...target, text: 'Use B', steerUuid });
      const notify = scope => client.emit('notification', { method: 'item/completed', params: {
        ...scope, item: { id: 'user-steer', type: 'userMessage', clientId: steerUuid, content: [] },
      } });
      notify({ threadId: target.threadId }); // An inferred turn cannot prove steer delivery.
      notify({ ...target, threadId: 'other' });
      notify({ ...target, turnId: 'other' });
      assert.equal(eventsOf(events, 'steerResult').length, 0);
      notify(target);
      if (reply === 'wrong turn') rpc.resolve({ turnId: 'other' });
      else rpc.reject(Object.assign(new Error(reply), {
        code: reply === 'timeout' ? 'RPC_TIMEOUT' : 'RPC_ERROR', phase: 'writtenUnconfirmed',
      }));
      assert.equal((await pending).steerUuid, steerUuid);
      await service.stopOperation(op.clientOperationId);
      await op.promise;
      assert.deepEqual(eventsOf(events, 'steerResult').map(e => e.payload.status), ['folded']);
      assert.ok((await readCodexSteerIds(op.threadId)).has(steerUuid));
      assert.equal(service.pendingSteerReceipts.size, 0);
    } finally { await service.resetRuntime(); }
  });
}

test('late binding migrates contextCompaction state and keeps one display identity', async () => {
  const markers = [];
  const fixture = makeService({ scenario: 'silent-start',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getPeer, getClient } = fixture;
  try {
    await service.ensureRuntime();
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'late compact' }] } });
    await waitFor(() => operation.threadId && getPeer().pendingAcks.size > 0, 1000, 'silent turn start');
    const threadId = operation.threadId;
    const client = getClient();
    client.emit('notification', { method: 'item/started', params: { threadId,
      item: { id: 'late-compact', type: 'contextCompaction', summary: 'started' } } });
    getPeer().ackPending(operation.rpcId, { turn: { id: 'late-turn-compact' } });
    await waitFor(() => operation.nativeTurnId === 'late-turn-compact', 1000, 'late compaction binding');
    client.emit('notification', { method: 'item/completed', params: { threadId, turnId: 'late-turn-compact',
      item: { id: 'late-compact', type: 'contextCompaction', summary: 'final summary' } } });
    client.emit('notification', { method: 'turn/completed', params: { threadId,
      turn: { id: 'late-turn-compact', status: 'completed' } } });
    await operation.promise;
    const messages = markers.filter(marker => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemId === 'late-compact');
    assert.ok(messages.length >= 1);
    assert.equal(new Set(messages.map(message => message.uuid)).size, 1, 'one logical message identity');
    assert.equal(messages.at(-1).codexAuthoritative, true);
    assert.equal(messages.at(-1).message.content[0].text, 'final summary');
    assert.equal(service.streamBuffers.size, 0);
  } finally { await service.resetRuntime(); }
});

test('late binding migrates reasoning buffers and cancels the old flush timer', async () => {
  const markers = [];
  const fixture = makeService({ scenario: 'silent-start',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getPeer, getClient } = fixture;
  try {
    await service.ensureRuntime();
    const operation = service.enqueueOperation({ kind: 'send',
      markerPayload: { input: [{ type: 'text', text: 'late reasoning' }] } });
    await waitFor(() => operation.threadId && getPeer().pendingAcks.size > 0, 1000, 'silent reasoning start');
    const threadId = operation.threadId;
    const client = getClient();
    client.emit('notification', { method: 'item/started', params: { threadId,
      item: { id: 'late-reasoning', type: 'reasoning', summary: [], content: [] } } });
    client.emit('notification', { method: 'item/reasoning/summaryTextDelta', params: {
      threadId, itemId: 'late-reasoning', delta: 'sum',
    } });
    client.emit('notification', { method: 'item/reasoning/textDelta', params: {
      threadId, itemId: 'late-reasoning', delta: 'con',
    } });
    getPeer().ackPending(operation.rpcId, { turn: { id: 'late-turn-reasoning' } });
    await waitFor(() => operation.nativeTurnId === 'late-turn-reasoning', 1000, 'late reasoning binding');
    client.emit('notification', { method: 'item/completed', params: { threadId, turnId: 'late-turn-reasoning',
      item: { id: 'late-reasoning', type: 'reasoning', summary: ['summary'], content: ['content'] } } });
    client.emit('notification', { method: 'turn/completed', params: { threadId,
      turn: { id: 'late-turn-reasoning', status: 'completed' } } });
    await operation.promise;
    const messages = () => markers.filter(marker => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemId === 'late-reasoning');
    const beforeWait = messages();
    assert.equal(new Set(beforeWait.map(message => message.uuid)).size, 1);
    assert.equal(beforeWait.at(-1).codexAuthoritative, true);
    assert.deepEqual(beforeWait.at(-1).message.content.map(block => block.thinking), ['summary', 'content']);
    await new Promise(resolve => setTimeout(resolve, 650));
    assert.equal(messages().length, beforeWait.length, 'the pre-bind timer must not emit another draft');
    assert.equal(service.streamBuffers.size, 0);
  } finally { await service.resetRuntime(); }
});

test('a non-terminal update without a body preserves the buffered answer tail', async () => {
  const markers = [];
  const fixture = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getClient } = fixture;
  try {
    const { send, identity } = await beginStreamingTurn(fixture);
    const itemId = 'missing-body-update';
    getClient().emit('notification', { method: 'item/started', params: { ...identity,
      item: { id: itemId, type: 'agentMessage', content: [] } } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
    getClient().emit('notification', { method: 'item/updated', params: { ...identity,
      item: { id: itemId, type: 'agentMessage' } } });
    getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
      turn: { id: identity.turnId, status: 'interrupted' } } });
    await send;
    const messages = markers.filter(marker => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemId === itemId);
    assert.equal(messages.at(-1).message.content[0].text, 'first tail');
  } finally { await service.resetRuntime(); }
});

test('a late item/updated cannot overwrite an authoritatively completed item', async () => {
  const markers = [];
  const fixture = makeService({ scenario: 'never-respond',
    serviceOpts: { emitMarker: (_operation, marker) => markers.push(marker) } });
  const { service, getClient } = fixture;
  try {
    const { send, identity } = await beginStreamingTurn(fixture);
    const itemId = 'completed-then-update';
    getClient().emit('notification', { method: 'item/started', params: { ...identity,
      item: { id: itemId, type: 'agentMessage', content: [] } } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: 'first' } });
    getClient().emit('notification', { method: 'item/agentMessage/delta', params: { ...identity, itemId, delta: ' tail' } });
    getClient().emit('notification', { method: 'item/completed', params: { ...identity,
      item: { id: itemId, type: 'agentMessage', text: 'final' } } });
    getClient().emit('notification', { method: 'item/updated', params: { ...identity,
      item: { id: itemId, type: 'agentMessage', text: 'late-update' } } });
    getClient().emit('notification', { method: 'turn/completed', params: { threadId: identity.threadId,
      turn: { id: identity.turnId, status: 'completed' } } });
    await send;
    const messages = markers.filter(marker => typeof marker === 'string' && marker.startsWith('[MESSAGE] '))
      .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemId === itemId);
    assert.equal(messages.at(-1).message.content[0].text, 'final');
    assert.equal(messages.some(message => message.message.content[0].text.includes('late-update')), false);
  } finally { await service.resetRuntime(); }
});

for (const authMode of ['managed', 'cli_login']) {
  test('restores a bound thread with native OpenAI authentication under ' + authMode, async () => {
    const { service, clients, resumes } = legacyProviderFixture({
      recordedProvider: 'ccgui_session', acceptedProvider: 'ccgui_session',
    });
    service.launchOptions = { authMode };
    try {
      await service.ensureRuntime();
      service.activeConfig = { model_provider: 'openai', openai_base_url: 'https://native.example.invalid/v1' };
      await service.preconnect({ threadId: THREAD_ID });
      assert.equal(resumes.length, 1);
      assert.equal(clients.length, 2);
      assert.deepEqual(clients[1].options.nativeConfig.model_providers.ccgui_session,
        { name: 'OpenAI', requires_openai_auth: true, wire_api: 'responses',
          base_url: 'https://native.example.invalid/v1' });
    } finally {
      await service.resetRuntime();
    }
  });
}
