package com.github.claudecodegui.hooks;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;

import java.util.Set;
import java.util.regex.Pattern;

/** Redacts catalog data without changing the hook definitions used for identity and toggles. */
final class HookCatalogSanitizer {

    private static final Gson CLAUDE_GSON = new Gson();
    private static final Set<String> CLAUDE_FIELDS = Set.of("type", "command", "matcher", "hooks");
    private static final String SECRET_NAME =
            "(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|credential)";
    private static final String ASSIGNMENT_PREFIX =
            "(?<![\\w-])(?=[\\w-]*" + SECRET_NAME + ")[\\w-]++\\s*(?::|=|\\\\u003d)\\s*";
    private static final String BEARER_PREFIX = "\\bBearer\\s+";
    private static final Pattern SECRET_ASSIGNMENT = Pattern.compile("(?i)" + ASSIGNMENT_PREFIX);
    private static final Pattern BEARER_TOKEN = Pattern.compile("(?i)(" + BEARER_PREFIX + ")[A-Za-z0-9._~+/=-]+");
    // Claude historically escaped HTML in metadata but used literal markers in masked command text.
    private static final Pattern CLAUDE_TEXT_MARKER = Pattern.compile(
            "((?i:" + ASSIGNMENT_PREFIX + "|" + BEARER_PREFIX + "))\\\\u003credacted\\\\u003e");
    private static final Pattern SENSITIVE_FIELD_NAME = Pattern.compile("(?i)" + SECRET_NAME);
    private static final Pattern TOKEN_METADATA = Pattern.compile(
            "(?i)tokenizer|token[_-]?(?:count|limit)|(?:max[_-]?)?(?:input|output|total)[_-]?tokens|max[_-]?tokens");

    private enum Target { EXTENSION, PREVIEW }

    private HookCatalogSanitizer() {
    }

    static JsonObject extensions(JsonObject hook) {
        JsonObject extensions = new JsonObject();
        for (String key : hook.keySet()) {
            if (!CLAUDE_FIELDS.contains(key)) {
                extensions.add(key, sanitizeValue(key, hook.get(key), Target.EXTENSION));
            }
        }
        return extensions;
    }

    static String claudePreview(JsonObject hook) {
        JsonElement sanitized = sanitizeValue("", hook, Target.PREVIEW);
        return CLAUDE_TEXT_MARKER.matcher(CLAUDE_GSON.toJson(sanitized)).replaceAll("$1<redacted>");
    }

    static String codexPreview(String handlerJson) {
        // CodexHookToml emits compact JSON for both formats, including nulls and unescaped HTML.
        JsonElement sanitized = sanitizeValue("", JsonParser.parseString(handlerJson), Target.PREVIEW);
        return sanitized.toString();
    }

    private static JsonElement sanitizeValue(String field, JsonElement value, Target target) {
        if (target == Target.PREVIEW && value.isJsonNull()) {
            return value;
        }
        // Keep the existing extension policy. In previews, token counts and tokenizer names are metadata.
        if (SENSITIVE_FIELD_NAME.matcher(field).find()
                && !(target == Target.PREVIEW && TOKEN_METADATA.matcher(field).matches())) {
            return new JsonPrimitive("<redacted>");
        }
        if (value.isJsonObject()) {
            JsonObject sanitized = new JsonObject();
            for (var entry : value.getAsJsonObject().entrySet()) {
                sanitized.add(entry.getKey(), sanitizeValue(entry.getKey(), entry.getValue(), target));
            }
            return sanitized;
        }
        if (value.isJsonArray()) {
            JsonArray sanitized = new JsonArray();
            for (JsonElement element : value.getAsJsonArray()) {
                sanitized.add(sanitizeValue("", element, target));
            }
            return sanitized;
        }
        // Filter decoded values so escaped whitespace is recognized and matches cannot cross JSON boundaries.
        if (value.isJsonPrimitive() && value.getAsJsonPrimitive().isString()) {
            return new JsonPrimitive(sanitizeText(value.getAsString()));
        }
        return value.deepCopy();
    }

    static String sanitizeText(String value) {
        if (value == null || value.isEmpty()) {
            return value;
        }
        var assignment = SECRET_ASSIGNMENT.matcher(value);
        StringBuilder sanitized = new StringBuilder();
        int offset = 0;
        while (assignment.find(offset)) {
            sanitized.append(value, offset, assignment.end()).append("<redacted>");
            offset = endOfValue(value, assignment.end());
        }
        sanitized.append(value, offset, value.length());
        return BEARER_TOKEN.matcher(sanitized).replaceAll("$1<redacted>");
    }

    /** Only an unquoted, unescaped delimiter ends an assignment. Hide an unterminated value in full. */
    private static int endOfValue(String text, int start) {
        char quote = 0;
        for (int i = start; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c == '\\') {
                i++;
            } else if (quote != 0) {
                if (c == quote) {
                    quote = 0;
                }
            } else if (c == '\'' || c == '"') {
                quote = c;
            } else if (c == ',' || c == ';' || c == '\r' || c == '\n') {
                return i;
            }
        }
        return text.length();
    }
}
