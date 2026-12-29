package com.github.claudecodegui.provider.kimi;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CancellationException;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class KimiHistoryReaderTest {

    @Rule
    public final TemporaryFolder temporaryFolder = new TemporaryFolder();

    @Test
    public void pathsMatchNormalizesWindowsSeparators() {
        assertTrue(KimiHistoryReader.pathsMatch(
                "C:\\Users\\83429\\project",
                "c:/Users/83429/project"));
        assertFalse(KimiHistoryReader.pathsMatch(
                "C:\\Users\\83429\\a",
                "C:\\Users\\83429\\b"));
    }

    @Test
    public void listsAndLoadsSessionFromStateAndWire() throws Exception {
        Path home = temporaryFolder.newFolder("kimi-history-test").toPath();
        String sessionId = "session_de850817-a553-410e-ad95-9ccbb2ae748d";
        Path sessionDir = home.resolve("sessions")
                .resolve("wd_project_abc")
                .resolve(sessionId);
        Files.createDirectories(sessionDir.resolve("agents").resolve("main"));

        Files.writeString(sessionDir.resolve("state.json"), """
                {
                  "createdAt": "2026-07-24T10:45:31.555Z",
                  "updatedAt": "2026-07-24T10:47:59.808Z",
                  "title": "Windows Kimi review",
                  "workDir": "C:\\\\Users\\\\83429\\\\project",
                  "lastPrompt": "hello kimi"
                }
                """, StandardCharsets.UTF_8);

        Path wire = sessionDir.resolve("agents").resolve("main").resolve("wire.jsonl");
        String wireJsonl = ""
                + "{\"type\":\"metadata\",\"protocol_version\":\"1.4\"}\n"
                + "{\"type\":\"context.append_message\",\"message\":{\"role\":\"user\",\"content\":["
                + "{\"type\":\"text\",\"text\":\"hello from windows\"}]},\"time\":1000}\n"
                + "{\"type\":\"context.append_loop_event\",\"event\":{\"type\":\"content.part\","
                + "\"part\":{\"type\":\"think\",\"think\":\"thinking...\"}},\"time\":1001}\n"
                + "{\"type\":\"context.append_loop_event\",\"event\":{\"type\":\"content.part\","
                + "\"part\":{\"type\":\"text\",\"text\":\"你好\"}},\"time\":1002}\n"
                + "{\"type\":\"context.append_loop_event\",\"event\":{\"type\":\"tool.call\","
                + "\"toolCallId\":\"tool_1\",\"name\":\"Bash\",\"args\":{\"command\":\"dir\"}},\"time\":1003}\n"
                + "{\"type\":\"context.append_loop_event\",\"event\":{\"type\":\"tool.result\","
                + "\"toolCallId\":\"tool_1\",\"result\":{\"output\":\"file1.txt\"}},\"time\":1004}\n";
        Files.writeString(wire, wireJsonl, StandardCharsets.UTF_8);

        KimiHistoryReader reader = new KimiHistoryReader(home, new Gson());

        List<KimiHistoryReader.SessionInfo> listed =
                reader.listSessionsForProject("C:/Users/83429/project");
        assertEquals(1, listed.size());
        assertEquals(sessionId, listed.get(0).sessionId);
        assertEquals("Windows Kimi review", listed.get(0).title);
        assertTrue(listed.get(0).messageCount >= 2);

        List<JsonObject> messages = reader.getSessionMessages(sessionId, "C:\\Users\\83429\\project");
        assertFalse(messages.isEmpty());
        assertEquals("user", messages.get(0).get("type").getAsString());

        boolean hasThink = messages.stream().anyMatch(m ->
                m.has("message")
                        && m.getAsJsonObject("message").has("content")
                        && m.getAsJsonObject("message").getAsJsonArray("content").toString().contains("thinking"));
        boolean hasTool = messages.stream().anyMatch(m ->
                m.has("message")
                        && m.getAsJsonObject("message").has("content")
                        && m.getAsJsonObject("message").getAsJsonArray("content").toString().contains("tool_use"));
        boolean hasToolResult = messages.stream().anyMatch(m ->
                m.has("message")
                        && m.getAsJsonObject("message").has("content")
                        && m.getAsJsonObject("message").getAsJsonArray("content").toString().contains("tool_result"));
        assertTrue(hasThink);
        assertTrue(hasTool);
        assertTrue(hasToolResult);

        Files.writeString(wire, wireJsonl + """
                {"type":"context.append_loop_event","event":{"type":"tool.call","toolCallId":"tool_2","name":"Shell"}}
                {"type":"context.append_loop_event","event":{"type":"tool.result","toolCallId":"tool_2","result":{"output":"","is_error":true}}}
                """, StandardCharsets.UTF_8);
        List<JsonObject> updated = reader.getSessionMessages(sessionId, "C:/Users/83429/project");
        JsonObject failure = updated.get(updated.size() - 1).getAsJsonObject("message")
                .getAsJsonArray("content").get(0).getAsJsonObject();
        assertEquals("tool_2", failure.get("tool_use_id").getAsString());
        assertTrue(failure.get("is_error").getAsBoolean());
        assertEquals("", failure.get("content").getAsString());

        assertTrue(reader.deleteSession(sessionId, "C:/Users/83429/project"));
        assertTrue(reader.listSessionsForProject("C:/Users/83429/project").isEmpty());
    }

    @Test
    public void restoresOnlyLoopAssistantRowsAndKeepsToolPairsInWireOrder() throws Exception {
        Path home = temporaryFolder.newFolder().toPath();
        Path session = Files.createDirectories(home.resolve("sessions/work/session_1"));
        Files.writeString(session.resolve("state.json"), "{\"workDir\":\"/project\"}");
        Path wire = Files.createDirectories(session.resolve("agents/main")).resolve("wire.jsonl");
        Files.writeString(wire, """
                {"type":"context.append_message","message":{"role":"user","content":"again"}}
                {"type":"turn.prompt","input":["again"]}
                {"type":"context.append_loop_event","event":{"type":"content.part","part":{"type":"think","think":"plan"}}}
                {"type":"context.append_loop_event","event":{"type":"content.part","part":{"type":"text","text":"answer"}}}
                {"type":"context.append_message","message":{"role":"assistant","content":"answer"}}
                {"type":"context.append_loop_event","event":{"type":"tool.call","name":"Read","toolCallId":"a","args":{"file":"f"}}}
                {"type":"context.append_loop_event","event":{"type":"tool.call","name":"Read","uuid":"b"}}
                {"type":"context.append_message","message":{"role":"tool","content":"duplicate"}}
                {"type":"context.append_loop_event","event":{"type":"tool.result","toolCallId":"b","result":{"error":"failed"}}}
                {"type":"context.append_loop_event","event":{"type":"tool.result","toolCallId":"a","result":{"output":"file\\n contents"}}}
                {"type":"context.append_message","message":{"role":"user","content":[{"type":"text","text":"again"}]}}
                """);

        Gson gson = new Gson();
        KimiHistoryReader reader = new KimiHistoryReader(home, gson);
        List<JsonObject> rows = reader.getSessionMessages("session_1", "/project");
        assertEquals(JsonParser.parseString("""
                [
                  {"type":"user","uuid":"kimi-user-1","message":{"role":"user","content":[{"type":"text","text":"again"}]}},
                  {"type":"assistant","uuid":"kimi-think-2","message":{"role":"assistant","content":[{"type":"thinking","thinking":"plan"}]}},
                  {"type":"assistant","uuid":"kimi-text-3","message":{"role":"assistant","content":[{"type":"text","text":"answer"}]}},
                  {"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"Read","input":{"file":"f"}}]}},
                  {"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"b","name":"Read","input":{}}]}},
                  {"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"b","content":"failed","is_error":true}]}},
                  {"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"file contents","is_error":false}]}},
                  {"type":"user","uuid":"kimi-user-4","message":{"role":"user","content":[{"type":"text","text":"again"}]}}
                ]
                """), gson.toJsonTree(rows));
        assertEquals(3, reader.listSessionsForProject("/project").get(0).messageCount);
        assertEquals(rows, reader.getSessionMessages("session_1", "/project"));
    }

    @Test
    public void skipsMalformedEventsWithoutConsumingFallbackIds() throws Exception {
        Path wire = temporaryFolder.newFile("wire.jsonl").toPath();
        Files.writeString(wire, """
                {broken
                {"type":"context.append_loop_event","event":{"type":"content.part","part":{"type":"text","text":" "}}}
                {"type":"context.append_message","message":{"role":"system","content":"metadata"}}
                {"type":"turn.prompt","input":["first",{"text":"second"}]}
                {"type":"context.append_loop_event","event":{"type":"tool.call","args":false}}
                {"type":"context.append_loop_event","event":{"type":"tool.result","isError":true,"result":{"output":[1,2]}}}
                {"type":"context.append_loop_event","event":{"type":"content.part","part":{"type":"text","text":"done"}}}
                """);
        List<JsonObject> rows = new KimiHistoryReader(wire.getParent(), new Gson()).parseWireToMessages(wire);
        assertEquals(4, rows.size());
        assertEquals("kimi-prompt-1", rows.get(0).get("uuid").getAsString());
        assertEquals("first\nsecond", block(rows.get(0)).get("text").getAsString());
        assertEquals("kimi-tool-2", block(rows.get(1)).get("id").getAsString());
        assertEquals("tool", block(rows.get(1)).get("name").getAsString());
        assertEquals("kimi-tool-3", block(rows.get(2)).get("tool_use_id").getAsString());
        assertEquals("[1,2]", block(rows.get(2)).get("content").getAsString());
        assertTrue(block(rows.get(2)).get("is_error").getAsBoolean());
        assertEquals("kimi-text-4", rows.get(3).get("uuid").getAsString());
    }

    private static JsonObject block(JsonObject row) {
        return row.getAsJsonObject("message").getAsJsonArray("content").get(0).getAsJsonObject();
    }

    @Test
    public void cancellationDuringSkippedLinesDoesNotAffectTheNextRead() throws Exception {
        Path home = temporaryFolder.newFolder().toPath();
        Path wire = Files.createDirectories(home.resolve("sessions/work/session_2/agents/main")).resolve("wire.jsonl");
        Files.writeString(wire, "{broken\n".repeat(32) + """
                {"type":"context.append_loop_event","event":{"type":"tool.result","result":"%s"}}
                """.formatted("x".repeat(20_001)));

        KimiHistoryReader reader = new KimiHistoryReader(home, new Gson());
        AtomicInteger checks = new AtomicInteger();
        assertThrows(CancellationException.class,
                () -> reader.getSessionMessages("session_2", null, () -> checks.incrementAndGet() >= 16));
        List<JsonObject> rows = reader.getSessionMessages("session_2", null);
        assertEquals(1, rows.size());
        assertEquals("kimi-tool-1", block(rows.get(0)).get("tool_use_id").getAsString());
        assertEquals("x".repeat(19_999) + "…", block(rows.get(0)).get("content").getAsString());
    }

    @Test
    public void rejectsUnsafeSessionIds() {
        assertFalse(KimiHistoryReader.isSafeSessionId("../escape"));
        assertFalse(KimiHistoryReader.isSafeSessionId("C:\\evil"));
        assertTrue(KimiHistoryReader.isSafeSessionId("session_de850817-a553-410e-ad95-9ccbb2ae748d"));
    }
}
