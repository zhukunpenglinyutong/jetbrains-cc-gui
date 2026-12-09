import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveZcodePickerModels,
  ZCODE_STATIC_FALLBACK_MODELS,
} from './models-service.js';

test('models come from the active provider entry', () => {
  const { models, defaultModel } = resolveZcodePickerModels({
    config: {
      provider: {
        'builtin:bigmodel-coding-plan': {
          kind: 'anthropic',
          name: 'BigModel',
          enabled: true,
          options: { baseURL: 'https://open.bigmodel.cn/api/anthropic', apiKey: 'k' },
          models: { 'GLM-5.3': { name: 'GLM-5.3' }, 'GLM-5-Turbo': {} },
        },
      },
    },
    settings: {
      providerFamilyDomain: 'bigmodel',
      modelProviderFamilySelectedKeys: { bigmodel: 'coding-plan:builtin:bigmodel-coding-plan' },
    },
  });
  assert.deepEqual(models.map((m) => m.id), ['GLM-5.3', 'GLM-5-Turbo']);
  assert.equal(defaultModel, 'GLM-5.3');
});

test('missing config falls back to the static list', () => {
  const { models, defaultModel } = resolveZcodePickerModels({ config: null, settings: null });
  assert.deepEqual(models, ZCODE_STATIC_FALLBACK_MODELS);
  assert.equal(defaultModel, ZCODE_STATIC_FALLBACK_MODELS[0].id);
});

test('builtin catalog models are merged into the picker list', () => {
  const config = { provider: { 'builtin:bigmodel-coding-plan': {
    kind: 'anthropic', options: { apiKey: 'k', baseURL: 'https://open.bigmodel.cn/api/anthropic' },
    models: { 'GLM-5.3': { limit: { context: 200000 } } },
  } } };
  const settings = { providerFamilyDomain: 'bigmodel', modelProviderFamilySelectedKeys: { bigmodel: 'preset:bigmodel-coding-plan' } };
  const { models, defaultModel } = resolveZcodePickerModels({
    config, settings,
    builtinModelIds: ['GLM-5.4', 'GLM-5.3'], // 5.3 already present — must not duplicate
  });
  assert.deepEqual(models.map((m) => m.id), ['GLM-5.3', 'GLM-5.4']);
  assert.equal(defaultModel, 'GLM-5.3');
  assert.equal(models[1].label, 'GLM-5.4');
});

test('third-party providers never display catalog models', () => {
  const config = { provider: { 'thirdparty:abc': {
    kind: 'anthropic', options: { apiKey: 'k', baseURL: 'https://api.example.com/v1' },
    models: { 'claude-sonnet': {} },
  } } };
  const settings = null;
  const { models } = resolveZcodePickerModels({
    config, settings,
    builtinModelIds: ['GLM-5.4', 'GLM-5.3'],
  });
  assert.deepEqual(models.map((m) => m.id), ['claude-sonnet']); // no GLM ids leaked in
});
