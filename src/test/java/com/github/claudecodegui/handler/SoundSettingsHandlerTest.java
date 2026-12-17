package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;

public class SoundSettingsHandlerTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();
    private final List<JsonObject> responses = new ArrayList<>();
    private int reads;
    private boolean unreadable;

    private final CodemossSettingsService settings = new CodemossSettingsService() {
        @Override public String getConfigPath() { return temporary.getRoot().toPath().resolve("settings.json").toString(); }
        @Override public JsonObject readConfig() throws IOException {
            reads++;
            if (unreadable) throw new IOException("unreadable");
            return super.readConfig();
        }
        @Override public void setSelectedSound(String sound) {
            // Exclude transaction reads from response accounting.
        }
    };
    private final HandlerContext context = new HandlerContext(null, null, null, settings, null) {
        @Override public String escapeJs(String value) { return value; }
        @Override public void callJavaScript(String name, String... args) {
            assertEquals("window.updateSoundNotificationConfig", name);
            responses.add(JsonParser.parseString(args[0]).getAsJsonObject());
        }
    };
    private final SoundSettingsHandler handler = new SoundSettingsHandler(context) {
        @Override void scheduleSoundUpdate(Runnable update) { update.run(); }
    };

    @Test public void bothResponsesReadOnceAndReflectChangesBetweenRequests() throws Exception {
        Path file = Path.of(settings.getConfigPath());
        Files.writeString(file, "{}");
        handler.handleGetSoundNotificationConfig();
        int initialReads = reads;
        reads = 0;
        Files.writeString(file, """
                {"soundNotification":{"enabled":true,"onlyWhenUnfocused":true,"selectedSound":"custom","customSoundPath":"test.wav"}}
                """);
        handler.handleSetSelectedSound("{\"soundId\":\"custom\"}");
        assertEquals(defaults(), responses.get(0));
        assertEquals(JsonParser.parseString(Files.readString(file)).getAsJsonObject().get("soundNotification"), responses.get(1));
        assertEquals(List.of(1, 1), List.of(initialReads, reads));
    }

    @Test public void invalidConfigAndReadErrorsFallbackToDefaultsOnUpdate() throws Exception {
        for (String field : List.of("null", "42", "{\"enabled\":true,\"onlyWhenUnfocused\":null}",
                "{\"selectedSound\":null,\"customSoundPath\":null}")) {
            Files.writeString(Path.of(settings.getConfigPath()), "{\"soundNotification\":" + field + "}");
            handler.handleSetSelectedSound("{}");
        }
        unreadable = true;
        handler.handleSetSelectedSound("{}");
        assertEquals(5, responses.size());
        for (var response : responses) assertEquals(defaults(), response);
    }

    private static JsonObject defaults() {
        return JsonParser.parseString("""
                {"enabled":false,"onlyWhenUnfocused":false,"selectedSound":"default","customSoundPath":""}
                """).getAsJsonObject();
    }
}
