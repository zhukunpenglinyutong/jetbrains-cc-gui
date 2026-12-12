import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ZcodeAppServerClient } from './zcode-appserver-client.js';
import { resolveZcodeBuiltinClientPlatform } from './zcode-config.js';
import {
  __testing, preconnectPersistent, setPermissionModePersistent, shutdownPersistentRuntimes,
} from './persistent-zcode-service.js';
import { listSessions } from './history-service.js';
import { askCliProvider } from '../cli-ask.js';

const root = mkdtempSync(join(tmpdir(), 'zcode-client-'));
const cliPath = join(root, 'fake-zcode.cjs');
const configPath = join(root, '.zcode', 'v2', 'config.json');
const legacyFile = join(root, '.codemoss', 'zcode', 'personal-provider-config.json');
const builtinDir = join(dirname(configPath), 'runtime', 'provider', resolveZcodeBuiltinClientPlatform(), '1', 'endpoint-test');
const savedEnv = { ...process.env };
delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root,
  ZCODE_HOME: join(root, '.zcode'), ZCODE_CLI_PATH: cliPath,
});
assert.equal(homedir(), root);
mkdirSync(builtinDir, { recursive: true });
writeFileSync(join(builtinDir, 'zcode-builtin.json'), '{}');
writeFileSync(cliPath, `
  const path = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id } = JSON.parse(line);
    if (method === 'exit') return process.exit(1);
    if (path && !require('node:fs').existsSync(path)) process.exit(2);
    if (method === 'fail') return console.log(JSON.stringify({ id, error: { code: 1, message: 'RPC failed' } }));
    console.log(JSON.stringify({ id, result: { path, text: path, sessions: [{sessionId: path}] } }));
  });
`);
test.after(async () => {
  await shutdownPersistentRuntimes();
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function selectProvider(key) {
  const provider = key ? {
    provider: { kind: 'anthropic', models: { A: {} }, options: { apiKey: key, baseURL: 'https://' + key + '.invalid' } },
  } : {};
  writeFileSync(configPath, JSON.stringify({ provider }));
}

function privateDirs() {
  return readdirSync(root).filter(name => name.startsWith('ccgui-zcode-'));
}

test('simultaneous clients have separate private credentials and clean up on close and exit', async (t) => {
  const first = new ZcodeAppServerClient({ nodePath: process.execPath, cliPath });
  const second = new ZcodeAppServerClient({ nodePath: process.execPath, cliPath });
  t.after(() => { first.close(); second.close(); });
  selectProvider('first');
  const { path: a } = await first.request('read');
  selectProvider('second');
  const { path: b } = await second.request('read');
  assert.ok(a && b);
  assert.notEqual(dirname(a), dirname(b));
  for (const [path, key] of [[a, 'first'], [b, 'second']]) {
    const { access, api } = JSON.parse(readFileSync(path)).config.providerConfigRules.providerRules[0].config;
    assert.equal(access.apiKey, key);
    assert.equal(api.baseUrl, 'https://' + key + '.invalid');
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
    }
  }
  first.close();
  assert.equal(existsSync(dirname(a)), false);
  assert.ok(existsSync(b));
  await assert.rejects(second.request('exit'), /exited/);
  assert.equal(existsSync(dirname(b)), false);
});

test('startup failures leave no credentials behind', async () => {
  selectProvider('startup');
  const noPath = new ZcodeAppServerClient();
  assert.throws(() => noPath.start(), /not resolved/);
  noPath.close();
  assert.deepEqual(privateDirs(), []);
  const badArgs = new ZcodeAppServerClient({ nodePath: 'invalid\0', cliPath });
  assert.throws(() => badArgs.start());
  assert.deepEqual(privateDirs(), []);
  const missingNode = new ZcodeAppServerClient({ nodePath: join(root, 'missing'), cliPath });
  const exited = once(missingNode, 'exit');
  missingNode.start();
  assert.equal(privateDirs().length, 1);
  await exited;
  assert.deepEqual(privateDirs(), []);
});

test('a restart after an RPC failure uses a fresh file even while the old child is exiting', async (t) => {
  selectProvider('retry');
  const client = new ZcodeAppServerClient({ nodePath: process.execPath, cliPath });
  t.after(() => client.close());
  const { path: before } = await client.request('read');
  await assert.rejects(client.request('fail'), /RPC failed/);
  assert.ok(existsSync(before));
  client.close();
  const { path: after } = await client.request('read');
  assert.notEqual(before, after);
  assert.equal(existsSync(before), false);
  assert.ok(existsSync(after));
});

test('persistent reuse stops when a key changes or is removed and cleans legacy files', async (t) => {
  t.after(shutdownPersistentRuntimes);
  selectProvider('one');
  await preconnectPersistent({ cwd: root });
  const [oldDir] = privateDirs();
  assert.ok(oldDir);
  await preconnectPersistent({ cwd: root });
  assert.deepEqual(privateDirs(), [oldDir]);
  const request = { sessionId: 's', requestId: '1' };
  const denyOnly = { options: [{ response: { decision: 'deny' } }] };
  assert.equal(__testing.answerPermission(request).decision, 'allow');
  selectProvider('two');
  await preconnectPersistent({ cwd: root });
  assert.equal(privateDirs().length, 1);
  assert.notEqual(privateDirs()[0], oldDir);
  assert.equal(__testing.answerPermission({ ...request, ...denyOnly }).decision, 'deny');
  const next = { ...request, requestId: '2' };
  assert.equal(__testing.answerPermission(next).decision, 'allow');
  assert.equal(__testing.answerPermission({ ...next, ...denyOnly, sessionId: 'other' }).decision, 'deny');
  await setPermissionModePersistent({ sessionId: 's', mode: 'plan' });
  assert.equal(__testing.answerPermission(next).decision, 'deny');
  selectProvider(null);
  mkdirSync(dirname(legacyFile), { recursive: true });
  writeFileSync(legacyFile, 'old credentials');
  await preconnectPersistent({ cwd: root });
  assert.deepEqual(privateDirs(), []);
  assert.equal(existsSync(legacyFile), false);
});

test('history and one-shot asks clean up their own private files', async () => {
  selectProvider('once');
  const { sessions } = await listSessions(root);
  const askPath = await askCliProvider({ provider: 'zcode', cwd: root, prompt: 'hello' });
  assert.ok(sessions[0]?.sessionId && askPath);
  assert.notEqual(sessions[0].sessionId, askPath);
  assert.equal(existsSync(sessions[0].sessionId), false);
  assert.equal(existsSync(askPath), false);
});

test('bridge exit cleans up when the child was not explicitly closed', () => {
  selectProvider('shutdown');
  const config = new URL('./zcode-config.js', import.meta.url).href;
  const path = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { prepareZcodeEnv } from ${JSON.stringify(config)};
    const { env } = prepareZcodeEnv();
    console.log(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE);
  `], { encoding: 'utf8' }).trim();
  assert.match(path, /ccgui-zcode-/);
  assert.equal(existsSync(dirname(path)), false);
});

test('POSIX bridge interrupts keep signal semantics and respect existing handlers', {
  skip: process.platform === 'win32',
}, () => {
  selectProvider('interrupted');
  const config = new URL('./zcode-config.js', import.meta.url).href;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    for (const customHandler of [false, true]) {
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { existsSync } from 'node:fs';
        import { prepareZcodeEnv } from ${JSON.stringify(config)};
        if (${customHandler}) process.once('${signal}', () => process.exit(existsSync(path) ? 23 : 24));
        const path = prepareZcodeEnv().env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
        setTimeout(() => process.exit(25), 2000);
        process.stdout.write(path, () => process.kill(process.pid, '${signal}'));
      `], { encoding: 'utf8', timeout: 5000 });
      assert.match(run.stdout, /ccgui-zcode-/);
      if (customHandler) assert.equal(run.status, 23);
      else assert.equal(run.signal, signal);
      assert.equal(existsSync(dirname(run.stdout)), false);
    }
  }
});

test('close never deletes a config supplied by the caller', async (t) => {
  const path = join(root, 'custom.json');
  writeFileSync(path, '{}');
  const env = { ...process.env, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: path };
  const client = new ZcodeAppServerClient({ nodePath: process.execPath, cliPath, env });
  t.after(() => client.close());
  assert.equal((await client.request('read')).path, path);
  client.close();
  assert.equal(readFileSync(path, 'utf8'), '{}');
});
