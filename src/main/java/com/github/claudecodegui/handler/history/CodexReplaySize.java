package com.github.claudecodegui.handler.history;

import com.google.gson.JsonElement;

/** Counts the UTF-8 representation used by JsonElement.toString without building a second copy of a message. */
final class CodexReplaySize {
    private CodexReplaySize() { }

    static long json(JsonElement value) {
        if (value.isJsonNull()) {
            return 4;
        }
        if (value.isJsonPrimitive()) {
            return value.getAsJsonPrimitive().isString() ? count(value.getAsString(), true) : value.getAsString().length();
        }
        long size = 2;
        if (value.isJsonArray()) {
            for (JsonElement item : value.getAsJsonArray()) {
                size += json(item) + 1;
            }
        } else {
            for (var field : value.getAsJsonObject().entrySet()) {
                size += count(field.getKey(), true) + json(field.getValue()) + 2;
            }
        }
        return size == 2 ? size : size - 1;
    }

    static long utf8(String text) {
        return text == null ? 0 : count(text, false);
    }

    private static long count(String text, boolean quoted) {
        long bytes = quoted ? 2 : 0;
        for (int i = 0; i < text.length(); i++) {
            char ch = text.charAt(i);
            if (quoted && (ch == '"' || ch == '\\' || ch < 32 || ch == '\u2028' || ch == '\u2029')) {
                bytes += switch (ch) {
                    case '"', '\\', '\n', '\r', '\t', '\f', '\b' -> 2;
                    default -> 6;
                };
            } else if (ch < 0x80) {
                bytes++;
            } else if (ch < 0x800) {
                bytes += 2;
            } else if (!Character.isSurrogate(ch)) {
                bytes += 3;
            } else if (i + 1 < text.length() && Character.isSurrogatePair(ch, text.charAt(i + 1))) {
                bytes += 4;
                i++;
            } else {
                bytes++;
            }
        }
        return bytes;
    }
}
