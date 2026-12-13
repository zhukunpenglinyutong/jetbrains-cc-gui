package com.github.claudecodegui.settings;

import com.github.claudecodegui.session.SessionState;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;

import java.util.List;

/** Shared persisted settings and provider selection for prompt enhancement and commit messages. */
record AiFeatureConfig(String manualProvider, JsonObject models) {
    private static final String PROVIDER_KEY = "provider";
    private static final String MODELS_KEY = "models";
    private static final String EFFECTIVE_PROVIDER_KEY = "effectiveProvider";
    private static final String RESOLUTION_SOURCE_KEY = "resolutionSource";
    private static final String AVAILABILITY_KEY = "availability";
    static final String PROVIDER_CLAUDE = "claude";
    static final String PROVIDER_CODEX = "codex";
    private static final String PROVIDER_GROK = "grok";
    private static final String PROVIDER_KIMI = "kimi";
    private static final String PROVIDER_OPENCODE = "opencode";
    private static final String PROVIDER_PI = "pi";
    private static final String PROVIDER_OMP = "omp";
    private static final String PROVIDER_MINIMAX = "minimax";
    private static final String PROVIDER_ZCODE = "zcode";
    /** Same order as webview AVAILABLE_PROVIDERS / chat CLI selector. */
    static final List<String> PROVIDERS = List.of(
            PROVIDER_CLAUDE,
            PROVIDER_CODEX,
            PROVIDER_GROK,
            PROVIDER_KIMI,
            PROVIDER_OPENCODE,
            PROVIDER_PI,
            PROVIDER_OMP,
            PROVIDER_MINIMAX,
            PROVIDER_ZCODE
    );
    private static final String RESOLUTION_MANUAL = "manual";
    private static final String RESOLUTION_AUTO = "auto";
    private static final String RESOLUTION_UNAVAILABLE = "unavailable";
    private static final String DEFAULT_GROK_MODEL = "grok";
    private static final String DEFAULT_KIMI_MODEL = "auto";
    private static final String DEFAULT_OPENCODE_MODEL = "opencode-default";
    private static final String DEFAULT_PI_MODEL = "auto";
    private static final String DEFAULT_OMP_MODEL = "auto";
    private static final String DEFAULT_MINIMAX_MODEL = "auto";
    private static final String DEFAULT_ZCODE_MODEL = "auto";

    static JsonObject modelsFromLegacyClaudeCodex(String claudeModel, String codexModel) {
        JsonObject models = new JsonObject();
        if (claudeModel != null) {
            models.addProperty(PROVIDER_CLAUDE, claudeModel);
        }
        if (codexModel != null) {
            models.addProperty(PROVIDER_CODEX, codexModel);
        }
        return models;
    }

    static AiFeatureConfig parse(JsonObject featureConfig, String defaultClaudeModel, String defaultCodexModel) {
        String manualProvider = normalizeProvider(
                featureConfig.has(PROVIDER_KEY) && !featureConfig.get(PROVIDER_KEY).isJsonNull()
                        ? featureConfig.get(PROVIDER_KEY).getAsString()
                        : null
        );
        JsonObject models = normalizedModels(featureConfig, defaultClaudeModel, defaultCodexModel);
        return new AiFeatureConfig(manualProvider, models);
    }

    JsonObject resolve(JsonObject availability, String preferredProvider) {
        ResolvedAiFeatureProvider resolvedProvider = resolveProvider(
                manualProvider, availability, preferredProvider);

        JsonObject response = new JsonObject();
        if (manualProvider == null) {
            response.add(PROVIDER_KEY, JsonNull.INSTANCE);
        } else {
            response.addProperty(PROVIDER_KEY, manualProvider);
        }
        response.add(MODELS_KEY, models);
        if (resolvedProvider.effectiveProvider == null) {
            response.add(EFFECTIVE_PROVIDER_KEY, JsonNull.INSTANCE);
        } else {
            response.addProperty(EFFECTIVE_PROVIDER_KEY, resolvedProvider.effectiveProvider);
        }
        response.addProperty(RESOLUTION_SOURCE_KEY, resolvedProvider.resolutionSource);
        response.add(AVAILABILITY_KEY, availability);
        return response;
    }

    static String update(
            JsonObject featureConfig,
            String provider,
            JsonObject incomingModels,
            String defaultClaudeModel,
            String defaultCodexModel
    ) {
        String normalizedProvider = normalizeProvider(provider);
        if (normalizedProvider == null) {
            featureConfig.add(PROVIDER_KEY, JsonNull.INSTANCE);
        } else {
            featureConfig.addProperty(PROVIDER_KEY, normalizedProvider);
        }

        // Start from previously saved models (so partial updates don't wipe CLI models),
        // then overlay the incoming map, then fill defaults for any missing keys.
        JsonObject merged = normalizedModels(featureConfig, defaultClaudeModel, defaultCodexModel);
        if (incomingModels != null) {
            for (String key : PROVIDERS) {
                if (incomingModels.has(key) && !incomingModels.get(key).isJsonNull()) {
                    JsonElement el = incomingModels.get(key);
                    if (el.isJsonPrimitive()) {
                        String fallback = defaultModelForProvider(key, defaultClaudeModel, defaultCodexModel);
                        merged.addProperty(key, normalizeModel(el.getAsString(), fallback));
                    }
                }
            }
        }
        featureConfig.add(MODELS_KEY, merged);

        return normalizedProvider;
    }

    private static JsonObject normalizedModels(
            JsonObject featureConfig,
            String defaultClaudeModel,
            String defaultCodexModel
    ) {
        JsonObject defaults = defaultModels(defaultClaudeModel, defaultCodexModel);
        if (featureConfig == null
                || !featureConfig.has(MODELS_KEY)
                || !featureConfig.get(MODELS_KEY).isJsonObject()) {
            return defaults;
        }
        JsonObject rawModels = featureConfig.getAsJsonObject(MODELS_KEY);
        JsonObject models = new JsonObject();
        for (String provider : PROVIDERS) {
            String fallback = defaultModelForProvider(provider, defaultClaudeModel, defaultCodexModel);
            String raw = null;
            if (rawModels.has(provider) && !rawModels.get(provider).isJsonNull()) {
                try {
                    raw = rawModels.get(provider).getAsString();
                } catch (Exception ignored) {
                    raw = null;
                }
            }
            // Self-heal persisted retired Claude model ids (e.g. a config saved while
            // the default was claude-sonnet-4-6 keeps that dead id forever; every
            // generation then fails with an empty/failed response - #1693, see #1678).
            if (PROVIDER_CLAUDE.equals(provider)) {
                raw = SessionState.normalizeRetiredModelId(raw);
            }
            models.addProperty(provider, normalizeModel(raw, fallback));
        }
        return models;
    }

    private static JsonObject defaultModels(String defaultClaudeModel, String defaultCodexModel) {
        JsonObject models = new JsonObject();
        for (String provider : PROVIDERS) {
            models.addProperty(provider, defaultModelForProvider(provider, defaultClaudeModel, defaultCodexModel));
        }
        return models;
    }

    private static String defaultModelForProvider(String provider, String defaultClaudeModel, String defaultCodexModel) {
        if (PROVIDER_CLAUDE.equals(provider)) {
            return defaultClaudeModel;
        }
        if (PROVIDER_CODEX.equals(provider)) {
            return defaultCodexModel;
        }
        if (PROVIDER_GROK.equals(provider)) {
            return DEFAULT_GROK_MODEL;
        }
        if (PROVIDER_KIMI.equals(provider)) {
            return DEFAULT_KIMI_MODEL;
        }
        if (PROVIDER_OPENCODE.equals(provider)) {
            return DEFAULT_OPENCODE_MODEL;
        }
        if (PROVIDER_PI.equals(provider)) {
            return DEFAULT_PI_MODEL;
        }
        if (PROVIDER_OMP.equals(provider)) {
            return DEFAULT_OMP_MODEL;
        }
        if (PROVIDER_MINIMAX.equals(provider)) {
            return DEFAULT_MINIMAX_MODEL;
        }
        if (PROVIDER_ZCODE.equals(provider)) {
            return DEFAULT_ZCODE_MODEL;
        }
        return defaultClaudeModel;
    }

    private static ResolvedAiFeatureProvider resolveProvider(
            String manualProvider,
            JsonObject availability,
            String preferredProvider
    ) {
        if (manualProvider != null) {
            boolean manualProviderAvailable = availability.has(manualProvider)
                    && availability.get(manualProvider).getAsBoolean();
            if (manualProviderAvailable) {
                return new ResolvedAiFeatureProvider(manualProvider, RESOLUTION_MANUAL);
            }
            return new ResolvedAiFeatureProvider(null, RESOLUTION_UNAVAILABLE);
        }
        // Auto mode: follow current chat provider when available, then Codex → Claude → other CLIs.
        String preferred = normalizeProvider(preferredProvider);
        if (preferred != null
                && availability.has(preferred)
                && availability.get(preferred).getAsBoolean()) {
            return new ResolvedAiFeatureProvider(preferred, RESOLUTION_AUTO);
        }
        if (availability.has(PROVIDER_CODEX) && availability.get(PROVIDER_CODEX).getAsBoolean()) {
            return new ResolvedAiFeatureProvider(PROVIDER_CODEX, RESOLUTION_AUTO);
        }
        if (availability.has(PROVIDER_CLAUDE) && availability.get(PROVIDER_CLAUDE).getAsBoolean()) {
            return new ResolvedAiFeatureProvider(PROVIDER_CLAUDE, RESOLUTION_AUTO);
        }
        for (String provider : PROVIDERS) {
            if (PROVIDER_CLAUDE.equals(provider) || PROVIDER_CODEX.equals(provider)) {
                continue;
            }
            if (availability.has(provider) && availability.get(provider).getAsBoolean()) {
                return new ResolvedAiFeatureProvider(provider, RESOLUTION_AUTO);
            }
        }
        return new ResolvedAiFeatureProvider(null, RESOLUTION_UNAVAILABLE);
    }

    private static String normalizeProvider(String provider) {
        if (provider == null) {
            return null;
        }
        String normalized = provider.trim().toLowerCase();
        if (normalized.isEmpty()) {
            return null;
        }
        for (String known : PROVIDERS) {
            if (known.equals(normalized)) {
                return normalized;
            }
        }
        return null;
    }

    private static String normalizeModel(String model, String defaultValue) {
        if (model == null) {
            return defaultValue;
        }
        String normalized = model.trim();
        return normalized.isEmpty() ? defaultValue : normalized;
    }

    private record ResolvedAiFeatureProvider(String effectiveProvider, String resolutionSource) {}
}
