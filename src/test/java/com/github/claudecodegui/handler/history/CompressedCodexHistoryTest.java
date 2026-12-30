package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.cache.SessionIndexCache;
import com.github.claudecodegui.cache.SessionIndexManager;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.file.FileExportHandler;
import com.github.claudecodegui.provider.codex.CodexHistoryReader;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.codex.IsolatedCodexHistoryReader;
import com.github.claudecodegui.util.CodexHomeResolver;
import com.github.luben.zstd.Zstd;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Collection;
import java.util.List;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.*;

/** History actions must work before a resume recreates the plain rollout. */
public class CompressedCodexHistoryTest {
    private static final String OTHER = "00000000-0000-4000-8000-000000000001";
    private static final String SAVED = "00000000-0000-4000-8000-000000000002";
    private static final String ADDED = "00000000-0000-4000-8000-000000000003";
    @Rule public TemporaryFolder temporary = new TemporaryFolder();
    private Path home;
    private Path sessions;
    private SessionIndexManager index;
    private HistoryReaders readers;

    @Before public void setUp() throws Exception {
        home = temporary.getRoot().toPath();
        sessions = Files.createDirectories(home.resolve(".codex/sessions/2026/12/01"));
        index = new SessionIndexManager(home.resolve("cache"));
        readers = new HistoryReaders() {
            @Override CodexHistoryReader codex() { return new IsolatedCodexHistoryReader(home.resolve(".codex"), index); }
        };
        clearCache();
    }

    @After public void clearCache() {
        SessionIndexCache.getInstance().clearAllCodexCache();
    }

    private Path rollout(String id, String parent) throws Exception {
        String source = parent == null ? "{}" :
                "{\"subagent\":{\"thread_spawn\":{\"parent_thread_id\":\"" + parent + "\"}}}";
        return Files.writeString(sessions.resolve("rollout-2026-12-01T10-00-00-" + id + ".jsonl"), """
                {"type":"session_meta","payload":{"id":"%s","cwd":"/fixture","source":%s}}
                {"type":"event_msg","payload":{"type":"user_message","message":"first prompt"}}
                {"type":"response_item","payload":{"type":"function_call_output","call_id":"unknown","output":{"answers":{"q":"synthetic-secret"}}}}
                {"type":"event_msg","payload":{"type":"user_message","message":"second prompt"}}
                {"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"final answer"}]}}
                """.formatted(id, source));
    }

    private Path compress(Path plain, boolean keepPlain) throws Exception {
        Path compressed = Files.write(plain.resolveSibling(plain.getFileName() + ".zst"),
                Zstd.compress(Files.readAllBytes(plain)));
        if (!keepPlain) {
            Files.delete(plain);
        }
        return compressed;
    }

    @Test public void exportMatchesPlainTranscriptWithPrivacyFilteringAndNoResume() throws Exception {
        var exporter = new HistoryExportService(null, readers);
        Path plain = rollout(SAVED, null);
        JsonElement expected = exporter.loadMessagesForExport("codex", SAVED, "/fixture");
        assertEquals(5, expected.getAsJsonArray().size());
        assertTrue(expected.toString().contains("final answer"));
        assertFalse(expected.toString().contains("synthetic-secret"));
        Path compressed = compress(plain, false);
        assertEquals(expected, exporter.loadMessagesForExport("codex", SAVED, "/fixture"));
        assertFalse(Files.exists(plain));
        byte[] data = Files.readAllBytes(compressed);
        Files.write(compressed, Arrays.copyOf(data, data.length - 1));
        var files = new FileExportHandler(null) {
            @Override public void saveJson(String filename, String content) {
                fail("Failed reads must not reach the save dialog");
            }
        };
        String request = "{\"sessionId\":\"" + SAVED + "\",\"title\":\"backup\"}";
        assertThrows(IOException.class, () -> exporter.exportSession(request, "codex", "/fixture", files));
        Files.delete(compressed);
        assertThrows(IOException.class, () -> exporter.exportSession(request, "codex", "/fixture", files));
    }

    @Test public void exportRefusesMetadataAndTruncatedRepliesInEitherFormatBeforeSaving() throws Exception {
        var exporter = new HistoryExportService(null, readers);
        var files = new FileExportHandler(null) {
            @Override public void saveJson(String filename, String content) { fail("Incomplete backup was saved"); }
        };
        String request = "{\"sessionId\":\"" + SAVED + "\",\"title\":\"backup\"}";
        Path plain = rollout(SAVED, null);
        String valid = Files.readString(plain);
        String metadata = valid.substring(0, valid.indexOf('\n') + 1);
        String truncated = valid.substring(0, valid.lastIndexOf("final answer"));
        Path archive = compress(plain, true);
        String empty = metadata + """
                {"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":""}]}}
                """;
        for (String invalid : List.of(metadata, truncated, empty)) {
            Files.writeString(plain, invalid);
            assertThrows(IOException.class, () -> exporter.exportSession(request, "codex", "/fixture", files));
        }
        for (String invalid : List.of(metadata, truncated, empty)) {
            Files.writeString(plain, invalid);
            compress(plain, false);
            assertThrows(IOException.class, () -> exporter.exportSession(request, "codex", "/fixture", files));
            assertTrue(Files.exists(archive));
        }
    }

    @Test public void deepSearchAndPostDeleteReloadKeepOneRowPerConversation() throws Exception {
        Path saved = rollout(SAVED, null);
        compress(saved, false);
        compress(rollout("child", SAVED), false);
        Path other = rollout(OTHER, null);
        Path copy = compress(other, true);
        reloadFromDisk();
        assertEquals(List.of(OTHER, SAVED), sessionIds());
        HistoryDeleteService.deleteCodexSessions(List.of(OTHER), home);
        reloadFromDisk();
        assertEquals(List.of(SAVED), sessionIds());
        assertFalse(Files.exists(other));
        assertFalse(Files.exists(copy));
        assertFalse(Files.exists(saved));
        compress(rollout(ADDED, null), false);
        clearCache();
        assertEquals(List.of(SAVED, ADDED), sessionIds());
    }

    private void reloadFromDisk() {
        clearCache();
        index.clearAllCodexIndex();
    }

    private List<String> sessionIds() {
        var loader = new HistoryLoadService(null, null, readers);
        String json = loader.listSessions("codex", "/fixture", null);
        return JsonParser.parseString(json).getAsJsonObject().getAsJsonArray("sessions").asList().stream()
                .map(row -> row.getAsJsonObject().get("sessionId").getAsString()).sorted().toList();
    }

    @Test public void resumedPlainCopyTakesPrecedenceAndEmptyExportFails() throws Exception {
        var exporter = new HistoryExportService(null, readers);
        Path plain = rollout(SAVED, null);
        compress(plain, true);
        Files.writeString(plain, Files.readString(plain).replace("final answer", "resumed answer"));
        assertTrue(exporter.loadMessagesForExport("codex", SAVED, "/fixture").toString().contains("resumed answer"));
        Files.writeString(plain, "");
        assertThrows(IOException.class, () -> exporter.loadMessagesForExport("codex", SAVED, "/fixture"));
    }

    @Test public void compressedPagesMatchPlainTurnsAndCancelWithoutIndexingCompressedBytes() throws Exception {
        Path plain = rollout(SAVED, null);
        var reader = readers.codex();
        try (var pages = new CodexHistoryPageIndex()) {
            var latest = pages.read(reader, SAVED, null, 1, () -> true);
            var earliest = pages.read(reader, SAVED, latest.fromTurn, 1, () -> true);
            assertEquals(2, latest.totalTurns);
            assertEquals(1, latest.fromTurn);
            compress(plain, false);
            try (var archived = new CodexHistoryPageIndex()) {
                AtomicInteger checks = new AtomicInteger();
                assertThrows(CancellationException.class, () -> archived.read(reader, SAVED, null, 1,
                        () -> checks.incrementAndGet() < 10));
                var last = archived.read(reader, SAVED, null, 1, () -> true);
                var first = archived.read(reader, SAVED, last.fromTurn, 1, () -> true);
                assertEquals(latest.messages, last.messages);
                assertEquals(earliest.messages, first.messages);
                assertEquals(0, first.fromTurn);
                assertEquals(2, first.totalTurns);
                assertFalse(first.messages.toString().contains("synthetic-secret"));
                assertTrue(archived.spoolFiles().isEmpty());
            }
        }
        assertFalse(Files.exists(plain));
    }

    @Test public void inactiveRuntimeAndMissingNativeTurnsBothRecoverFromTheArchive() throws Exception {
        Path plain = rollout(SAVED, null);
        compress(plain, false);
        for (boolean inactive : List.of(true, false)) {
            var bridge = new CodexSDKBridge() {
                @Override public CompletableFuture<JsonObject> readCodexNative(String method, String channel,
                        String cwd, String thread, JsonObject params) {
                    JsonObject response = JsonParser.parseString("""
                            {"thread":{},"messages":[],"partial":false}
                            """).getAsJsonObject();
                    response.getAsJsonObject("thread").addProperty("id", thread);
                    if (inactive) response.addProperty("error", "Codex runtime access is inactive");
                    return CompletableFuture.completedFuture(response);
                }
            };
            var injector = new HistoryMessageInjector(new HandlerContext(null, null, bridge, null, null));
            try {
                var page = injector.readInitialCodexHistory(readers.codex(), SAVED, 0);
                assertEquals("legacy", page.source);
                assertEquals(2, page.totalTurns);
                assertTrue(page.messages.toString().contains("final answer"));
            } finally {
                injector.invalidateCodexHistory();
                bridge.cleanupAllProcesses();
            }
        }
        assertFalse(Files.exists(plain));
    }

    @Test public void titleInHeadStillScansForResponseStartingAtTheLimit() throws Exception {
        Path plain = rollout(SAVED, null);
        String data = Files.readString(plain);
        int start = data.indexOf("{\"type\":\"response_item\"");
        String head = data.substring(0, start);
        String padding = "{\"type\":\"padding\",\"payload\":{\"data\":\"%s\"}}\n";
        head += padding.formatted("x".repeat(65_536 - head.length() - padding.formatted("").length()));
        assertEquals(65_536, head.length());
        Files.writeString(plain, head + data.substring(start));
        compress(plain, false);
        reloadFromDisk();
        assertEquals(List.of(SAVED), sessionIds());
        assertEquals(2, readers.codex().readAllSessions().get(0).messageCount);
    }

    @Test public void indexCanFindPromptBeyondTheCompressedHead() throws Exception {
        Path plain = rollout(SAVED, null);
        String padding = "{\"type\":\"padding\",\"payload\":{\"data\":\"" + "x".repeat(70000) + "\"}}\n";
        String transcript = Files.readString(plain);
        int firstLine = transcript.indexOf('\n') + 1;
        Files.writeString(plain, transcript.substring(0, firstLine) + padding + transcript.substring(firstLine));
        compress(plain, false);
        assertEquals(List.of(SAVED), sessionIds());
        assertFalse(Files.exists(plain));
    }

    @Test public void selectedHomeMustMatchWriterAndNeverFallsBackToTheDefaultCopy() throws Exception {
        Path oldCopy = compress(rollout(SAVED, null), false);
        Path custom = CodexHomeResolver.resolve(home.resolve("custom").toString(), home.toString());
        sessions = Files.createDirectories(custom.resolve("sessions"));
        Path current = rollout(SAVED, null);
        Files.writeString(current, Files.readString(current).replace("final answer", "selected answer"));
        Path selected = compress(current, false);
        var selectedReaders = new HistoryReaders() {
            @Override CodexHistoryReader codex() { return new IsolatedCodexHistoryReader(custom, index); }
        };
        String exported = new HistoryExportService(null, selectedReaders)
                .loadMessagesForExport("codex", SAVED, "/fixture").toString();
        assertTrue(exported.contains("selected answer"));
        assertFalse(exported.contains("final answer"));

        Path writer = custom.toRealPath();
        var bridge = new CodexSDKBridge() {
            @Override public boolean usesCodexHome(Path realHome) { return writer.equals(realHome); }
        };
        try {
            assertThrows(IOException.class, () -> HistoryDeleteService.deleteSelectedCodexSessions(
                    List.of(SAVED), home, home.resolve(".codex"), bridge));
            assertThrows(IOException.class, () -> HistoryDeleteService.deleteSelectedCodexSessions(
                    List.of(SAVED), home, custom, null));
            assertTrue(Files.exists(selected));
            assertTrue(Files.exists(oldCopy));
            var result = HistoryDeleteService.deleteSelectedCodexSessions(List.of(SAVED), home, custom, bridge);
            assertEquals(List.of(SAVED), List.copyOf(result.deletedSessionIds()));
            assertFalse(Files.exists(selected));
            assertTrue(Files.exists(oldCopy));
        } finally {
            bridge.cleanupAllProcesses();
        }
    }

    @Test public void childWithoutMetadataIdUsesFilenameForWriterGuardAndGrandchildren() throws Exception {
        Path root = compress(rollout(SAVED, null), false);
        Path child = rollout(OTHER, SAVED);
        Files.writeString(child, Files.readString(child).replace("\"id\":\"" + OTHER + "\",", ""));
        Path archived = compress(child, false);
        Path grandchild = rollout(ADDED, OTHER);
        var bridge = new CodexSDKBridge();
        try {
            Runnable release = bridge.reserveCodexThreadsForDeletion(List.of(OTHER));
            assertNotNull(release);
            try {
                var error = assertThrows(CompletionException.class,
                        () -> HistoryDeleteService.deleteCodexSessions(List.of(SAVED), home, bridge));
                assertEquals(HistoryDeletionGuard.SESSION_RUNNING, HistoryDeletionGuard.errorCode(error));
                assertTrue(Files.exists(root) && Files.exists(archived) && Files.exists(grandchild));
            } finally {
                release.run();
            }
            assertEquals(3, HistoryDeleteService.deleteCodexSessions(List.of(SAVED), home, bridge).deletedFileCount());
            assertFalse(Files.exists(grandchild));
        } finally {
            bridge.cleanupAllProcesses();
        }
    }

    @Test public void identifiedChildAlsoRemovesSiblingWithoutMetadata() throws Exception {
        rollout(SAVED, null);
        Path child = rollout(OTHER, SAVED);
        String transcript = Files.readString(child);
        Path archive = Files.write(child.resolveSibling(child.getFileName() + ".zst"), Zstd.compress(
                transcript.substring(transcript.indexOf('\n') + 1)
                        .getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        var result = HistoryDeleteService.deleteCodexSessions(List.of(SAVED), home);
        assertEquals(3, result.deletedFileCount());
        assertFalse(Files.exists(child));
        assertFalse(Files.exists(archive));
        assertThrows(IOException.class,
                () -> new HistoryExportService(null, readers).loadMessagesForExport("codex", OTHER, "/fixture"));
    }

    @Test public void conflictingOrUnverifiedChildIdentityRefusesDeletion() throws Exception {
        Path root = rollout(SAVED, null);
        Path child = rollout(OTHER, SAVED);
        String payload = Files.readString(child);
        Files.writeString(child, payload.replace(OTHER, ADDED));
        assertThrows(IOException.class, () -> HistoryDeleteService.deleteCodexSessions(List.of(SAVED), home));
        assertTrue(Files.exists(root));
        Path invalid = Files.move(child, child.resolveSibling("rollout-unknown.jsonl"));
        Files.writeString(invalid, payload.replace("\"id\":\"" + OTHER + "\",", ""));
        assertThrows(IOException.class, () -> HistoryDeleteService.deleteCodexSessions(List.of(SAVED), home));
        assertTrue(Files.exists(root) && Files.exists(invalid));
    }

    @Test public void activeSubthreadPreventsRemovalOfTheWholeTree() throws Exception {
        Path root = compress(rollout("root", null), false);
        Path child = compress(rollout("child", "root"), false);
        var bridge = new CodexSDKBridge() {
            @Override public Runnable reserveCodexThreadsForDeletion(Collection<String> ids) {
                assertEquals(List.of("child"), List.copyOf(ids));
                return null;
            }
        };
        try {
            assertThrows(CompletionException.class,
                    () -> HistoryDeleteService.deleteCodexSessions(List.of("root"), home, bridge));
            assertTrue(Files.exists(root));
            assertTrue(Files.exists(child));
        } finally {
            bridge.cleanupAllProcesses();
        }
    }

    @Test public void deleteIncludesCompressedDescendantsAndBothCopies() throws Exception {
        Path root = compress(rollout("root", null), false);
        Path child = rollout("child", "root");
        Path copy = compress(child, true);
        Path leaf = compress(rollout("leaf", "child"), false);
        Path unrelated = compress(rollout("unrelated", null), false);
        HistoryDeleteService.deleteCodexSessions(List.of("root"), home);
        for (Path file : List.of(root, child, copy, leaf)) {
            assertFalse(file.toString(), Files.exists(file));
        }
        assertTrue(Files.exists(unrelated));
    }
}
