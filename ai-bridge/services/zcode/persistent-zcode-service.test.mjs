import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testing } from './persistent-zcode-service.js';

const { normalizeZcodeMode, handleReverseRequest, resetAll, isStrictParamsError, applyModel } = __testing;

// applyModel reads the desktop config; pin it so the runner's real ~/.zcode never matters.
const zcodeHome = mkdtempSync(join(tmpdir(), 'zcode-home-'));
mkdirSync(join(zcodeHome, 'v2'));
writeFileSync(join(zcodeHome, 'v2', 'config.json'), JSON.stringify({ provider: { 'builtin:bigmodel-coding-plan': {
  kind: 'anthropic', options: { apiKey: 'k', baseURL: 'https://open.bigmodel.cn/api/anthropic' }, models: { 'GLM-5.3': {} },
} } }));
process.env.ZCODE_HOME = zcodeHome;
test.after(() => rmSync(zcodeHome, { recursive: true, force: true }));

test('permission mode mapping', () => {
  assert.equal(normalizeZcodeMode('default'), 'build');
  assert.equal(normalizeZcodeMode(''), 'build');
  assert.equal(normalizeZcodeMode(undefined), 'build');
  assert.equal(normalizeZcodeMode('acceptEdits'), 'edit');
  assert.equal(normalizeZcodeMode('plan'), 'plan');
  assert.equal(normalizeZcodeMode('bypassPermissions'), 'yolo');
  assert.equal(normalizeZcodeMode('yolo'), 'yolo');
});

test('requestRuntimePreferences is always answered', async () => {
  const reply = await handleReverseRequest('session/requestRuntimePreferences', { sessionId: 's' });
  assert.deepEqual(Object.keys(reply).sort(), [
    'askUserQuestionAutoResolutionEnabled',
    'memoryEnabled',
    'nativeSearchEnhancementsEnabled',
  ]);
});

test('permission request picks the server-offered allow option', async () => {
  resetAll();
  const reply = await handleReverseRequest('interaction/requestPermission', {
    sessionId: 'sx',
    requestId: 'perm_1',
    options: [
      { optionId: 'deny', response: { decision: 'deny', reason: 'no' } },
      { optionId: 'allow_once', response: { decision: 'allow', reason: 'Approved once' } },
    ],
  });
  assert.deepEqual(reply, { decision: 'allow', reason: 'Approved once' });
});

test('permission retries on the same family get the cached reply', async () => {
  resetAll();
  const params = {
    sessionId: 'sx',
    requestId: 'perm_family',
    options: [{ optionId: 'allow_once', response: { decision: 'allow', reason: 'once' } }],
  };
  const first = await handleReverseRequest('interaction/requestPermission', params);
  const second = await handleReverseRequest('interaction/requestPermission', params);
  assert.equal(second, first); // same object — no re-evaluation
});

test('browser capability degrades gracefully; unknown methods raise -32601', async () => {
  resetAll();
  assert.deepEqual(await handleReverseRequest('interaction/browserList', {}), { browsers: [] });
  assert.deepEqual(
    await handleReverseRequest('interaction/requestProviderRuntimeHeaders', {}),
    { headersApplied: false },
  );
  await assert.rejects(
    () => handleReverseRequest('interaction/browserExecute', {}),
    (err) => err.code === -32601,
  );
});

test('user input prompts are declined (no dialog wiring in v1)', async () => {
  const reply = await handleReverseRequest('interaction/requestUserInput', { toolName: 'AskUserQuestion' });
  assert.equal(reply.action, 'decline');
});

// --- CLI 0.18.x reverse requests ---

test('official MCP auth headers decline with the port failure reason', async () => {
  const reply = await handleReverseRequest('interaction/requestOfficialMcpAuthHeaders', {
    requestId: 'official-mcp-auth:1',
    mcpKey: 'sites',
    targetOrigin: 'https://zcode.z.ai',
  });
  assert.deepEqual(reply, { ok: false, reason: 'official_auth_unavailable' });
});

test('credential cipher declines explicitly', async () => {
  await assert.rejects(
    handleReverseRequest('interaction/requestCredentialCipher', {
      requestId: 'cc-1',
      operation: 'decrypt',
      value: 'enc:v2:os:abc:def',
    }),
    (err) => err.code === 'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE',
  );
});

test('isStrictParamsError matches zod strict rejections', () => {
  assert.equal(isStrictParamsError({ code: -32602, message: 'Invalid params' }), true);
  assert.equal(isStrictParamsError({ message: 'Unrecognized key: "runtimeModel"' }), true);
  assert.equal(isStrictParamsError({ message: 'Unsupported model' }), false);
  assert.equal(isStrictParamsError(undefined), false);
});

// --- applyModel: three version branches ---

function fakeCli(script) {
  const calls = [];
  const queue = script.map((s) => ({ ...s }));
  return {
    calls,
    async request(method, params) {
      calls.push({ method, params });
      const idx = queue.findIndex((s) => s.method === method);
      if (idx === -1) throw new Error(`unexpected request: ${method}`);
      const s = queue.splice(idx, 1)[0]; // each entry answers exactly one call
      if (s.reject) throw typeof s.reject === 'function' ? s.reject() : s.reject;
      return s.result;
    },
  };
}

const READ_SNAPSHOT = {
  settings: { model: { available: [{
    ref: { providerId: 'ccgui-personal', modelId: 'GLM-5.3' },
    reasoning: { defaultLevel: 'high', levels: [{ value: 'low' }, { value: 'high' }] },
  }] } },
};

test('applyModel uses the strict 0.18.x selection with the advertised reasoning level', async () => {
  resetAll();
  const cli = fakeCli([
    { method: 'session/read', result: READ_SNAPSHOT },
    { method: 'session/setModel', result: {} },
  ]);
  await applyModel(cli, 's1', 'GLM-5.3');
  const setModel = cli.calls.filter((c) => c.method === 'session/setModel');
  assert.equal(setModel.length, 1);
  assert.deepEqual(setModel[0].params.model, {
    providerId: 'ccgui-personal', modelId: 'GLM-5.3', options: { reasoningLevel: 'high' },
  });
  assert.equal('runtimeModel' in setModel[0].params, false);
});

test('applyModel falls back to the legacy runtimeModel form for 0.16.x', async () => {
  resetAll();
  const unsupported = new Error('Unsupported model');
  const cli = fakeCli([
    { method: 'session/read', result: READ_SNAPSHOT },
    { method: 'session/setModel', reject: () => unsupported },
    { method: 'session/setModel', result: {} },
  ]);
  await applyModel(cli, 's2', 'GLM-5.3');
  const setModel = cli.calls.filter((c) => c.method === 'session/setModel');
  assert.equal(setModel.length, 2);
  assert.equal('runtimeModel' in setModel[1].params, true);
  assert.equal(setModel[1].params.runtimeModel.model.modelId, 'GLM-5.3');
});

test('applyModel surfaces the strict rejection instead of retrying on 0.18.x', async () => {
  resetAll();
  const strict = Object.assign(new Error('Invalid params — (root): Unrecognized key: "runtimeModel"'), { code: -32602 });
  const cli = fakeCli([
    { method: 'session/read', result: READ_SNAPSHOT },
    { method: 'session/setModel', reject: () => strict },
  ]);
  await assert.rejects(applyModel(cli, 's3', 'GLM-5.3'), (err) => err.code === -32602);
  const setModel = cli.calls.filter((c) => c.method === 'session/setModel');
  assert.equal(setModel.length, 1); // no legacy retry on a strict rejection
});

test('applyModel reports the first rejection when 0.18.x also refuses the legacy key', async () => {
  resetAll();
  const unsupported = Object.assign(new Error('Unsupported model: ccgui-personal/GLM-9'), { code: -32010 });
  const strict = Object.assign(new Error('Invalid params — (root): Unrecognized key: "runtimeModel"'), { code: -32602 });
  const cli = fakeCli([
    { method: 'session/read', result: READ_SNAPSHOT },
    { method: 'session/setModel', reject: () => unsupported },
    { method: 'session/setModel', reject: () => strict },
  ]);
  await assert.rejects(applyModel(cli, 's4', 'GLM-9'), (err) => err === unsupported);
});
