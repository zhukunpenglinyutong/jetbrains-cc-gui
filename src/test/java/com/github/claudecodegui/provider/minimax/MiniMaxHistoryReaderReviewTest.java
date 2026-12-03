package com.github.claudecodegui.provider.minimax;

import com.github.claudecodegui.provider.common.HistoryCancellation;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.util.Base64;
import java.util.List;

import static org.junit.Assert.*;

/** Regression fixtures using the real mcode 0.7.x messages.jsonl fields. */
public class MiniMaxHistoryReaderReviewTest {
    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    private Path home;

    private Path session(String id, String messages) throws Exception {
        Path dir = home.resolve("v2/sessions/2026/11/25/01-22-29-session_"
                + Base64.getUrlEncoder().withoutPadding().encodeToString(id.getBytes(StandardCharsets.UTF_8)));
        Files.createDirectories(dir);
        Files.writeString(dir.resolve("manifest.json"), "{\"sessionId\":\"" + id
                + "\",\"createdAtMs\":1000,\"updatedAtMs\":2000}");
        Files.writeString(dir.resolve("messages.jsonl"), messages);
        return dir;
    }

    private void database(boolean create) throws Exception {
        home = temporary.newFolder("minimax-review").toPath();
        Path sqlite = home.resolve("v2/sqlite/runtime-state.sqlite");
        if (!create) return;
        Files.createDirectories(sqlite.getParent());
        try (Connection c = DriverManager.getConnection("jdbc:sqlite:" + sqlite);
             var s = c.createStatement()) {
            s.execute("""
                    CREATE TABLE local_runtime_sessions (
                      session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL,
                      updated_at_ms INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
                      visibility TEXT NOT NULL DEFAULT 'visible',
                      session_kind TEXT NOT NULL DEFAULT 'unknown',
                      parent_session_id TEXT, workspace_dir TEXT, title TEXT,
                      created_at_ms INTEGER, history_relative_dir TEXT)
                    """);
        }
    }

    private void row(String id, String cwd, String kind, String visibility, String parent, int archived,
                     String relativeDir) throws Exception {
        Path sqlite = home.resolve("v2/sqlite/runtime-state.sqlite");
        try (Connection c = DriverManager.getConnection("jdbc:sqlite:" + sqlite);
             PreparedStatement s = c.prepareStatement("""
                     INSERT INTO local_runtime_sessions
                     (session_id, record_json, updated_at_ms, archived, visibility, session_kind,
                      parent_session_id, workspace_dir, title, created_at_ms, history_relative_dir)
                     VALUES (?, '{}', 2000, ?, ?, ?, ?, ?, 'database title', 1000, ?)
                     """)) {
            s.setString(1, id); s.setInt(2, archived); s.setString(3, visibility);
            s.setString(4, kind); s.setString(5, parent); s.setString(6, cwd); s.setString(7, relativeDir);
            s.executeUpdate();
        }
    }

    private String user(String text, String query) {
        return "{\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":"
                + new Gson().toJson(text) + "}]"
                + (query == null ? "" : ",\"genuineUserQueryText\":" + new Gson().toJson(query)) + "}}\n";
    }

    @Test
    public void restoresRealUsageFailureAndEmptyToolResult() throws Exception {
        database(false);
        session("mvs_usage", "{\"message\":{\"role\":\"assistant\",\"content\":["
                + "{\"type\":\"text\",\"text\":\"working\"},"
                + "{\"type\":\"toolCall\",\"id\":\"bad\",\"name\":\"bash\",\"arguments\":{}},"
                + "{\"type\":\"toolCall\",\"id\":\"empty\",\"name\":\"bash\",\"arguments\":{}}],"
                + "\"usage\":{\"input\":100,\"output\":20,\"cacheRead\":30,\"cacheWrite\":40,\"totalTokens\":190}}}\n"
                + "{\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"bad\",\"isError\":true,"
                + "\"content\":[{\"type\":\"text\",\"text\":\"denied\"}]}}\n"
                + "{\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"empty\",\"isError\":true,\"content\":[]}}\n");
        List<JsonObject> messages = new MiniMaxHistoryReader(home, new Gson())
                .getSessionMessages("mvs_usage", null, () -> false);
        JsonObject usage = messages.stream().map(JsonObject::getAsJsonObject)
                .filter(m -> m.has("usage")).map(m -> m.getAsJsonObject("usage"))
                .findFirst().orElseThrow(() -> new AssertionError("usage missing: " + messages));
        assertEquals(100, usage.get("input_tokens").getAsInt());
        assertEquals(20, usage.get("output_tokens").getAsInt());
        assertEquals(30, usage.get("cache_read_input_tokens").getAsInt());
        assertEquals(40, usage.get("cache_creation_input_tokens").getAsInt());
        assertEquals(190, usage.get("total_tokens").getAsInt());
        JsonObject failed = block(messages, 2);
        assertEquals("bad", failed.get("tool_use_id").getAsString());
        assertTrue(failed.get("is_error").getAsBoolean());
        JsonObject empty = block(messages, 4);
        assertEquals("empty", empty.get("tool_use_id").getAsString());
        assertTrue(empty.get("is_error").getAsBoolean());
    }

    private static JsonObject block(List<JsonObject> messages, int index) {
        return messages.get(index).getAsJsonObject("message").getAsJsonArray("content")
                .get(0).getAsJsonObject();
    }

    @Test
    public void preservesUserMarkupAndPrefersGenuineQuery() throws Exception {
        database(false);
        session("mvs_xml", user("<template><div/></template>\nwhy does this fail?", null)
                + user("<system-reminder>noise</system-reminder>\n<config><port>1</port></config>", "real question")
                + user("<system-reminder>noise</system-reminder>\nsecond question", null));
        var messages = new MiniMaxHistoryReader(home, new Gson()).getSessionMessages("mvs_xml", null, () -> false);
        assertEquals("<template><div/></template>\nwhy does this fail?", block(messages, 0).get("text").getAsString());
        assertEquals("real question", block(messages, 1).get("text").getAsString());
        assertEquals("second question", block(messages, 2).get("text").getAsString());
    }

    @Test
    public void canonicalUtf16RangeSelectsRealQueryWithoutDeletingUserMarkup() throws Exception {
        database(false);
        String prefix = "<system-reminder>😀 noise</system-reminder>\n";
        String full = prefix + "real?";
        session("mvs_range", "{\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":"
                + new Gson().toJson(full) + "}],\"canonicalTextRange\":{\"startOffset\":"
                + prefix.length() + ",\"endOffset\":" + full.length() + "}}}\n");
        var messages = new MiniMaxHistoryReader(home, new Gson()).getSessionMessages("mvs_range", null, () -> false);
        assertEquals("real?", block(messages, 0).get("text").getAsString());
    }

    @Test
    public void migratedTranscriptWinsOverLeftoverSnapshot() throws Exception {
        database(false);
        Path dir = session("mvs_migrated", user("new migrated turn", null));
        Files.writeString(dir.resolve("snapshot.json"), """
                {"record":{"sessionId":"mvs_migrated","workspaceDir":"E:/project","title":"old title"},
                 "displayMessages":[{"role":"user","msg_content":"old turn"}]}
                """);
        Files.writeString(dir.resolve("display.jsonl"),
                "{\"kind\":\"message.display_upserted\",\"msgId\":\"1\",\"seq\":1,"
                        + "\"message\":{\"role\":\"user\",\"msg_content\":\"stale display\"}}\n");
        MiniMaxHistoryReader reader = new MiniMaxHistoryReader(home, new Gson());
        var listed = reader.listSessionsForProject("E:/project");
        assertEquals(1, listed.size());
        assertEquals("old title", listed.get(0).title);
        assertEquals(1, listed.get(0).messageCount);
        var messages = reader.getSessionMessages("mvs_migrated", "E:/project", () -> false);
        assertEquals(1, messages.size());
        assertEquals("new migrated turn", block(messages, 0).get("text").getAsString());
    }

    @Test
    public void databaseScopesProjectsAndFiltersInternalSessions() throws Exception {
        database(true);
        Path a = session("mvs_a", user("a", null));
        Path b = session("mvs_b", user("b", null));
        session("mvs_hidden", user("hidden", null));
        session("mvs_subagent", user("child", null));
        session("mvs_archived", user("archived", null));
        session("mvs_orphan", user("orphan", null));
        session("mvs_noworkspace", user("no workspace", null));
        row("mvs_a", "E:/a", "conversation", "visible", null, 0, "2026/11/25/" + a.getFileName());
        row("mvs_b", "E:/b", "conversation", "visible", null, 0, "2026/11/25/" + b.getFileName());
        row("mvs_hidden", "E:/a", "task", "hidden", null, 0, null);
        row("mvs_subagent", "E:/a", "conversation", "visible", "mvs_a", 0, null);
        row("mvs_archived", "E:/a", "conversation", "visible", null, 1, null);
        row("mvs_noworkspace", null, "conversation", "visible", null, 0, null);
        MiniMaxHistoryReader reader = new MiniMaxHistoryReader(home, new Gson());
        List<MiniMaxHistoryReader.SessionInfo> aList = reader.listSessionsForProject("E:/a");
        assertEquals(1, aList.size());
        assertEquals("mvs_a", aList.get(0).sessionId);
        assertEquals("database title", aList.get(0).title);
        assertEquals(3, reader.listAllSessions().size());
        // Direct lookup honors workspace and rejects an internal session.
        assertEquals(1, reader.getSessionMessages("mvs_a", "E:/a", () -> false).size());
        assertEquals(0, reader.getSessionMessages("mvs_hidden", "E:/a").size());
        assertFalse(reader.deleteSession("mvs_b", "E:/a"));
        assertFalse(reader.deleteSession("mvs_hidden", "E:/a"));
        assertEquals(0, reader.getSessionMessages("mvs_orphan", "E:/a").size());
        assertEquals(0, reader.getSessionMessages("mvs_noworkspace", "E:/a").size());
        assertFalse(reader.deleteSession("mvs_orphan", "E:/a"));
        assertFalse(reader.deleteSession("mvs_noworkspace", "E:/a"));
    }

    @Test
    public void compactionSummarySurvivesAndEarlierSnapshotsAreIncluded() throws Exception {
        database(false);
        Path dir = session("mvs_compact",
                "{\"message\":{\"role\":\"compactionSummary\",\"summary\":\"earlier work summary\"}}\n"
                        + user("after compaction", null));
        Files.createDirectories(dir.resolve("snapshots"));
        Files.writeString(dir.resolve("snapshots/g000000000001--ctx_old.jsonl"),
                "{\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"before compaction\"}]}}\n");
        var messages = new MiniMaxHistoryReader(home, new Gson()).getSessionMessages("mvs_compact", null, () -> false);
        assertEquals(3, messages.size());
        assertEquals("before compaction", block(messages, 0).get("text").getAsString());
        assertEquals("earlier work summary", block(messages, 1).get("text").getAsString());
        assertEquals("after compaction", block(messages, 2).get("text").getAsString());
    }

    @Test
    public void turnsKeptByCompactionInBothFilesAreShownOnce() throws Exception {
        database(false);
        Path dir = session("mvs_retained",
                "{\"message_id\":\"m3\",\"message\":{\"role\":\"compactionSummary\",\"summary\":\"summary\"}}\n"
                        + "{\"message_id\":\"m2\"," + user("kept turn", null).substring(1)
                        + "{\"message_id\":\"m4\"," + user("after compaction", null).substring(1));
        Files.createDirectories(dir.resolve("snapshots"));
        Files.writeString(dir.resolve("snapshots/g000000000001--ctx_old.jsonl"),
                "{\"message_id\":\"m1\"," + user("before compaction", null).substring(1)
                        + "{\"message_id\":\"m2\"," + user("kept turn", null).substring(1));
        var messages = new MiniMaxHistoryReader(home, new Gson()).getSessionMessages("mvs_retained", null, () -> false);
        assertEquals(4, messages.size());
        assertEquals("before compaction", block(messages, 0).get("text").getAsString());
        assertEquals("kept turn", block(messages, 1).get("text").getAsString());
        assertEquals("summary", block(messages, 2).get("text").getAsString());
        assertEquals("after compaction", block(messages, 3).get("text").getAsString());
    }
}
