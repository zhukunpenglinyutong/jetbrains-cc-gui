package com.github.claudecodegui.provider.pi;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.util.HashMap;
import java.util.Map;

/**
 * Context windows of the models PI reports, keyed by {@code provider/model}.
 *
 * <p>PI session files record only the model id, never its context window, so the registry is
 * filled from the model list the plugin fetches ({@code pi --list-models}). It stays empty
 * until that list has been fetched once in this IDE run.</p>
 */
public final class PiContextWindows {

    private static volatile Map<String, Integer> windows = Map.of();

    private PiContextWindows() {
    }

    /**
     * Replace the registry from a {@code listModels} payload. A payload that failed or carries no
     * model with a positive {@code contextWindow} keeps the previous registry.
     *
     * @param listModelsPayload JSON returned by the PI {@code listModels} command
     */
    public static void update(JsonObject listModelsPayload) {
        if (listModelsPayload == null) {
            return;
        }
        JsonElement success = listModelsPayload.get("success");
        if (success != null && success.isJsonPrimitive() && success.getAsJsonPrimitive().isBoolean()
                && !success.getAsBoolean()) {
            return;
        }
        JsonElement list = listModelsPayload.get("models");
        if (list == null || !list.isJsonArray()) {
            return;
        }
        Map<String, Integer> next = new HashMap<>();
        JsonArray models = list.getAsJsonArray();
        for (JsonElement el : models) {
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject model = el.getAsJsonObject();
            JsonElement id = model.get("id");
            JsonElement window = model.get("contextWindow");
            if (id == null || !id.isJsonPrimitive() || window == null || !window.isJsonPrimitive()
                    || !window.getAsJsonPrimitive().isNumber()) {
                continue;
            }
            double tokens = window.getAsDouble();
            if (id.getAsString().isBlank() || !(tokens >= 1) || tokens > Integer.MAX_VALUE) {
                continue;
            }
            next.put(id.getAsString(), (int) tokens);
        }
        if (!next.isEmpty()) {
            windows = Map.copyOf(next);
        }
    }

    /**
     * Look up the context window of one PI model.
     *
     * @param model PI model id such as {@code strata/qwen4-35b-a3b-ud-iq4_xs}
     * @return the model's context window in tokens, or null when unknown
     */
    public static Integer resolve(String model) {
        return model == null ? null : windows.get(model);
    }

    /** Empty the registry between tests. */
    public static void reset() {
        windows = Map.of();
    }
}
