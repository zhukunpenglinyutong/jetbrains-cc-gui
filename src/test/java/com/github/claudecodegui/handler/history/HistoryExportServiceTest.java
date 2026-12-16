package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.dsh.DshHistoryReader;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.util.PathUtils;
import com.google.gson.JsonObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.lang.reflect.Field;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.UUID;
import java.util.function.BooleanSupplier;

import static org.junit.Assert.*;

public class HistoryExportServiceTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();

    @Test public void sameIdStaysWithRequestedProvider() throws Exception {
        Path home = temporary.getRoot().toPath().toRealPath();
        Path project = Files.createDirectory(home.resolve("project"));
        String id = UUID.randomUUID().toString();
        writeSession(home.resolve(".claude/projects"), project, id);
        var context = new HandlerContext(null, null, null, new CodemossSettingsService() {
            @Override public boolean getSessionGitRepositoryMatchingEnabled() { return false; }
        }, null);
        Field field = com.github.claudecodegui.util.PlatformUtils.class.getDeclaredField("cachedRealHomeDir");
        field.setAccessible(true);
        Object oldHome = field.get(null);
        try {
            field.set(null, home.toString());
            org.junit.Assume.assumeTrue(home.resolve(".claude").equals(
                    com.github.claudecodegui.util.ClaudeConfigDir.current()));
            var service = new HistoryExportService(context, new HistoryReaders() {
                @Override DshHistoryReader dsh() {
                    return new DshHistoryReader() {
                        @Override public List<JsonObject> getSessionMessages(String session, String cwd, BooleanSupplier cancel) {
                            assertEquals(id, session);
                            assertEquals(project.toString(), cwd);
                            JsonObject message = new JsonObject();
                            message.addProperty("content", "DSH only");
                            return List.of(message);
                        }
                    };
                }
            });
            String claude = service.loadMessagesForExport("claude", id, project.toString()).toString();
            assertTrue(claude, claude.contains("History fixture"));
            assertEquals(claude, service.loadMessagesForExport(null, id, project.toString()).toString());
            assertEquals("[{\"content\":\"DSH only\"}]", service.loadMessagesForExport("dsh", id, project.toString()).toString());
        } finally {
            field.set(null, oldHome);
        }
    }

    @Test public void emptyTranscriptIsDistinctFromFailure() throws Exception {
        var service = new HistoryExportService(null, new HistoryReaders() {
            @Override DshHistoryReader dsh() {
                return new DshHistoryReader() {
                    @Override public List<JsonObject> getSessionMessages(String session, String cwd, BooleanSupplier cancel) {
                        if ("empty".equals(session)) return List.of();
                        throw new IllegalStateException(session);
                    }
                };
            }
        });
        assertEquals(0, service.loadMessagesForExport("dsh", "empty", "/fixture").getAsJsonArray().size());
        for (String failure : List.of("timeout", "malformed")) {
            assertEquals(failure, assertThrows(IllegalStateException.class,
                    () -> service.loadMessagesForExport("dsh", failure, "/fixture")).getMessage());
        }
        var load = new HistoryLoadService(null, null);
        assertThrows(IllegalArgumentException.class, () -> load.listSessions("unknown", "/fixture", null));
        assertThrows(IllegalArgumentException.class,
                () -> service.loadMessagesForExport("unknown", "empty", "/fixture"));
    }

    private static void writeSession(Path projects, Path cwd, String id) throws Exception {
        Path directory = Files.createDirectories(projects.resolve(PathUtils.sanitizePath(cwd.toRealPath().toString())));
        JsonObject message = new JsonObject();
        message.addProperty("role", "user");
        message.addProperty("content", "History fixture");
        JsonObject line = new JsonObject();
        line.addProperty("type", "user");
        line.addProperty("cwd", cwd.toString());
        line.addProperty("sessionId", id);
        line.addProperty("timestamp", "2026-11-04T01:00:00Z");
        line.add("message", message);
        Path transcript = directory.resolve(id + ".jsonl");
        Files.writeString(transcript, line + "\n");
    }
}
