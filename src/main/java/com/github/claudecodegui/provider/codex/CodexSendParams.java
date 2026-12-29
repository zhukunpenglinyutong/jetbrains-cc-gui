package com.github.claudecodegui.provider.codex;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

/** Builds codex.send payloads from the turn identity and the allowed native settings. */
final class CodexSendParams {
    private CodexSendParams() {
    }

    static JsonObject build(
            String channelId,
            String sessionEpoch,
            String clientMessageId,
            String message,
            String threadId,
            String cwd,
            String permissionMode,
            String model,
            String reasoningEffort,
            String serviceTier,
            JsonArray attachments,
            JsonObject nativeSettings
    ) {
        JsonObject params = new JsonObject();
        params.addProperty("channelId", channelId);
        params.addProperty("sessionEpoch", sessionEpoch);
        params.addProperty("clientMessageId", clientMessageId);
        params.addProperty("message", message);
        params.addProperty("threadId", threadId != null ? threadId : "");
        params.addProperty("cwd", cwd != null ? cwd : "");
        params.addProperty("permissionMode", permissionMode != null ? permissionMode : "");
        params.addProperty("model", model != null ? model : "");
        params.addProperty("reasoningEffort", reasoningEffort != null ? reasoningEffort : "medium");
        params.addProperty("serviceTier", serviceTier != null ? serviceTier : "");
        // Managed credentials never travel per request: the daemon resolves them
        // from its sanitized environment (config.toml env_key). See
        // codex-native-runtime-config.js.
        if (attachments != null && attachments.size() > 0) {
            params.add("attachments", attachments);
        }
        addNativeSettings(params, nativeSettings);
        return params;
    }

    private static void addNativeSettings(JsonObject params, JsonObject nativeSettings) {
        if (nativeSettings != null) {
            copyNativeSetting(nativeSettings, params, "collaborationMode");
            copyNativeSetting(nativeSettings, params, "approvalPreset");
            copyNativeSetting(nativeSettings, params, "sandboxSelection");
            if (nativeSettings.has("cwdExplicit")) {
                params.add("cwdExplicit", nativeSettings.get("cwdExplicit").deepCopy());
            }
            if (nativeSettings.has("skills") && nativeSettings.get("skills").isJsonArray()) {
                params.add("skills", nativeSettings.getAsJsonArray("skills").deepCopy());
            }
            if (nativeSettings.has("additionalContext") && nativeSettings.get("additionalContext").isJsonObject()) {
                params.add("additionalContext", nativeSettings.getAsJsonObject("additionalContext").deepCopy());
            }
        }
    }

    private static void copyNativeSetting(JsonObject source, JsonObject target, String key) {
        if (source.has(key) && source.get(key).isJsonPrimitive()) {
            String value = source.get(key).getAsString();
            if (value != null && !value.trim().isEmpty()) {
                target.addProperty(key, value.trim());
            }
        }
    }
}
