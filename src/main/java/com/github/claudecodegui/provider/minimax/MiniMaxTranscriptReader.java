package com.github.claudecodegui.provider.minimax;

import com.github.claudecodegui.provider.common.HistoryCancellation;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.diagnostic.Logger;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;

/** Converts the mcode 0.7.x transcript layout into legacy displayMessages. */
final class MiniMaxTranscriptReader {
    private static final Logger LOG = Logger.getInstance(MiniMaxTranscriptReader.class);
    private static final Pattern INJECTED_BLOCK = Pattern.compile(
            "^<(system-reminder|plugin-hook-context|mcode-tools-master-reminder|"
                    + "media-output-reminder|memory-skill-reminder)(?:\\s[^>]*)?>[\\s\\S]*?</\\1>\\s*");

    private MiniMaxTranscriptReader() {
    }

    record Transcript(JsonArray displayMessages, int messageCount, String firstUserText) {
    }

    static Transcript read(Path sessionDir, BooleanSupplier cancellation) throws IOException {
        List<Path> sources = new ArrayList<>();
        Path active = sessionDir.resolve("messages.jsonl");
        // Snapshots are pre-compaction images. tool_archive generations retain
        // the full prefix in messages.jsonl, so only stitch them when the active
        // transcript actually begins with a compaction summary.
        if (Files.isRegularFile(active) && startsWithCompactionSummary(active)) {
            Path snapshots = sessionDir.resolve("snapshots");
            if (Files.isDirectory(snapshots)) {
                try (var files = Files.list(snapshots)) {
                    files.filter(Files::isRegularFile)
                            .filter(p -> p.getFileName().toString().startsWith("g"))
                            .filter(p -> p.getFileName().toString().endsWith(".jsonl"))
                            .sorted(Comparator.comparing((Path p) -> p.getFileName().toString()).reversed())
                            .findFirst().ifPresent(sources::add);
                }
            }
        }
        sources.add(active);

        JsonArray display = new JsonArray();
        Map<String, JsonObject> calls = new LinkedHashMap<>();
        Map<String, String> results = new LinkedHashMap<>();
        Map<String, Boolean> errors = new LinkedHashMap<>();
        String firstUserText = "";
        int visibleMessages = 0;
        // A compaction keeps its recent turns in both the snapshot and the active file.
        Set<String> snapshotMessageIds = new HashSet<>();
        for (Path source : sources) {
            HistoryCancellation.check(cancellation);
            if (!Files.isRegularFile(source)) {
                continue;
            }
            boolean fromSnapshot = !source.equals(active);
            try (BufferedReader reader = Files.newBufferedReader(source, StandardCharsets.UTF_8)) {
                String line;
                while ((line = reader.readLine()) != null) {
                    HistoryCancellation.check(cancellation);
                    JsonObject record = recordOf(line);
                    JsonObject message = messageOf(record);
                    if (message == null) {
                        continue;
                    }
                    String messageId = text(record, "message_id");
                    if (messageId != null && !messageId.isBlank()) {
                        if (fromSnapshot) {
                            snapshotMessageIds.add(messageId);
                        } else if (snapshotMessageIds.contains(messageId)) {
                            continue;
                        }
                    }
                    String role = text(message, "role");
                    if ("toolResult".equals(role)) {
                        String id = firstNonBlank(text(message, "toolCallId"), text(message, "tool_call_id"));
                        if (id != null) {
                            results.put(id, joinedBlocks(message, "text"));
                            errors.put(id, bool(message, "isError"));
                        }
                        continue;
                    }
                    if ("user".equals(role) || "compactionSummary".equals(role)) {
                        String content = "compactionSummary".equals(role)
                                ? firstNonBlank(text(message, "summary"), userText(message)) : userText(message);
                        if (content.isBlank()) {
                            continue;
                        }
                        JsonObject entry = displayMessage("compactionSummary".equals(role) ? "assistant" : "user");
                        entry.addProperty("msg_content", content);
                        display.add(entry);
                        visibleMessages++;
                        if (firstUserText.isBlank() && "user".equals(role)) {
                            firstUserText = content;
                        }
                        continue;
                    }
                    if (!"assistant".equals(role)) {
                        continue;
                    }
                    JsonObject entry = displayMessage("assistant");
                    String thinking = joinedBlocks(message, "thinking");
                    if (!thinking.isBlank()) {
                        entry.addProperty("thinking_content", thinking);
                    }
                    String content = joinedBlocks(message, "text");
                    if (!content.isBlank()) {
                        entry.addProperty("msg_content", content);
                    }
                    JsonArray toolCalls = toolCalls(message, calls);
                    if (toolCalls.size() > 0) {
                        entry.add("tool_calls", toolCalls);
                    }
                    if (message.has("usage") && message.get("usage").isJsonObject()) {
                        entry.add("usage", mapUsage(message.getAsJsonObject("usage")));
                    }
                    if (entry.size() > 1) {
                        display.add(entry);
                        visibleMessages++;
                    }
                }
            }
        }
        for (Map.Entry<String, JsonObject> call : calls.entrySet()) {
            String id = call.getKey();
            JsonObject data = new JsonObject();
            JsonArray content = new JsonArray();
            JsonObject block = new JsonObject();
            block.addProperty("type", "text");
            block.addProperty("text", results.getOrDefault(id, ""));
            content.add(block);
            data.add("content", content);
            if (errors.getOrDefault(id, false)) {
                data.addProperty("error", "Tool call failed");
            }
            call.getValue().addProperty("tool_call_result_data", data.toString());
        }
        return new Transcript(display, visibleMessages, firstUserText);
    }

    private static boolean startsWithCompactionSummary(Path active) throws IOException {
        try (BufferedReader reader = Files.newBufferedReader(active, StandardCharsets.UTF_8)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) {
                    continue;
                }
                JsonObject message = messageOf(recordOf(line));
                return message != null && "compactionSummary".equals(text(message, "role"));
            }
        }
        return false;
    }

    private static String joinedRawTextBlocks(JsonObject message) {
        StringBuilder result = new StringBuilder();
        JsonElement content = message.get("content");
        if (content == null || !content.isJsonArray()) {
            return "";
        }
        for (JsonElement element : content.getAsJsonArray()) {
            if (!element.isJsonObject()) {
                continue;
            }
            JsonObject block = element.getAsJsonObject();
            if (!"text".equals(text(block, "type"))) {
                continue;
            }
            String value = text(block, "text");
            if (value != null) {
                result.append(value);
            }
        }
        return result.toString();
    }

    private static JsonObject displayMessage(String role) {
        JsonObject entry = new JsonObject();
        entry.addProperty("role", role);
        return entry;
    }

    private static JsonObject recordOf(String line) {
        try {
            return JsonParser.parseString(line).getAsJsonObject();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static JsonObject messageOf(JsonObject record) {
        if (record == null) {
            return null;
        }
        if (record.has("message") && record.get("message").isJsonObject()) {
            return record.getAsJsonObject("message");
        }
        return record.has("role") ? record : null;
    }

    private static String userText(JsonObject message) {
        String genuine = text(message, "genuineUserQueryText");
        if (genuine != null && !genuine.isBlank()) {
            return genuine;
        }
        JsonObject range = message.has("canonicalTextRange") && message.get("canonicalTextRange").isJsonObject()
                ? message.getAsJsonObject("canonicalTextRange") : null;
        String content = range != null ? joinedRawTextBlocks(message) : joinedBlocks(message, "text");
        if (range != null) {
            try {
                int start = Math.max(0, range.get("startOffset").getAsInt());
                int end = Math.min(content.length(), range.get("endOffset").getAsInt());
                if (end > start) {
                    content = content.substring(start, end);
                }
            } catch (RuntimeException ignored) {
                // Malformed ranges fall back to conservative known-tag stripping.
            }
        }
        if (message.has("content") && message.get("content").isJsonPrimitive()) {
            content = message.get("content").getAsString();
        }
        String stripped = content.trim();
        while (!stripped.isEmpty()) {
            var matcher = INJECTED_BLOCK.matcher(stripped);
            if (!matcher.find()) {
                break;
            }
            stripped = stripped.substring(matcher.end()).trim();
        }
        return stripped;
    }

    private static JsonArray toolCalls(JsonObject message, Map<String, JsonObject> calls) {
        JsonArray entries = new JsonArray();
        JsonElement content = message.get("content");
        if (content == null || !content.isJsonArray()) {
            return entries;
        }
        for (JsonElement element : content.getAsJsonArray()) {
            if (!element.isJsonObject()) {
                continue;
            }
            JsonObject block = element.getAsJsonObject();
            if (!"toolCall".equals(text(block, "type"))) {
                continue;
            }
            String id = firstNonBlank(text(block, "id"), text(block, "tool_call_id"));
            if (id == null) {
                continue;
            }
            JsonObject entry = new JsonObject();
            entry.addProperty("tool_call_id", id);
            entry.addProperty("tool_name", firstNonBlank(text(block, "name"), text(block, "tool_name"), "tool"));
            JsonElement args = block.get("arguments");
            entry.addProperty("tool_call_args", args != null && args.isJsonPrimitive()
                    ? args.getAsString() : args != null ? args.toString() : "{}");
            entries.add(entry);
            calls.put(id, entry);
        }
        return entries;
    }

    private static String joinedBlocks(JsonObject message, String type) {
        StringBuilder result = new StringBuilder();
        JsonElement content = message.get("content");
        if (content == null || !content.isJsonArray()) {
            return "";
        }
        for (JsonElement element : content.getAsJsonArray()) {
            if (!element.isJsonObject()) {
                continue;
            }
            JsonObject block = element.getAsJsonObject();
            if (!type.equals(text(block, "type"))) {
                continue;
            }
            String value = text(block, type);
            if (value == null || value.isEmpty()) {
                continue;
            }
            if (!result.isEmpty()) {
                result.append('\n');
            }
            result.append(value);
        }
        return result.toString();
    }

    private static JsonObject mapUsage(JsonObject usage) {
        JsonObject mapped = new JsonObject();
        copyUsage(usage, mapped, "input", "input_tokens");
        copyUsage(usage, mapped, "output", "output_tokens");
        copyUsage(usage, mapped, "cacheRead", "cache_read_input_tokens");
        copyUsage(usage, mapped, "cacheWrite", "cache_creation_input_tokens");
        copyUsage(usage, mapped, "totalTokens", "total_tokens");
        copyUsage(usage, mapped, "input_tokens", "input_tokens");
        copyUsage(usage, mapped, "output_tokens", "output_tokens");
        copyUsage(usage, mapped, "cache_read", "cache_read_input_tokens");
        copyUsage(usage, mapped, "total_tokens", "total_tokens");
        copyUsage(usage, mapped, "context_window", "model_context_window");
        copyUsage(usage, mapped, "contextWindow", "model_context_window");
        return mapped;
    }

    private static void copyUsage(JsonObject from, JsonObject to, String source, String target) {
        if (from.has(source) && from.get(source).isJsonPrimitive() && from.get(source).getAsInt() > 0) {
            to.addProperty(target, from.get(source).getAsInt());
        }
    }

    private static boolean bool(JsonObject obj, String key) {
        try {
            return obj != null && obj.has(key) && !obj.get(key).isJsonNull() && obj.get(key).getAsBoolean();
        } catch (Exception e) {
            return false;
        }
    }

    private static String text(JsonObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) {
            return null;
        }
        return obj.get(key).isJsonPrimitive() ? obj.get(key).getAsString() : null;
    }

    private static String firstNonBlank(String... values) {
        for (String value : values) {
            if (value != null && !value.isBlank()) {
                return value;
            }
        }
        return null;
    }
}
