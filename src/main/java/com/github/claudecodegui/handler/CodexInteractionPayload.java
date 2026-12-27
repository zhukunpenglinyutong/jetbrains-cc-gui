package com.github.claudecodegui.handler;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import java.util.Set;

/** Wire values for native interactions. Routing and async completion stay with the handler. */
final class CodexInteractionPayload {
    private static final Gson GSON = new Gson();

    private CodexInteractionPayload() { }

    static String serialize(JsonObject result) {
        return GSON.toJson(result);
    }

    static JsonObject parseObject(String content) {
        try {
            return content == null || content.trim().isEmpty()
                    ? new JsonObject() : GSON.fromJson(content, JsonObject.class);
        } catch (Exception e) {
            return null;
        }
    }

    static String stringValue(JsonObject object, String name) {
        return object != null && object.has(name) && !object.get(name).isJsonNull()
                ? object.get(name).getAsString() : null;
    }

    static String nonEmpty(String preferred, String fallback) {
        return preferred == null || preferred.trim().isEmpty() ? fallback : preferred;
    }

    static JsonObject errorResult(String message) {
        JsonObject result = new JsonObject();
        result.addProperty("error", message);
        return result;
    }

    /** Keep the original request separate from the effective settings sent to the bridge. */
    record SettingsRequest(JsonObject requested, String requestId, String permissionMode) {
        static SettingsRequest fromPayload(JsonObject payload, String requestId) {
            JsonObject settings = payload.has("settings") && payload.get("settings").isJsonObject()
                    ? payload.getAsJsonObject("settings") : new JsonObject();
            String mode = nonEmpty(stringValue(settings, "permissionMode"), stringValue(payload, "permissionMode"));
            return new SettingsRequest(settings, requestId, mode);
        }

        JsonObject effective(String sessionMode) {
            JsonObject copy = requested.deepCopy();
            String mode = nonEmpty(permissionMode, sessionMode);
            if (mode != null && !mode.trim().isEmpty()) {
                copy.addProperty("permissionMode", mode.trim());
            }
            return copy;
        }

        JsonObject acknowledgement(JsonObject result) {
            JsonObject response = result == null
                    ? errorResult("Codex settings update returned no acknowledgement") : result.deepCopy();
            response.addProperty("requestType", "codex_update_settings");
            response.add("requestedSettings", requested.deepCopy());
            if (requestId != null) {
                response.addProperty("requestId", requestId);
            }
            return response;
        }
    }

    /** Invalid native choices return just the validation error, without a settings acknowledgement. */
    record NativePreference(SettingsRequest request, String error) { }

    static NativePreference nativePreference(String type, String content) {
        JsonObject settings = new JsonObject();
        if ("set_codex_collaboration_mode".equals(type)) {
            String mode = content == null ? "default" : content.trim();
            if (!"plan".equals(mode) && !"default".equals(mode)) {
                return new NativePreference(null, "Unsupported collaboration mode");
            }
            settings.addProperty("collaborationMode", mode);
        } else if ("set_codex_approval_preset".equals(type)) {
            String preset = content == null ? "request" : content.trim();
            if (!Set.of("request", "auto", "sandboxed-auto", "full-access").contains(preset)) {
                return new NativePreference(null, "Unsupported approval preset");
            }
            settings.addProperty("approvalPreset", preset);
        } else {
            JsonObject selection = parseObject(content);
            JsonElement value = selection == null ? null : selection.get("selection");
            // Gson also coerces single-element arrays to strings. Require an explicit policy string.
            if (!(value instanceof JsonPrimitive policy) || !policy.isString()
                    || !Set.of("read-only", "workspace-write", "danger-full-access").contains(policy.getAsString())) {
                return new NativePreference(null, "Unsupported sandbox selection");
            }
            settings.add("sandboxSelection", policy);
            if (selection.has("source")) {
                settings.add("sandboxSource", selection.get("source"));
            }
        }
        return new NativePreference(new SettingsRequest(settings, null, null), null);
    }
}
