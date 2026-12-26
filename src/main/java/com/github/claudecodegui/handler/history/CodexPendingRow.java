package com.github.claudecodegui.handler.history;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;

/** One oversize lookahead row. Keep it eligible for pairing across EOF and subsequent appends. */
final class CodexPendingRow implements AutoCloseable {
    private static final Gson GSON = new GsonBuilder().disableHtmlEscaping().serializeNulls().create();
    private Path path;

    void store(JsonObject row) {
        try {
            if (path == null) {
                path = Files.createTempFile("ccgui-codex-pending-", ".json");
            }
            try (var writer = Files.newBufferedWriter(path)) {
                GSON.toJson(row, writer);
            }
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    JsonObject read() {
        try (var reader = Files.newBufferedReader(path)) {
            return JsonParser.parseReader(reader).getAsJsonObject();
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    @Override
    public void close() {
        if (path != null) {
            try {
                Files.deleteIfExists(path);
                path = null;
            } catch (IOException error) {
                throw new UncheckedIOException(error);
            }
        }
    }
}
