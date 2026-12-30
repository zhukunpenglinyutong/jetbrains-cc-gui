package com.github.claudecodegui.handler.provider;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Pattern;

/** User-initiated, read-only discovery. Never use a client-supplied destination URI. */
final class ClaudeModelCatalog {
    private static final int MAX_BYTES = 1024 * 1024;
    private static final Pattern MODEL_ID = Pattern.compile("[a-zA-Z0-9_.:/-]{1,180}");
    private static final HttpClient CLIENT = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NEVER)
            .build();

    private ClaudeModelCatalog() {}

    static HttpRequest request(String base, String token) {
        String endpoint = switch (base) {
            case "https://api.deepseek.com/anthropic" -> "https://api.deepseek.com/models";
            case "https://dashscope.aliyuncs.com/apps/anthropic" ->
                    "https://dashscope.aliyuncs.com/compatible-mode/v1/models";
            default -> throw new IllegalArgumentException("Unsupported provider");
        };
        if (token.isBlank() || token.length() > 8192) {
            throw new IllegalArgumentException("Invalid credential");
        }
        return HttpRequest.newBuilder(URI.create(endpoint))
                .timeout(Duration.ofSeconds(10))
                .header("Authorization", "Bearer " + token)
                .GET().build();
    }

    static JsonObject fetch(String base, String token) throws IOException, InterruptedException {
        var response = CLIENT.send(request(base, token), HttpResponse.BodyHandlers.ofInputStream());
        try (InputStream stream = response.body()) {
            return read(response.statusCode(), stream);
        }
    }

    static JsonObject read(int status, InputStream stream) throws IOException {
        if (status != 200) {
            throw new IOException("Catalog request failed");
        }
        byte[] bytes = stream.readNBytes(MAX_BYTES + 1);
        if (bytes.length > MAX_BYTES) {
            throw new IOException("Catalog too large");
        }
        JsonObject body = JsonParser.parseString(new String(bytes, StandardCharsets.UTF_8)).getAsJsonObject();
        Set<String> ids = new TreeSet<>();
        // DeepSeek returns an unpaginated list. Never infer retirement from a partial page.
        JsonElement more = body.get("has_more");
        boolean complete = (more == null || (more.isJsonPrimitive()
                && more.getAsJsonPrimitive().isBoolean() && !more.getAsBoolean()))
                && !body.has("next") && !body.has("next_cursor");
        for (JsonElement item : body.getAsJsonArray("data")) {
            JsonElement id = item.isJsonObject() ? item.getAsJsonObject().get("id") : null;
            if (id == null || !id.isJsonPrimitive() || !id.getAsJsonPrimitive().isString()
                    || !MODEL_ID.matcher(id.getAsString()).matches() || !ids.add(id.getAsString())) {
                complete = false;
            }
        }
        if (ids.isEmpty()) {
            throw new IOException("Empty catalog");
        }
        JsonObject result = new JsonObject();
        JsonArray names = new JsonArray();
        ids.forEach(names::add);
        result.add("ids", names);
        result.addProperty("complete", complete);
        return result;
    }
}
