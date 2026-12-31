package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.cache.SessionIndexManager;
import com.github.claudecodegui.provider.codex.CodexHistoryReader.SessionInfo;
import com.google.gson.Gson;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.Arrays;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertTrue;

public class CodexHistoryPaginationTest {
    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void tiedFilesKeepDescendingCandidateOrderAcrossColdAndIndexedPages() throws IOException {
        Path dir = tmp.newFolder("sessions").toPath();
        SessionIndexManager index = new SessionIndexManager(tmp.newFolder("cache").toPath());
        CodexHistoryIndexService service = new CodexHistoryIndexService(dir, new CodexHistoryParser(new Gson()), index);
        writeSession(dir, "aaa", "thread_zzz12345");
        writeSession(dir, "bbb", "thread_bbb12345");
        writeSession(dir, "ccc", "thread_aaa12345");
        writeSession(dir, "ddd", "thread_aaa12345");

        List<SessionInfo> cold = service.readAllSessionsWithPagination(2, 1);
        assertEquals(List.of("thread_bbb12345", "thread_zzz12345"), ids(cold));
        List<SessionInfo> full = service.readAllSessions();
        assertEquals(List.of("thread_aaa12345", "thread_bbb12345", "thread_zzz12345"), ids(full));
        assertEquals(1, index.readCodexIndex().projects.size());
        List<SessionInfo> indexed = service.readAllSessionsWithPagination(2, 1);
        assertEquals(new Gson().toJson(cold), new Gson().toJson(indexed));
        assertTrue(service.readAllSessionsWithPagination(2, 4).isEmpty());
    }

    @Test
    public void skipsDuplicateSessionsBeforeApplyingTheOffsetAcrossReadBatches() throws IOException {
        Path dir = tmp.newFolder("sessions").toPath();
        SessionIndexManager index = new SessionIndexManager(tmp.newFolder("cache").toPath());
        CodexHistoryIndexService service = new CodexHistoryIndexService(dir, new CodexHistoryParser(new Gson()), index);
        for (int i = 0; i < 33; i++) {
            writeSession(dir, "repeat-" + i, "thread_repeat123");
        }
        writeSession(dir, "last", "thread_last12345");
        assertEquals(List.of("thread_last12345"), ids(service.readAllSessionsWithPagination(1, 1)));
        assertTrue(index.readCodexIndex().projects.isEmpty());
    }

    @Test
    public void mergingPrefersTheLatestTieAndPreservesEarliestTimeAndAvailableMetadata() {
        SessionInfo first = new SessionInfo();
        first.sessionId = "shared";
        first.firstTimestamp = 10;
        first.lastTimestamp = 40;
        first.title = "first title";
        first.messageCount = 9;
        first.fileSize = 24;
        SessionInfo later = new SessionInfo();
        later.sessionId = first.sessionId;
        later.firstTimestamp = 20;
        later.lastTimestamp = 40;
        later.title = "";
        later.cwd = "/work";
        later.messageCount = 4;
        later.fileSize = 38;

        List<SessionInfo> result = CodexHistoryIndexService.deduplicateSessions(
                Arrays.asList(null, first, new SessionInfo(), later));
        assertEquals(1, result.size());
        SessionInfo merged = result.get(0);
        assertNotSame(first, merged);
        assertNotSame(later, merged);
        assertEquals(10, merged.firstTimestamp);
        assertEquals(40, merged.lastTimestamp);
        assertEquals("first title", merged.title);
        assertEquals("/work", merged.cwd);
        assertEquals(9, merged.messageCount);
        assertEquals(38, merged.fileSize);
        assertEquals("", later.title);
        later.title = "newer title";
        assertEquals("newer title",
                CodexHistoryIndexService.deduplicateSessions(List.of(first, later)).get(0).title);
    }

    private static List<String> ids(List<SessionInfo> sessions) {
        return sessions.stream().map(row -> row.sessionId).toList();
    }

    private static void writeSession(Path dir, String name, String id) throws IOException {
        Path file = dir.resolve(name + ".jsonl");
        Files.writeString(file, """
                {"timestamp":"2026-04-21T10:00:00Z","type":"session_meta","payload":{"id":"%s","cwd":"/demo","timestamp":"2026-04-21T10:00:00Z"}}
                {"timestamp":"2026-04-21T10:00:05Z","type":"event_msg","payload":{"type":"user_message","message":"Example"}}
                {"timestamp":"2026-04-21T10:00:10Z","type":"response_item","payload":{"type":"message"}}
                """.formatted(id));
        Files.setLastModifiedTime(file, FileTime.fromMillis(1_750_000_000_000L));
    }
}
