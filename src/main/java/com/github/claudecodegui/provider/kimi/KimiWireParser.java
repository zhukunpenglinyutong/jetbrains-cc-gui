package com.github.claudecodegui.provider.kimi;

import com.github.claudecodegui.provider.common.HistoryMessages;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.util.ArrayList;
import java.util.List;

/** Rebuilds one Kimi transcript in wire order. Each read owns its own generated IDs. */
final class KimiWireParser {

    private static final int MAX_TOOL_RESULT_CHARS = 20_000;

    private final List<JsonObject> messages = new ArrayList<>();
    private int counter;

    List<JsonObject> messages() {
        return messages;
    }

    // Session summaries count user appends and nonblank assistant text only.
    static boolean countsForSummary(String line) {
        JsonObject row = parseLine(line);
        String type = text(row, "type");
        if ("context.append_message".equals(type)) {
            return "user".equals(text(object(row, "message"), "role"));
        }
        if (!"context.append_loop_event".equals(type)) {
            return false;
        }
        JsonObject event = object(row, "event");
        if (!"content.part".equals(text(event, "type"))) {
            return false;
        }
        JsonObject part = object(event, "part");
        String body = text(part, "text");
        return "text".equals(text(part, "type")) && body != null && !body.isBlank();
    }

    void append(String line) {
        JsonObject row = parseLine(line);
        String type = text(row, "type");
        if ("context.append_message".equals(type)) {
            appendUser(object(row, "message"));
        } else if ("context.append_loop_event".equals(type)) {
            appendLoopEvent(object(row, "event"));
        } else if ("turn.prompt".equals(type)) {
            appendPrompt(row.get("input"));
        }
    }

    private static JsonObject parseLine(String line) {
        String trimmed = line.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        try {
            return JsonParser.parseString(trimmed).getAsJsonObject();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static JsonObject object(JsonObject parent, String key) {
        JsonElement value = parent.get(key);
        return value != null && value.isJsonObject() ? value.getAsJsonObject() : null;
    }

    private void appendUser(JsonObject message) {
        // Assistant snapshots duplicate the content streamed via loop events.
        if (!"user".equals(text(message, "role"))) {
            return;
        }
        String body = extractContentText(message.get("content"));
        if (!body.isBlank()) {
            messages.add(HistoryMessages.userText(body, "kimi-user-" + ++counter));
        }
    }

    private void appendPrompt(JsonElement input) {
        // Some CLI versions only record turn.prompt. A preceding user row takes priority.
        if (input == null || !input.isJsonArray()) {
            return;
        }
        if (!messages.isEmpty() && "user".equals(text(messages.get(messages.size() - 1), "type"))) {
            return;
        }
        String body = extractContentText(input);
        if (!body.isBlank()) {
            messages.add(HistoryMessages.userText(body, "kimi-prompt-" + ++counter));
        }
    }

    private void appendLoopEvent(JsonObject event) {
        String type = text(event, "type");
        if ("content.part".equals(type)) {
            appendContent(object(event, "part"));
        } else if ("tool.call".equals(type)) {
            appendToolCall(event);
        } else if ("tool.result".equals(type)) {
            appendToolResult(event);
        }
    }

    private void appendContent(JsonObject part) {
        String type = text(part, "type");
        if ("think".equals(type)) {
            String think = text(part, "think");
            if (think != null && !think.isBlank()) {
                messages.add(HistoryMessages.assistantThinking(think, "kimi-think-" + ++counter));
            }
        } else if ("text".equals(type)) {
            String body = text(part, "text");
            if (body != null && !body.isBlank()) {
                messages.add(HistoryMessages.assistantText(body, "kimi-text-" + ++counter));
            }
        }
    }

    private void appendToolCall(JsonObject event) {
        String callId = firstNonBlank(text(event, "toolCallId"), text(event, "uuid"));
        String name = text(event, "name");
        if (name == null || name.isBlank()) {
            name = "tool";
        }
        messages.add(HistoryMessages.toolUse(toolId(callId), name, object(event, "args")));
    }

    private void appendToolResult(JsonObject event) {
        String callId = toolId(text(event, "toolCallId"));
        String content = extractToolResultContent(event.get("result"));
        JsonObject result = object(event, "result");
        boolean isError = hasErrorFlag(event) || (result != null && hasErrorFlag(result));
        messages.add(HistoryMessages.toolResult(callId, truncate(content, MAX_TOOL_RESULT_CHARS), isError));
    }

    private String toolId(String id) {
        // A provider ID consumes no generated ID, keeping later message UUIDs stable.
        return id == null || id.isBlank() ? "kimi-tool-" + ++counter : id;
    }

    private static String extractContentText(JsonElement content) {
        if (content == null || content.isJsonNull()) {
            return "";
        }
        if (content.isJsonPrimitive()) {
            return content.getAsString();
        }
        if (!content.isJsonArray()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (JsonElement el : content.getAsJsonArray()) {
            if (el.isJsonPrimitive()) {
                if (sb.length() > 0) {
                    sb.append('\n');
                }
                sb.append(el.getAsString());
                continue;
            }
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject block = el.getAsJsonObject();
            String type = text(block, "type");
            if ("text".equals(type) || type == null || type.isEmpty()) {
                String t = text(block, "text");
                if (t != null && !t.isEmpty()) {
                    if (sb.length() > 0) {
                        sb.append('\n');
                    }
                    sb.append(t);
                }
            }
        }
        return sb.toString();
    }

    private static boolean hasErrorFlag(JsonObject value) {
        JsonElement error = value.get("error");
        return Boolean.parseBoolean(text(value, "isError")) || Boolean.parseBoolean(text(value, "is_error"))
                || (error != null && !error.isJsonNull()
                && (!error.isJsonPrimitive() || !error.getAsJsonPrimitive().isBoolean() || error.getAsBoolean()));
    }

    private static String extractToolResultContent(JsonElement result) {
        if (result == null || result.isJsonNull()) {
            return "";
        }
        if (result.isJsonPrimitive()) {
            return result.getAsString();
        }
        if (result.isJsonObject()) {
            JsonObject obj = result.getAsJsonObject();
            if (obj.has("output") && !obj.get("output").isJsonNull()) {
                JsonElement output = obj.get("output");
                if (output.isJsonPrimitive()) {
                    return output.getAsString();
                }
                return output.toString();
            }
            if (obj.has("error") && !obj.get("error").isJsonNull()) {
                JsonElement err = obj.get("error");
                if (err.isJsonPrimitive()) {
                    return err.getAsString();
                }
                return err.toString();
            }
            return obj.toString();
        }
        return result.toString();
    }

    static String text(JsonObject obj, String field) {
        if (obj == null || !obj.has(field) || obj.get(field).isJsonNull()) {
            return null;
        }
        try {
            return obj.get(field).getAsString();
        } catch (Exception e) {
            return null;
        }
    }

    static String firstNonBlank(String... values) {
        if (values == null) {
            return null;
        }
        for (String value : values) {
            if (value != null && !value.trim().isEmpty()) {
                return value.trim();
            }
        }
        return null;
    }

    static String truncate(String text, int max) {
        if (text == null) {
            return "";
        }
        String t = text.trim().replaceAll("\\s+", " ");
        if (t.length() <= max) {
            return t;
        }
        return t.substring(0, max - 1) + "…";
    }
}
