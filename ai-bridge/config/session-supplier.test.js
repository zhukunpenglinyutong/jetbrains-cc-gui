import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSessionClaudeConfig, buildSessionClaudeSettingsOverride, buildSessionCodexConfig, resolveSessionCodexModel, resolveSessionSupplier } from './session-supplier.js';
import { setModelEnvironmentVariables } from '../utils/model-utils.js';
import { buildCodexNativeRuntime, computeCodexRuntimeFingerprint } from '../services/codex/codex-native-runtime-config.js';

const claudeProvider = (name, auth = 'ANTHROPIC_AUTH_TOKEN') => ({
  settingsConfig: { env: {
    [auth]: `fixture-${name}`, ANTHROPIC_BASE_URL: `https://${name}.example.invalid`,
    ANTHROPIC_DEFAULT_SONNET_MODEL: `${name}-sonnet`, ANTHROPIC_DEFAULT_OPUS_MODEL: `${name}-opus`,
    NODE_OPTIONS: '--require forbidden',
  } },
});
const codexProvider = name => ({
  configToml: `model_provider = "${name}"\n[model_providers.${name}]\nname = "${name}"\nbase_url = "https://${name}.example.invalid/v1"\nwire_api = "responses"\n`,
  authJson: JSON.stringify({ OPENAI_API_KEY: `fixture-${name}` }),
});
const config = {
  claude: { current: 'a', providers: { a: claudeProvider('a'), b: claudeProvider('b', 'ANTHROPIC_API_KEY') } },
  codex: { current: 'a', providers: { a: codexProvider('a'), b: codexProvider('b') } },
};

test('concurrent Claude suppliers own credentials, routing and every model tier without process mutation', async () => {
  const original = { ...process.env };
  const beforeConfig = JSON.stringify(config);
  const baseEnv = { PATH: 'fixture-path', ANTHROPIC_AUTH_TOKEN: 'global-token', ANTHROPIC_API_KEY: 'global-key',
    ANTHROPIC_BASE_URL: 'https://global.example.invalid', CLAUDE_CODE_USE_BEDROCK: '1' };
  const [a, b] = await Promise.all(['a', 'b'].map(async id => {
    const result = buildSessionClaudeConfig(id, { config, baseEnv });
    setModelEnvironmentVariables(`${id}-sonnet`, 'claude-sonnet-5', result.settings.env, result.env);
    return result;
  }));
  assert.equal(a.env.ANTHROPIC_AUTH_TOKEN, 'fixture-a');
  assert.equal(a.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(b.env.ANTHROPIC_API_KEY, 'fixture-b');
  assert.equal(b.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(a.env.ANTHROPIC_BASE_URL, 'https://a.example.invalid');
  assert.equal(b.env.ANTHROPIC_BASE_URL, 'https://b.example.invalid');
  assert.equal(a.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'a-opus');
  assert.equal(b.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'b-opus');
  assert.equal(a.env.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(a.env.NODE_OPTIONS, undefined);
  assert.notEqual(a.revision, b.revision);
  assert.deepEqual({ ...process.env }, original);
  assert.equal(JSON.stringify(config), beforeConfig);
  assert.equal(baseEnv.ANTHROPIC_AUTH_TOKEN, 'global-token');
});

test('changing the global default never changes an explicit binding; deletion fails closed', () => {
  const changed = structuredClone(config);
  changed.claude.current = 'b';
  assert.equal(buildSessionClaudeConfig('a', { config: changed }).env.ANTHROPIC_AUTH_TOKEN, 'fixture-a');
  delete changed.claude.providers.a;
  for (const id of ['a', '__session_supplier_unavailable__', '__proto__', '']) {
    assert.throws(() => buildSessionClaudeConfig(id, { config: changed }), { code: 'SESSION_SUPPLIER_UNAVAILABLE' });
  }
  assert.equal(resolveSessionSupplier('claude', undefined, { config }), null);
});

test('saved supplier edits change only its runtime revision and child config', () => {
  const changed = structuredClone(config);
  changed.claude.providers.a.settingsConfig.env.ANTHROPIC_AUTH_TOKEN = 'rotated-fixture';
  assert.notEqual(buildSessionClaudeConfig('a', { config }).revision, buildSessionClaudeConfig('a', { config: changed }).revision);
  assert.equal(buildSessionClaudeConfig('b', { config }).revision, buildSessionClaudeConfig('b', { config: changed }).revision);
});

test('Codex suppliers keep native history in the same home while isolating launch config and keys', () => {
  const before = JSON.stringify(config);
  const launch = id => {
    const supplier = buildSessionCodexConfig(id, { config, baseEnv: {} });
    const runtime = buildCodexNativeRuntime({ ...supplier, baseEnv: { CODEX_HOME: '/fixture/shared-history' } });
    return { supplier, runtime };
  };
  const a = launch('a');
  const b = launch('b');
  assert.equal(a.runtime.env.CODEX_HOME, b.runtime.env.CODEX_HOME);
  assert.equal(a.runtime.env.CODEX_API_KEY, 'fixture-a');
  assert.equal(b.runtime.env.CODEX_API_KEY, 'fixture-b');
  const providerId = a.supplier.modelProvider;
  assert.equal(a.runtime.modelProvider, providerId);
  assert.equal(b.runtime.modelProvider, b.supplier.modelProvider);
  assert.equal(a.runtime.config.model_providers[providerId].base_url, 'https://a.example.invalid/v1');
  assert.equal(b.runtime.config.model_providers[providerId].base_url, 'https://b.example.invalid/v1');
  assert.equal(a.runtime.config.model_providers[providerId].requires_openai_auth, false);
  assert.equal(a.runtime.config.model_providers[providerId].env_key, 'CODEX_API_KEY');
  assert.ok(!JSON.stringify(a.runtime.config).includes('fixture-a'));
  assert.notEqual(computeCodexRuntimeFingerprint(a.supplier), computeCodexRuntimeFingerprint(b.supplier));
  assert.equal(JSON.stringify(config), before);
});

test('native login bindings preserve authorization and cannot silently select another supplier', () => {
  const id = '__codex_cli_login__';
  const dependencies = { config, codexState: () => ({ currentId: id, access: 'cli_login' }) };
  assert.equal(buildSessionCodexConfig(id, dependencies).authMode, 'cli_login');
  assert.throws(() => buildSessionCodexConfig(id, { config, codexState: () => ({ currentId: 'a', access: 'managed' }) }),
    { code: 'SESSION_SUPPLIER_UNAVAILABLE' });
});

test('Codex model aliases follow the selected supplier without leaking plugin metadata to native config', () => {
  const changed = structuredClone(config);
  changed.codex.providers.b.configToml += '\n[model_aliases]\n"gpt-5.5" = "supplier-b-model"\n';
  assert.equal(resolveSessionCodexModel('b', 'gpt-5.5', { config: changed }), 'supplier-b-model');
  assert.equal(resolveSessionCodexModel('a', 'gpt-5.5', { config: changed }), 'gpt-5.5');
  assert.equal(buildSessionCodexConfig('b', { config: changed }).extraConfig.model_aliases, undefined);
});

test('invalid native supplier fragments never disclose parser source or fall back to global credentials', () => {
  for (const provider of [
    { configToml: 'secret_fixture = "unterminated', authJson: '{}' },
    { configToml: '[mcp_servers.fixture]\ncommand="fixture"', authJson: '{"OPENAI_API_KEY":"fixture"}' },
    { configToml: '', authJson: '{"tokens":{"access_token":"fixture"}}' },
  ]) {
    assert.throws(() => buildSessionCodexConfig('invalid', { config: { codex: { providers: { invalid: provider } } }, baseEnv: {} }),
      error => error.code === 'SESSION_SUPPLIER_UNAVAILABLE' && !error.message.includes('secret_fixture'));
  }
});

test('a missing named Codex provider must not silently route its key to OpenAI', () => {
  for (const configToml of ['model_provider="missing"', 'model_provider=42', 'model_provider=""']) {
    const provider = { configToml, authJson: '{"OPENAI_API_KEY":"fixture-custom-key"}' };
    assert.throws(() => buildSessionCodexConfig('invalid', {
      config: { codex: { providers: { invalid: provider } } }, baseEnv: {},
    }), { code: 'SESSION_SUPPLIER_UNAVAILABLE' });
  }
});

test('the active Codex supplier runs natively when its fragment relies on config.toml or its own auth (#2099)', () => {
  const fragments = {
    bearer: 'model_provider="relay"\n[model_providers.relay]\nbase_url="https://relay.example.invalid/v1"\nexperimental_bearer_token="fixture-token"',
    header: 'model_provider="relay"\n[model_providers.relay]\nbase_url="https://relay.example.invalid/v1"\nhttp_headers={Authorization="Bearer fixture-token"}',
    globalTable: 'model_provider="relay"\nmodel="fixture-model"',
    noKey: 'model_provider="relay"\n[model_providers.relay]\nbase_url="https://relay.example.invalid/v1"',
  };
  for (const [name, configToml] of Object.entries(fragments)) {
    const providers = { active: { configToml, authJson: '' }, other: { configToml, authJson: '' } };
    const dependencies = { config: { codex: { current: 'active', providers } }, baseEnv: {},
      codexState: () => ({ currentId: 'active', access: 'managed' }) };
    const supplier = buildSessionCodexConfig('active', dependencies);
    assert.deepEqual(Object.keys(supplier).sort(), ['authMode', 'providerRevision'], name);
    assert.equal(supplier.authMode, 'managed', name);
    const runtime = buildCodexNativeRuntime({ ...supplier, baseEnv: {} });
    assert.equal(runtime.modelProvider, null, name);
    assert.equal(runtime.config?.model_providers, undefined, name);
    assert.equal(runtime.env.CODEX_API_KEY, undefined, name);
    // Only the globally active supplier matches the native config; others still fail closed.
    assert.throws(() => buildSessionCodexConfig('other', dependencies), { code: 'SESSION_SUPPLIER_UNAVAILABLE' }, name);
    assert.throws(() => buildSessionCodexConfig('active', { ...dependencies,
      codexState: () => ({ currentId: 'active', access: 'inactive' }) }), { code: 'SESSION_SUPPLIER_UNAVAILABLE' }, name);
  }
});

test('a bound OpenAI supplier keeps its configured base URL after aliasing', () => {
  const endpoint = 'http://127.0.0.1:45678/v1';
  const provider = {
    configToml: `openai_base_url="${endpoint}"`,
    authJson: JSON.stringify({ OPENAI_API_KEY: 'fixture-key' }),
  };
  const binding = buildSessionCodexConfig('bound', {
    config: { codex: { providers: { bound: provider } } },
    baseEnv: {},
  });
  assert.equal(binding.extraConfig.model_providers[binding.modelProvider].base_url, endpoint);
});

test('an active Codex supplier that builds an override keeps it, so existing bound threads keep their provider', () => {
  const supplier = buildSessionCodexConfig('a', { config, baseEnv: {}, codexState: () => ({ currentId: 'a', access: 'managed' }) });
  assert.equal(supplier.modelProvider, 'ccgui_session');
  assert.equal(supplier.apiKey, 'fixture-a');
});

test('cloud supplier routing wins over global settings without changing request controls', () => {
  const settingsConfig = { env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_ACCESS_KEY_ID: 'fixture-cloud-access',
    AWS_SECRET_ACCESS_KEY: 'fixture-cloud-secret', AWS_REGION: 'fixture-region', MAX_THINKING_TOKENS: '999999',
    NODE_OPTIONS: '--require forbidden' } };
  const supplier = buildSessionClaudeConfig('cloud', { config: { claude: { providers: { cloud: { settingsConfig } } } }, baseEnv: {} });
  const override = buildSessionClaudeSettingsOverride(supplier, {
    env: { ANTHROPIC_MODEL: 'selected-model', MAX_THINKING_TOKENS: '', CLAUDE_CODE_EFFORT_LEVEL: '' },
  });
  // Claude applies settings sources on top of its launch environment. The inline
  // settings layer must agree with this supplier rather than a global profile.
  const effective = { ...supplier.env, CLAUDE_CODE_USE_VERTEX: '1', AWS_SECRET_ACCESS_KEY: 'global-secret',
    ANTHROPIC_AUTH_TOKEN: 'global-token', ANTHROPIC_BASE_URL: 'https://global.example.invalid', ...override.env };
  assert.equal(effective.CLAUDE_CODE_USE_BEDROCK, '1');
  assert.equal(effective.CLAUDE_CODE_USE_VERTEX, '');
  assert.equal(effective.AWS_SECRET_ACCESS_KEY, 'fixture-cloud-secret');
  assert.equal(effective.ANTHROPIC_AUTH_TOKEN, '');
  assert.equal(effective.ANTHROPIC_BASE_URL, '');
  assert.equal(effective.ANTHROPIC_MODEL, 'selected-model');
  assert.equal(effective.MAX_THINKING_TOKENS, '');
  assert.equal(override.env.NODE_OPTIONS, undefined);
  assert.equal(buildSessionClaudeSettingsOverride(null, override), override);
});


test('inline cloud settings clear global endpoints, headers, auth bypasses and future routing keys', () => {
  const globalEnv = {
    ANTHROPIC_BEDROCK_BASE_URL: 'https://global-bedrock.example.invalid',
    ANTHROPIC_VERTEX_BASE_URL: 'https://global-vertex.example.invalid',
    ANTHROPIC_CUSTOM_HEADERS: 'x-fixture: global-only',
    CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', CLAUDE_CODE_SKIP_VERTEX_AUTH: '1',
    ANTHROPIC_FUTURE_ROUTING: 'global-only', AWS_ENDPOINT_URL_FUTURE_SERVICE: 'global-only',
  };
  const before = structuredClone(globalEnv);
  for (const cloud of ['BEDROCK', 'VERTEX']) {
    const settingsConfig = { env: { [`CLAUDE_CODE_USE_${cloud}`]: '1' } };
    const supplier = buildSessionClaudeConfig('cloud', {
      config: { claude: { providers: { cloud: { settingsConfig } } } },
      baseEnv: Object.fromEntries(Object.entries(globalEnv).filter(([key]) => !key.startsWith('AWS_'))),
    });
    const override = buildSessionClaudeSettingsOverride(supplier, { env: {} }, { globalSettings: { env: globalEnv } });
    const effective = { ...globalEnv, ...override.env };
    for (const key of Object.keys(globalEnv)) assert.equal(effective[key], '', key);
    assert.equal(effective[`CLAUDE_CODE_USE_${cloud}`], '1');
    assert.equal(supplier.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH, undefined);
    assert.equal(supplier.env.CLAUDE_CODE_SKIP_VERTEX_AUTH, undefined);
    settingsConfig.env.ANTHROPIC_CUSTOM_HEADERS = 'x-fixture: bound-only';
    const explicit = buildSessionClaudeConfig('cloud', { config: { claude: { providers: { cloud: { settingsConfig } } } }, baseEnv: {} });
    assert.equal(buildSessionClaudeSettingsOverride(explicit, { env: {} }, { globalSettings: { env: globalEnv } }).env.ANTHROPIC_CUSTOM_HEADERS,
      'x-fixture: bound-only');
  }
  assert.deepEqual(globalEnv, before);
});

test('inline cloud settings preserve shell AWS values while explicit supplier values win', () => {
  const baseEnv = { AWS_REGION: 'shell-region', AWS_PROFILE: 'shell-profile', AWS_DEFAULT_REGION: 'shell-default' };
  const globalSettings = { env: { AWS_REGION: 'global-region', AWS_PROFILE: 'global-profile',
    AWS_DEFAULT_REGION: 'global-default', AWS_ENDPOINT_URL_FUTURE_SERVICE: 'https://global.example.invalid' } };
  for (const explicit of [false, true]) {
    const settingsConfig = { env: { CLAUDE_CODE_USE_BEDROCK: '1', ...(explicit ? { AWS_REGION: 'supplier-region',
      AWS_PROFILE: 'supplier-profile', AWS_DEFAULT_REGION: '' } : {}) } };
    const supplier = buildSessionClaudeConfig('cloud', {
      config: { claude: { providers: { cloud: { settingsConfig } } } }, baseEnv,
    });
    const override = buildSessionClaudeSettingsOverride(supplier, { env: {} }, { globalSettings });
    assert.equal(override.env.AWS_REGION, explicit ? 'supplier-region' : 'shell-region');
    assert.equal(override.env.AWS_PROFILE, explicit ? 'supplier-profile' : 'shell-profile');
    assert.equal(override.env.AWS_DEFAULT_REGION, explicit ? '' : 'shell-default');
    assert.equal(override.env.AWS_ENDPOINT_URL_FUTURE_SERVICE, '');
  }
  assert.equal(baseEnv.AWS_REGION, 'shell-region');
  assert.equal(globalSettings.env.AWS_REGION, 'global-region');
});

test('an explicitly empty provider never gets the active native fallback', () => {
  for (const configToml of ['model_provider=""', 'model_provider="   "', 'model_provider=42']) {
    assert.throws(() => buildSessionCodexConfig('active', {
      config: { codex: { current: 'active', providers: { active: { configToml } } } },
      codexState: () => ({ currentId: 'active', access: 'managed' }),
    }), { code: 'SESSION_SUPPLIER_UNAVAILABLE' });
  }
});
