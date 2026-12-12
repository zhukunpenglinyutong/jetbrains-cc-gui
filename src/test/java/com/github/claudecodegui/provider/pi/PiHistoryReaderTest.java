package com.github.claudecodegui.provider.pi;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class PiHistoryReaderTest {

    @Test
    public void normalizePathConvertsBackslashesAndDriveCase() {
        assertEquals("c:/Users/83429/project",
                PiHistoryReader.normalizePath("C:\\Users\\83429\\project"));
        assertEquals("c:/Users/83429/project",
                PiHistoryReader.normalizePath("C:/Users/83429/project/"));
    }

    @Test
    public void pathsMatchIsCaseInsensitiveOnWindowsStylePaths() {
        assertTrue(PiHistoryReader.pathsMatch(
                "C:\\Users\\83429\\AppData\\project",
                "c:/Users/83429/AppData/project"));
        assertFalse(PiHistoryReader.pathsMatch(
                "C:\\Users\\83429\\project-a",
                "C:\\Users\\83429\\project-b"));
    }

    @Test
    public void listsAndLoadsSessionFromJsonl() throws Exception {
        Path root = Files.createTempDirectory("pi-history-test");
        Path cwdDir = root.resolve("--C-Users-83429-project--");
        Files.createDirectories(cwdDir);

        String sessionId = "019fe705-27fd-712e-a1be-f972ef3773f3";
        Path file = cwdDir.resolve("2026-08-09T14-55-02-653Z_" + sessionId + ".jsonl");
        String jsonl = ""
                + "{\"type\":\"session\",\"version\":3,\"id\":\"" + sessionId
                + "\",\"timestamp\":\"2026-08-09T14:55:02.653Z\",\"cwd\":\"C:\\\\Users\\\\83429\\\\project\"}\n"
                + "{\"type\":\"message\",\"id\":\"m1\",\"parentId\":null,\"timestamp\":\"2026-08-09T14:55:02.745Z\","
                + "\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"hello from windows\"}]}}\n"
                + "{\"type\":\"message\",\"id\":\"m2\",\"parentId\":\"m1\",\"timestamp\":\"2026-08-09T14:55:03.000Z\","
                + "\"message\":{\"role\":\"assistant\",\"content\":["
                + "{\"type\":\"thinking\",\"thinking\":\"hi\"},"
                + "{\"type\":\"text\",\"text\":\"你好\"},"
                + "{\"type\":\"toolCall\",\"id\":\"tool_1\",\"name\":\"bash\",\"arguments\":{\"command\":\"dir\"}}"
                + "]}}\n"
                + "{\"type\":\"message\",\"id\":\"m3\",\"parentId\":\"m2\",\"timestamp\":\"2026-08-09T14:55:04.000Z\","
                + "\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"tool_1\",\"toolName\":\"bash\","
                + "\"content\":[{\"type\":\"text\",\"text\":\"file1.txt\"}],\"isError\":false}}\n";
        Files.writeString(file, jsonl, StandardCharsets.UTF_8);

        PiHistoryReader reader = new PiHistoryReader(root, new Gson());

        List<PiHistoryReader.SessionInfo> listed =
                reader.listSessionsForProject("C:/Users/83429/project");
        assertEquals(1, listed.size());
        assertEquals(sessionId, listed.get(0).sessionId);
        assertTrue(listed.get(0).title.contains("hello from windows"));
        assertTrue(listed.get(0).messageCount >= 2);

        List<JsonObject> messages = reader.getSessionMessages(sessionId, "C:\\Users\\83429\\project");
        assertEquals(JsonParser.parseString("""
                [
                  {"type":"user","uuid":"m1","message":{"role":"user","content":[
                    {"type":"text","text":"hello from windows"}]}},
                  {"type":"assistant","uuid":"m2-think-2","message":{"role":"assistant","content":[
                    {"type":"thinking","thinking":"hi"}]}},
                  {"type":"assistant","uuid":"m2-text-3","message":{"role":"assistant","content":[
                    {"type":"text","text":"你好"}]}},
                  {"type":"assistant","message":{"role":"assistant","content":[
                    {"type":"tool_use","id":"tool_1","name":"bash","input":{"command":"dir"}}]}},
                  {"type":"user","message":{"role":"user","content":[
                    {"type":"tool_result","tool_use_id":"tool_1","is_error":false,"content":"file1.txt"}]}}
                ]
                """), new Gson().toJsonTree(messages));

        assertTrue(reader.deleteSession(sessionId, "C:/Users/83429/project"));
        assertTrue(reader.listSessionsForProject("C:/Users/83429/project").isEmpty());
    }

    @Test
    public void rejectsPathLikeSessionIds() {
        assertFalse(PiHistoryReader.isSafeSessionId("C:\\evil\\path"));
        assertFalse(PiHistoryReader.isSafeSessionId("../escape"));
        assertTrue(PiHistoryReader.isSafeSessionId("019fe705-27fd-712e-a1be-f972ef3773f3"));
    }
}
