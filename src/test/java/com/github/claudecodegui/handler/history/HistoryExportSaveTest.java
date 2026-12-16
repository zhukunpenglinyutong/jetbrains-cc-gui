package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.file.FileExportHandler;
import com.google.gson.JsonElement;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.nio.charset.StandardCharsets;

import static org.junit.Assert.*;

public class HistoryExportSaveTest {
    private static final String REQUEST = """
            {"sessionId":"12345678-abcd","title":"中文  a/b?","provider":"dsh","path":"/ignored"}
            """;
    private int saves;
    private String filename;
    private String content;
    private JsonElement messages = JsonParser.parseString("[]");
    private final HandlerContext context = new HandlerContext(null, null, null, null, null) {
        @Override public void executeJavaScriptQueued(String js) { fail("Unexpected body transfer"); }
    };
    private final FileExportHandler files = new FileExportHandler(context) {
        @Override public void saveJson(String name, String json) {
            saves++;
            filename = name;
            content = json;
        }
    };
    private final HistoryExportService service = new HistoryExportService(context) {
        @Override JsonElement loadMessagesForExport(String provider, String session, String cwd) {
            assertEquals("dsh", provider);
            return messages;
        }
    };

    @Test public void matchesBrowserJsonAndFilenameWithoutRoundTrip() throws Exception {
        for (int width : new int[]{1, 10 * 1024 * 1024}) {
            String expected = """
                    {
                      "sessionId": "12345678-abcd",
                      "title": "中文  a/b?",
                      "provider": "dsh",
                      "messages": [
                        {
                          "type": "user",
                          "content": "你好🙂\\n\\"quoted\\""
                        },
                        {
                          "type": "tool_result",
                          "content": [
                            {
                              "text": "%s"
                            }
                          ]
                        }
                      ]
                    }""".formatted("x".repeat(width));
            messages = JsonParser.parseString(expected).getAsJsonObject().get("messages");
            saves = 0;
            service.exportSession(REQUEST, "claude", "/project", files);
            assertEquals(1, saves);
            assertEquals("中文_a_b__12345678.json", filename);
            assertEquals(expected, content);
            assertEquals(width + 289, content.getBytes(StandardCharsets.UTF_8).length);
        }
    }

    @Test public void legacyRequestUsesCurrentProviderAndEmptyTranscript() throws Exception {
        service.exportSession("{\"sessionId\":\"abc\",\"title\":\"\"}", "dsh", "/project", files);
        assertEquals("session_abc.json", filename);
        assertEquals(1, saves);
        assertEquals(0, JsonParser.parseString(content).getAsJsonObject().getAsJsonArray("messages").size());
    }

    @Test public void suggestionIsALeafNameAndRespectsTheTitleLimit() throws Exception {
        String title = "a".repeat(50);
        service.exportSession(REQUEST.replace("中文  a/b?", title + "extra").replace("12345678", "../34:67"),
                "claude", "/project", files);
        assertEquals(title + "_.._34_67.json", filename);
    }

    @Test public void readerFailureNeverInvokesSaver() {
        assertThrows(IllegalArgumentException.class, () -> new HistoryExportService(context)
                .exportSession(REQUEST.replace("dsh", "unknown"), "claude", "/project", files));
        assertEquals(0, saves);
    }
}
