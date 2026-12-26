package com.github.claudecodegui.settings;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/** Opaque comparison tokens keep filesystem paths and unmodelled options out of the editor. */
final class McpConfigGuard {
    private static final Gson GSON = new Gson();

    private McpConfigGuard() {}

    static String token(Object... parts) {
        try {
            byte[] bytes = GSON.toJson(parts).getBytes(StandardCharsets.UTF_8);
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    static String revision(Object value) {
        if (value instanceof JsonObject object) {
            return revision(object.asMap());
        }
        if (value instanceof JsonArray array) {
            return revision(array.asList());
        }
        if (value instanceof Map<?, ?> map) {
            Map<String, String> fields = new TreeMap<>();
            map.forEach((key, item) -> fields.put(key.toString(), revision(item)));
            return token(fields);
        }
        if (value instanceof List<?> list) {
            return token(list.stream().map(McpConfigGuard::revision).toList());
        }
        return token(value == null ? null : value.getClass().getName(), String.valueOf(value));
    }

    static void checkSource(JsonObject request, String source) {
        if (request.has("sourceToken") && !source.equals(request.get("sourceToken").getAsString())) {
            throw new IllegalStateException("MCP configuration source changed. Reload before editing.");
        }
    }

    static void validate(JsonObject spec) {
        if (spec == null) {
            return;
        }
        validateName(spec);
        for (String key : List.of("args", "env_vars")) {
            JsonElement value = spec.get(key);
            if (value != null && (!value.isJsonArray() || !value.getAsJsonArray().asList().stream().allMatch(McpConfigGuard::isString))) {
                throw new IllegalArgumentException("Expected a string array for MCP " + key);
            }
        }
        for (String key : List.of("env", "headers", "http_headers", "env_http_headers")) {
            JsonElement value = spec.get(key);
            if (value != null && (!value.isJsonObject()
                    || !value.getAsJsonObject().asMap().values().stream().allMatch(McpConfigGuard::isString))) {
                throw new IllegalArgumentException("Expected a string map for MCP " + key);
            }
        }
    }

    static void validateName(JsonObject row) {
        if (row.has("name") && !isString(row.get("name"))) {
            throw new IllegalArgumentException("Expected a string for MCP name");
        }
    }

    static boolean isString(JsonElement value) {
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString();
    }
}
