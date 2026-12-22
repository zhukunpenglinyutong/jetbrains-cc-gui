package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.util.JsUtils;
import com.google.gson.Gson;
import com.google.gson.JsonObject;

import java.util.ArrayList;
import java.util.List;

/** Sizes history transfers by the JavaScript-escaped length sent to the webview. */
final class HistoryPayloadSplitter {
    static final int HISTORY_BATCH_MESSAGE_LIMIT = 50;
    static final int HISTORY_BATCH_TARGET_CHAR_LIMIT = 180_000;

    private HistoryPayloadSplitter() {}

    record Batches(List<List<JsonObject>> rows, long serializedChars) { }

    static Batches partitionHistoryMessages(List<JsonObject> frontendMessages) {
        List<List<JsonObject>> batches = new ArrayList<>();
        if (frontendMessages == null || frontendMessages.isEmpty()) {
            return new Batches(List.of(), 0);
        }
        Gson gson = new Gson();
        List<JsonObject> batch = new ArrayList<>(HISTORY_BATCH_MESSAGE_LIMIT);
        int estimatedChars = 2;
        long serializedChars = 0;
        for (JsonObject message : frontendMessages) {
            String json = gson.toJson(message);
            int messageChars = JsUtils.escapeJs(json).length() + 1;
            if (!batch.isEmpty() && (batch.size() >= HISTORY_BATCH_MESSAGE_LIMIT
                    || estimatedChars + messageChars > HISTORY_BATCH_TARGET_CHAR_LIMIT)) {
                batches.add(List.copyOf(batch));
                batch = new ArrayList<>(HISTORY_BATCH_MESSAGE_LIMIT);
                estimatedChars = 2;
            }
            // Count the opening bracket or comma before each row, before JS escaping.
            serializedChars += 1L + json.length();
            batch.add(message);
            estimatedChars += messageChars;
        }
        if (!batch.isEmpty()) {
            batches.add(List.copyOf(batch));
        }
        // Each nonempty batch also has one closing bracket.
        return new Batches(List.copyOf(batches), serializedChars + batches.size());
    }

    static List<String> splitHistoryPayload(String payload) {
        List<String> chunks = new ArrayList<>();
        if (payload == null || payload.isEmpty()) {
            return chunks;
        }

        StringBuilder current = new StringBuilder(HISTORY_BATCH_TARGET_CHAR_LIMIT);
        int escapedChars = 0;
        for (int i = 0; i < payload.length(); i++) {
            char value = payload.charAt(i);
            int charCount = escapedCharCount(current, value);
            boolean surrogatePair = Character.isHighSurrogate(value)
                    && i + 1 < payload.length()
                    && Character.isLowSurrogate(payload.charAt(i + 1));
            if (surrogatePair) {
                charCount += 1;
            }

            if (escapedChars + charCount > HISTORY_BATCH_TARGET_CHAR_LIMIT && current.length() > 0) {
                chunks.add(current.toString());
                current.setLength(0);
                escapedChars = 0;
                charCount = escapedCharCount(current, value) + (surrogatePair ? 1 : 0);
            }

            current.append(value);
            if (surrogatePair) {
                current.append(payload.charAt(++i));
            }
            escapedChars += charCount;
        }
        if (current.length() > 0) {
            chunks.add(current.toString());
        }
        return chunks;
    }

    private static int escapedCharCount(StringBuilder current, char value) {
        if (value == '\u0085' || value == '\u2028' || value == '\u2029') {
            return 6;
        }
        if (value == '\\' || value == '\'' || value == '"' || value == '`'
                || value == '\n' || value == '\r' || value == '\t'
                || value == '\b' || value == '\f' || value == '\0') {
            return 2;
        }
        if (value == '/' && current.length() > 0 && current.charAt(current.length() - 1) == '<') {
            return 2;
        }
        return 1;
    }
}
