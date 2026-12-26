package com.github.claudecodegui.bridge;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonSyntaxException;

/** Decodes errors sent on a single bridge stdout line. */
public record ProcessErrorMarker(String message, boolean cancelled) {

    private static final Gson GSON = new Gson();

    public static ProcessErrorMarker decodePayload(String rawPayload) {
        String payload = rawPayload.trim();
        if (payload.startsWith("{")) {
            try {
                JsonObject object = GSON.fromJson(payload, JsonObject.class);
                JsonElement error = object.get("error");
                if (error != null && error.isJsonPrimitive()) {
                    JsonElement cancelled = object.get("cancelled");
                    return new ProcessErrorMarker(error.getAsString(),
                            cancelled != null && cancelled.isJsonPrimitive()
                                    && cancelled.getAsJsonPrimitive().isBoolean() && cancelled.getAsBoolean());
                }
            } catch (JsonSyntaxException ignored) {
                // Older bridge scripts emit plain text, which can also start with a brace.
            }
        }
        return new ProcessErrorMarker(payload, false);
    }
}
