/**
 * ZCode model catalog for the picker.
 *
 * Models are read from the desktop client's provider registry
 * (~/.zcode/v2/config.json), restricted to the channel currently in effect
 * (setting.json providerFamilyDomain + modelProviderFamilySelectedKeys), so
 * the picker mirrors what the ZCode client itself would bill against.
 * A small static list is the offline fallback.
 */

import {
  readZcodeConfig,
  readZcodeSettings,
  resolveActiveProvider,
  providerModels,
  readBuiltinCatalogModelIds,
  isZhipuHostname,
} from './zcode-config.js';

/** Static last-resort list when no client config is readable. */
export const ZCODE_STATIC_FALLBACK_MODELS = [
  { id: 'GLM-5.3', label: 'GLM-5.3', description: 'ZCode coding model' },
  { id: 'GLM-5.3-Flash', label: 'GLM-5.3 Flash', description: 'ZCode fast coding model' },
  { id: 'GLM-5-Turbo', label: 'GLM-5 Turbo', description: 'ZCode coding model' },
];

/**
 * Pure resolution (testable): pick the picker model list from config.
 * Models present in the CLI 0.18.x builtin catalog (e.g. GLM-5.4) but missing
 * from the desktop client's config.json are merged in so the picker stays
 * complete; catalog order wins for the merged entries.
 */
export function resolveZcodePickerModels({ config = null, settings = null, builtinModelIds = null } = {}) {
  const active = resolveActiveProvider(config, settings);
  if (!active) {
    return { models: ZCODE_STATIC_FALLBACK_MODELS, defaultModel: ZCODE_STATIC_FALLBACK_MODELS[0].id };
  }
  const models = providerModels(active);
  if (models.length === 0) {
    return { models: ZCODE_STATIC_FALLBACK_MODELS, defaultModel: ZCODE_STATIC_FALLBACK_MODELS[0].id };
  }
  // Catalog models are only servable by the merged personal provider for a
  // Zhipu-family endpoint; a third-party provider must never display them.
  const mergeCatalog = Array.isArray(builtinModelIds) && isZhipuHostname(active.baseURL);
  if (mergeCatalog) {
    const known = new Set(models.map((m) => m.id));
    for (const id of builtinModelIds) {
      if (known.has(id)) continue;
      models.push({
        id,
        label: id,
        description: active.name || 'ZCode model',
        contextWindow: null,
        maxOutput: null,
        supportsImages: false,
      });
    }
  }
  return { models, defaultModel: models[0].id };
}

/**
 * Print {success, models, defaultModel} for channel-manager listModels.
 */
export function listModels() {
  try {
    const config = readZcodeConfig();
    const settings = readZcodeSettings();
    if (!config) {
      const { models, defaultModel } = resolveZcodePickerModels({});
      console.log(JSON.stringify({ success: true, models, defaultModel, offline: true }));
      return;
    }
    let builtinModelIds = null;
    try {
      builtinModelIds = readBuiltinCatalogModelIds();
    } catch {
      /* catalog unavailable — picker stays on the config.json list */
    }
    const { models, defaultModel } = resolveZcodePickerModels({ config, settings, builtinModelIds });
    console.log(JSON.stringify({ success: true, models, defaultModel }));
  } catch (err) {
    console.log(JSON.stringify({
      success: false,
      error: err?.message || String(err),
      models: ZCODE_STATIC_FALLBACK_MODELS,
      defaultModel: ZCODE_STATIC_FALLBACK_MODELS[0].id,
    }));
  }
}
