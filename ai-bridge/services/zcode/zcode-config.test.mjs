import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import {
  resolveZcodeCliPath,
  resolveActiveProvider,
  providerModels,
  buildZcodeCredentialEnv,
  buildRuntimeModel,
  buildZcodeEnv,
  resolveZcodeBuiltinClientPlatform,
  resolveZcodeBuiltinProviderConfigFile,
  writeZcodePersonalProviderConfigFile,
  PLUGIN_PERSONAL_PROVIDER_ID,
} from './zcode-config.js';

test('finds the Linux package app-server entry', () => {
  const entry = '/opt/ZCode/resources/glm/zcode.cjs';
  assert.equal(resolveZcodeCliPath('linux', {}, (path) => path === entry), resolve(entry));
});

test('preserves the legacy Linux app subdirectory layout', () => {
  const entry = '/opt/ZCode/app/resources/glm/zcode.cjs';
  assert.equal(resolveZcodeCliPath('linux', {}, (path) => path === entry), resolve(entry));
});

test('prefers the Linux package entry when both layouts exist', () => {
  assert.equal(resolveZcodeCliPath('linux', {}, () => true), resolve('/opt/ZCode/resources/glm/zcode.cjs'));
});

test('explicit entries take precedence over defaults and trim surrounding whitespace', () => {
  assert.equal(resolveZcodeCliPath('linux', { ZCODE_CLI_PATH: '  /custom/zcode.cjs  ' }, () => true),
    resolve('/custom/zcode.cjs'));
});

test('finds the Linux package entry when the explicit entry is missing', () => {
  const entry = '/opt/ZCode/resources/glm/zcode.cjs';
  assert.equal(resolveZcodeCliPath('linux', { ZCODE_CLI_PATH: '/missing/zcode.cjs' }, (path) => path === entry), resolve(entry));
});

test('returns null when no entry is installed or configured', () => {
  assert.equal(resolveZcodeCliPath('linux', {}, () => false), null);
  assert.equal(resolveZcodeCliPath('linux', { ZCODE_CLI_PATH: '  ' }, () => false), null);
});

test('preserves the macOS app bundle entry', () => {
  const entry = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs';
  assert.equal(resolveZcodeCliPath('darwin', {}, (path) => path === entry), resolve(entry));
});

test('preserves Windows per-user and system-wide install locations', () => {
  const env = { LOCALAPPDATA: '/local', ProgramFiles: '/programs', 'ProgramFiles(x86)': '/programs-x86' };
  for (const entry of [
    join(env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    join(env.ProgramFiles, 'ZCode', 'resources', 'glm', 'zcode.cjs'),
    join(env['ProgramFiles(x86)'], 'ZCode', 'resources', 'glm', 'zcode.cjs'),
  ]) {
    assert.equal(resolveZcodeCliPath('win32', env, (path) => path === entry), resolve(entry));
  }
  assert.equal(resolveZcodeCliPath('win32', {}, () => true), null);
});

function makeCliFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zcode-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, 'zcode.cjs');
  writeFileSync(entry, '// Fixture only; discovery must not execute this file.\n');
  return { root, entry };
}

// Omit Windows install roots so real-filesystem tests cannot pick up the host's installed bundle.
test('honors ZCODE_PATH and ignores blank primary overrides', (t) => {
  const { entry } = makeCliFixture(t);
  assert.equal(resolveZcodeCliPath('win32', { ZCODE_PATH: `  ${entry}  ` }), entry);
  assert.equal(resolveZcodeCliPath('win32', { ZCODE_CLI_PATH: '  ', ZCODE_PATH: entry }), entry);
});

test('tries ZCODE_PATH after a missing or directory primary override', (t) => {
  const { root, entry } = makeCliFixture(t);
  for (const primary of [join(root, 'missing.cjs'), root]) {
    assert.equal(resolveZcodeCliPath('win32', { ZCODE_CLI_PATH: primary, ZCODE_PATH: entry }), entry);
  }
});

test('prefers a valid primary override over ZCODE_PATH', (t) => {
  const { root, entry } = makeCliFixture(t);
  const alternate = join(root, 'alternate.cjs');
  writeFileSync(alternate, '// Alternate fixture.\n');
  assert.equal(resolveZcodeCliPath('win32', { ZCODE_CLI_PATH: entry, ZCODE_PATH: alternate }), entry);
});

test('rejects directory and missing overrides when no bundle exists', (t) => {
  const { root } = makeCliFixture(t);
  for (const key of ['ZCODE_CLI_PATH', 'ZCODE_PATH']) {
    assert.equal(resolveZcodeCliPath('win32', { [key]: root }), null);
    assert.equal(resolveZcodeCliPath('win32', { [key]: join(root, 'missing.cjs') }), null);
  }
});

test('skips a directory override in favor of an existing bundle entry', (t) => {
  const { root } = makeCliFixture(t);
  const entry = join(root, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs');
  mkdirSync(join(root, 'Programs', 'ZCode', 'resources', 'glm'), { recursive: true });
  writeFileSync(entry, '// Bundled fixture.\n');
  assert.equal(resolveZcodeCliPath('win32', { ZCODE_CLI_PATH: root, LOCALAPPDATA: root }), entry);
});

test('rejects directories named zcode.cjs inside bundle locations', (t) => {
  const { root } = makeCliFixture(t);
  mkdirSync(join(root, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs'), { recursive: true });
  assert.equal(resolveZcodeCliPath('win32', { LOCALAPPDATA: root }), null);
});

test('makes relative overrides independent of the child workspace', (t) => {
  const { entry } = makeCliFixture(t);
  const relativeEntry = relative(process.cwd(), entry);
  assert.equal(resolveZcodeCliPath('win32', { ZCODE_CLI_PATH: relativeEntry }), entry);
});

const CONFIG = {
  provider: {
    'builtin:bigmodel-coding-plan': {
      kind: 'anthropic',
      name: 'BigModel - Coding Plan',
      enabled: true,
      options: { baseURL: 'https://open.bigmodel.cn/api/anthropic', apiKey: 'k-plan' },
      models: {
        'GLM-5.3': { name: 'GLM-5.3', limit: { context: 1000000, output: 128000 }, modalities: { input: ['text'] } },
        'GLM-5-Turbo': { name: 'glm-5-turbo', limit: { context: 200000, output: 128000 } },
      },
    },
    'builtin:zai': {
      kind: 'anthropic',
      enabled: false,
      options: { baseURL: 'https://api.z.ai/api/anthropic', apiKey: '' },
      models: { 'GLM-5.3': {} },
    },
  },
};

const SETTINGS = {
  providerFamilyDomain: 'bigmodel',
  modelProviderFamilySelectedKeys: { bigmodel: 'coding-plan:builtin:bigmodel-coding-plan' },
};

test('active provider follows the family-selected key', () => {
  const active = resolveActiveProvider(CONFIG, SETTINGS);
  assert.equal(active.providerId, 'builtin:bigmodel-coding-plan');
  assert.equal(active.apiKey, 'k-plan');
  assert.equal(active.baseURL, 'https://open.bigmodel.cn/api/anthropic');
});

test('disabled selected provider falls back to first enabled with key', () => {
  const config = structuredClone(CONFIG);
  config.provider['builtin:bigmodel-coding-plan'].enabled = false;
  config.provider['builtin:zai'].enabled = true;
  config.provider['builtin:zai'].options.apiKey = 'k-zai';
  const active = resolveActiveProvider(config, SETTINGS);
  assert.equal(active.providerId, 'builtin:zai');
  assert.equal(active.apiKey, 'k-zai');
});

test('oauth-only provider (no key) yields no credential env', () => {
  const config = structuredClone(CONFIG);
  config.provider['builtin:bigmodel-coding-plan'].options.apiKey = '';
  const active = resolveActiveProvider(config, SETTINGS);
  // selected provider has no key; fallback loop also finds none with a key
  assert.equal(buildZcodeCredentialEnv(active).ANTHROPIC_API_KEY, undefined);
});

test('credential env carries model/base/key when a key exists', () => {
  const env = buildZcodeCredentialEnv(resolveActiveProvider(CONFIG, SETTINGS));
  assert.equal(env.ZCODE_BASE_URL, 'https://open.bigmodel.cn/api/anthropic');
  assert.equal(env.ANTHROPIC_API_KEY, 'k-plan');
  assert.equal(env.ZCODE_MODEL, 'GLM-5.3');
});

test('providerModels maps limit/modalities', () => {
  const active = resolveActiveProvider(CONFIG, SETTINGS);
  const models = providerModels(active);
  assert.equal(models.length, 2);
  const glm = models.find((m) => m.id === 'GLM-5.3');
  assert.equal(glm.contextWindow, 1000000);
  assert.equal(glm.supportsImages, false);
});

test('no config yields null active provider', () => {
  assert.equal(resolveActiveProvider(null, null), null);
});

test('runtimeModel carries the full provider definition', () => {
  const active = resolveActiveProvider(CONFIG, SETTINGS);
  const rt = buildRuntimeModel('GLM-5-Turbo', active);
  assert.equal(rt.model.providerId, 'builtin:bigmodel-coding-plan');
  assert.equal(rt.model.modelId, 'GLM-5-Turbo');
  assert.equal(rt.provider.kind, 'anthropic');
  assert.equal(rt.provider.source, 'builtin');
  assert.equal(rt.provider.baseURL, 'https://open.bigmodel.cn/api/anthropic');
  assert.deepEqual(rt.provider.apiKey, { source: 'inline', value: 'k-plan' });
  // every model of the provider embedded with limits (context window must not zero out)
  const turbo = rt.provider.models.find((m) => m.modelId === 'GLM-5-Turbo');
  assert.equal(turbo.contextWindow, 200000);
  assert.equal(rt.provider.models.length, 2);
});

test('runtimeModel source is custom for non-builtin providers', () => {
  const active = { providerId: 'thirdparty:abc', name: 'X', baseURL: 'https://x', apiKey: 'k', models: { M1: {} } };
  const rt = buildRuntimeModel('M1', active);
  assert.equal(rt.provider.source, 'custom');
});

test('runtimeModel is null without provider or model', () => {
  assert.equal(buildRuntimeModel('GLM-5.3', null), null);
  const active = resolveActiveProvider(CONFIG, SETTINGS);
  assert.equal(buildRuntimeModel('', active), null);
  assert.equal(buildRuntimeModel('GLM-5.3', { ...active, models: {} }), null);
});

// --- CLI 0.18.x: provider config file pair ---

test('builtin client platform matches the desktop cache layout', () => {
  assert.equal(resolveZcodeBuiltinClientPlatform('win32', 'x64'), 'windows-x86_64');
  assert.equal(resolveZcodeBuiltinClientPlatform('darwin', 'arm64'), 'darwin-aarch64');
  assert.equal(resolveZcodeBuiltinClientPlatform('linux', 'x64'), 'linux-x86_64');
});

test('resolveZcodeBuiltinProviderConfigFile picks the newest desktop cache copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-builtin-'));
  try {
    delete process.env.ZCODE_HOME;
    const platform = resolveZcodeBuiltinClientPlatform('win32');
    const oldFile = join(root, '.zcode', 'v2', 'runtime', 'provider', platform, '4.0.0', 'endpoint-aaa', 'zcode-builtin.json');
    const newFile = join(root, '.zcode', 'v2', 'runtime', 'provider', platform, '4.1.2', 'endpoint-bbb', 'zcode-builtin.json');
    mkdirSync(join(oldFile, '..'), { recursive: true });
    mkdirSync(join(newFile, '..'), { recursive: true });
    writeFileSync(oldFile, '{}');
    writeFileSync(newFile, '{}');
    utimesSync(oldFile, 1000, 1000);
    utimesSync(newFile, 2000, 2000);
    const found = resolveZcodeBuiltinProviderConfigFile('win32', {}, root);
    assert.equal(found, resolve(newFile));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveZcodeBuiltinProviderConfigFile falls back to the desktop bundled copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-builtin-'));
  try {
    delete process.env.ZCODE_HOME;
    const bundled = join(root, 'Programs', 'ZCode', 'resources', 'glm', 'provider', 'zcode-builtin.json');
    mkdirSync(join(bundled, '..'), { recursive: true });
    writeFileSync(bundled, '{}');
    const found = resolveZcodeBuiltinProviderConfigFile('win32', { LOCALAPPDATA: root }, root);
    assert.equal(found, resolve(bundled));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveZcodeBuiltinProviderConfigFile returns null without any copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-builtin-'));
  try {
    delete process.env.ZCODE_HOME;
    assert.equal(resolveZcodeBuiltinProviderConfigFile('win32', {}, root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('writeZcodePersonalProviderConfigFile emits the plugin-owned rule', () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-personal-'));
  try {
    const target = join(root, 'personal-provider-config.json');
    const active = {
      providerId: 'builtin:bigmodel-coding-plan',
      name: 'BigModel - Coding Plan',
      kind: 'anthropic',
      baseURL: 'https://open.bigmodel.cn/api/anthropic',
      apiKey: 'k-plan',
      models: { 'GLM-5.3': {}, 'GLM-5.3-Flash': {} },
    };
    const written = writeZcodePersonalProviderConfigFile(active, target, writeFileSync, mkdirSync, []);
    assert.equal(written, resolve(target));
    const rules = JSON.parse(readFileSync(target, 'utf8'));
    const rule = rules.config.providerConfigRules.providerRules[0];
    assert.equal(rules.config.providerOrder[0], PLUGIN_PERSONAL_PROVIDER_ID);
    assert.equal(rule.providerId, PLUGIN_PERSONAL_PROVIDER_ID);
    assert.equal(rule.config.group, 'standard-personal');
    assert.equal(rule.config.access.type, 'zhipu-coding-plan-api-key');
    assert.equal(rule.config.access.apiKey, 'k-plan');
    assert.equal(rule.config.api.type, 'anthropic-messages');
    assert.deepEqual(rule.config.personalModelIds, ['GLM-5.3', 'GLM-5.3-Flash']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('writeZcodePersonalProviderConfigFile maps third-party providers to api-key', () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-personal-'));
  try {
    const target = join(root, 'personal-provider-config.json');
    const active = {
      providerId: 'thirdparty:abc', name: 'X', kind: 'openai-compatible',
      baseURL: 'https://api.example.com/v1', apiKey: 'k', models: { M1: {} },
    };
    writeZcodePersonalProviderConfigFile(active, target, writeFileSync, mkdirSync, []);
    const rule = JSON.parse(readFileSync(target, 'utf8')).config.providerConfigRules.providerRules[0];
    assert.equal(rule.config.access.type, 'api-key');
    assert.equal(rule.config.api.type, 'openai-chat-completions');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('writeZcodePersonalProviderConfigFile merges zhipu catalog ids into personalModelIds', () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-personal-'));
  try {
    const target = join(root, 'personal-provider-config.json');
    const active = {
      providerId: 'builtin:bigmodel-coding-plan', name: 'B', kind: 'anthropic',
      baseURL: 'https://open.bigmodel.cn/api/anthropic', apiKey: 'k',
      models: { 'GLM-5.3': {}, 'GLM-5.3-Flash': {} },
    };
    writeZcodePersonalProviderConfigFile(active, target, writeFileSync, mkdirSync, ['GLM-5.4', 'GLM-5.3']);
    const rule = JSON.parse(readFileSync(target, 'utf8')).config.providerConfigRules.providerRules[0];
    assert.deepEqual(rule.config.personalModelIds, ['GLM-5.3', 'GLM-5.3-Flash', 'GLM-5.4']);
    assert.deepEqual(rule.config.modelOrder, ['GLM-5.3', 'GLM-5.3-Flash', 'GLM-5.4']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('writeZcodePersonalProviderConfigFile keeps third-party models untouched', () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-personal-'));
  try {
    const target = join(root, 'personal-provider-config.json');
    const active = {
      providerId: 'thirdparty:abc', name: 'X', kind: 'anthropic',
      baseURL: 'https://api.example.com/v1', apiKey: 'k', models: { M1: {} },
    };
    writeZcodePersonalProviderConfigFile(active, target, writeFileSync, mkdirSync, ['GLM-5.4']);
    const rule = JSON.parse(readFileSync(target, 'utf8')).config.providerConfigRules.providerRules[0];
    assert.deepEqual(rule.config.personalModelIds, ['M1']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('writeZcodePersonalProviderConfigFile returns null without key or models', () => {
  const active = { baseURL: 'https://open.bigmodel.cn/api/anthropic', apiKey: '', models: { A: {} } };
  assert.equal(writeZcodePersonalProviderConfigFile(active, join(tmpdir(), 'unused.json')), null);
  const noModels = { baseURL: 'https://open.bigmodel.cn/api/anthropic', apiKey: 'k', models: {} };
  assert.equal(writeZcodePersonalProviderConfigFile(noModels, join(tmpdir(), 'unused.json')), null);
});

test('buildZcodeEnv injects the config file pair when both resolve', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-env-'));
  const previousZcodeHome = process.env.ZCODE_HOME;
  process.env.ZCODE_HOME = join(root, '.zcode');
  try {
    const builtinFile = join(root, '.zcode', 'v2', 'runtime', 'provider', 'windows-x86_64', '4.1.2', 'endpoint-aaa', 'zcode-builtin.json');
    mkdirSync(join(builtinFile, '..'), { recursive: true });
    writeFileSync(builtinFile, '{}');
    const active = {
      providerId: 'builtin:bigmodel-coding-plan', name: 'B', kind: 'anthropic',
      baseURL: 'https://open.bigmodel.cn/api/anthropic', apiKey: 'k', models: { 'GLM-5.3': {} },
    };
    const personalFile = writeZcodePersonalProviderConfigFile(active, join(root, 'personal-provider-config.json'));
    const env = buildZcodeEnv({ EXISTING: 'yes' }, active, { builtinFile, personalFile });
    assert.equal(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, resolve(builtinFile));
    assert.equal(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, resolve(personalFile));
    assert.equal(env.EXISTING, 'yes');
    assert.equal(env.ANTHROPIC_API_KEY, 'k'); // legacy injection kept for 0.16.x
    assert.ok(existsSync(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE));
  } finally {
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildZcodeEnv omits the pair when the builtin file is missing', () => {
  const root = mkdtempSync(join(tmpdir(), 'zcode-env-'));
  const previousZcodeHome = process.env.ZCODE_HOME;
  process.env.ZCODE_HOME = join(root, '.zcode');
  try {
    const active = {
      providerId: 'builtin:bigmodel-coding-plan', name: 'B', kind: 'anthropic',
      baseURL: 'https://open.bigmodel.cn/api/anthropic', apiKey: 'k', models: { 'GLM-5.3': {} },
    };
    // personalFile must be redirected too: with a real builtin file present this
    // test would otherwise write a fake-key file into ~/.codemoss of the runner.
    const env = buildZcodeEnv({}, active, { personalFile: join(root, 'personal-provider-config.json') });
    assert.equal(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, undefined);
    assert.equal(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, undefined);
  } finally {
    if (previousZcodeHome === undefined) delete process.env.ZCODE_HOME;
    else process.env.ZCODE_HOME = previousZcodeHome;
    rmSync(root, { recursive: true, force: true });
  }
});
