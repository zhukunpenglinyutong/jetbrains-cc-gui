package com.github.claudecodegui.provider.claude;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

public class ClaudeHistoryContentTest {
    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void missingReferenceKeepsTheOriginalTextAndMessageObject() {
        JsonObject user = message("before\n[Image #1: " + tmp.getRoot() + "/missing.png]\nafter");
        assertSame(user, ClaudeSessionQueryService.normalizeClaudeHistoryMessage(user));
    }

    @Test
    public void recoversAvailableImagesWithoutSwallowingTheMissingReference() throws IOException {
        Path image = image();
        String missing = "[Image #2: " + image.resolveSibling("missing.png") + "]";
        JsonObject user = message("[Image #1: " + image + "]\r\n" + missing + "\r\ncaption");
        JsonObject original = user.deepCopy();

        JsonArray content = normalizedContent(user);

        assertEquals(original, user);
        assertEquals(2, content.size());
        assertImage(content.get(0).getAsJsonObject());
        assertEquals(missing + "\ncaption", content.get(1).getAsJsonObject().get("text").getAsString());
    }

    @Test
    public void keepsNonTextBlocksInOrderAndDoesNotModifyTheInputArray() throws IOException {
        JsonObject user = JsonParser.parseString("""
                {"type":"user","uuid":"example","message":{"content":[
                  {"type":"tool_result","content":"result"},
                  {"type":"text","text":"placeholder"},
                  {"type":"text","text":"tail"},42
                ]}}
                """).getAsJsonObject();
        JsonArray blocks = user.getAsJsonObject("message").getAsJsonArray("content");
        blocks.get(1).getAsJsonObject().addProperty("text", "caption\n[Image #1: " + image() + "]");
        JsonObject original = user.deepCopy();

        JsonArray content = normalizedContent(user);

        assertEquals(5, content.size());
        assertEquals(blocks.get(0), content.get(0));
        assertImage(content.get(1).getAsJsonObject());
        assertEquals("caption", content.get(2).getAsJsonObject().get("text").getAsString());
        assertEquals(blocks.get(2), content.get(3));
        assertEquals(blocks.get(3), content.get(4));
        assertEquals(original, user);
    }

    @Test
    public void summariesCommandsAndAssistantMessagesDoNotRestoreQuotedImages() throws IOException {
        String reference = "[Image #1: " + image() + "]";
        JsonObject summary = message(reference);
        summary.addProperty("isCompactSummary", true);
        JsonObject command = message("<command-name>/compact</command-name>\n"
                + "<command-message>compact</command-message>\n<command-args>\n" + reference + "\n</command-args>");
        JsonObject assistant = message(reference);
        assistant.addProperty("type", "assistant");
        assertSame(summary, ClaudeSessionQueryService.normalizeClaudeHistoryMessage(summary));
        assertSame(command, ClaudeSessionQueryService.normalizeClaudeHistoryMessage(command));
        assertSame(assistant, ClaudeSessionQueryService.normalizeClaudeHistoryMessage(assistant));
    }

    private JsonObject message(String text) {
        JsonObject user = new JsonObject();
        user.addProperty("type", "user");
        JsonObject body = new JsonObject();
        body.addProperty("content", text);
        user.add("message", body);
        return user;
    }

    private Path image() throws IOException {
        return Files.write(tmp.newFile("sample image.png").toPath(), new byte[] {1, 2, 3});
    }

    private static JsonArray normalizedContent(JsonObject user) {
        return ClaudeSessionQueryService.normalizeClaudeHistoryMessage(user)
                .getAsJsonObject("message").getAsJsonArray("content");
    }

    private static void assertImage(JsonObject block) {
        assertEquals("image", block.get("type").getAsString());
        assertEquals("sample image.png", block.get("alt").getAsString());
        assertTrue(block.get("src").getAsString().endsWith(";base64,AQID"));
    }
}
