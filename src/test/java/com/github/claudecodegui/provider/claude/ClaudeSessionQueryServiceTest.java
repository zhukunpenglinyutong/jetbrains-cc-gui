package com.github.claudecodegui.provider.claude;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

public class ClaudeSessionQueryServiceTest {

    /** Summary text and slash command arguments can quote headings used by legacy IDE carriers. */
    @Test
    public void historyPreservesCompactSummaryAndCommandArguments() {
        String quotedContext = "Keep the decisions.\n\n## Workspace Context\n\nPreserve the test workspace.";
        JsonObject summary = createUserMessage("Summary of the conversation:\n" + quotedContext);
        summary.addProperty("isCompactSummary", true);
        JsonObject command = createUserMessage("<command-name>/compact</command-name>\n"
                + "<command-message>compact</command-message>\n<command-args>" + quotedContext + "</command-args>");

        assertEquals(summary, ClaudeSessionQueryService.normalizeClaudeHistoryMessage(summary));
        assertEquals(command, ClaudeSessionQueryService.normalizeClaudeHistoryMessage(command));
    }

    @Test
    public void historyStripsSeparateIdeReminderBlockAndPreservesAttachmentsAndIdentity() {
        JsonObject raw = JsonParser.parseString("""
                {"type":"user","uuid":"user-uuid","message":{"content":[
                  {"type":"text","text":"Explain this diff"},
                  {"type":"image","source":{"type":"base64","data":"image-bytes"}},
                  {"type":"text","text":"<system-reminder>\\nThe following IDE context applies only to this user message.\\nIDE context for this turn\\n</system-reminder>"}
                ]}}
                """).getAsJsonObject();
        JsonObject original = raw.deepCopy();

        JsonObject normalized = ClaudeSessionQueryService.normalizeClaudeHistoryMessage(raw);

        JsonArray blocks = normalized.getAsJsonObject("message").getAsJsonArray("content");
        assertEquals(2, blocks.size());
        assertEquals("Explain this diff", blocks.get(0).getAsJsonObject().get("text").getAsString());
        assertEquals(original.getAsJsonObject("message").getAsJsonArray("content").get(1), blocks.get(1));
        assertEquals("user-uuid", normalized.get("uuid").getAsString());
        assertEquals(original, raw);
    }

    @Test
    public void normalizeClaudeHistoryMessageRestoresImageBlocksAndKeepsUserText() throws IOException {
        Path imagePath = Files.createTempFile("claude-history-image", ".png");
        try {
            Files.write(imagePath, "png-bytes".getBytes(StandardCharsets.UTF_8));

            JsonObject normalized = ClaudeSessionQueryService.normalizeClaudeHistoryMessage(
                    createUserMessage("[Image #1: " + imagePath + "]\n\n"
                            + "The user has attached the image(s) above. Please use the Read tool to view them.\n\n"
                            + "请分析这张图片")
            );

            JsonArray contentBlocks = normalized.getAsJsonObject("message").getAsJsonArray("content");
            assertEquals(2, contentBlocks.size());
            assertEquals("image", contentBlocks.get(0).getAsJsonObject().get("type").getAsString());
            assertTrue(contentBlocks.get(0).getAsJsonObject().get("src").getAsString().startsWith("data:image/png;base64,"));
            assertEquals("text", contentBlocks.get(1).getAsJsonObject().get("type").getAsString());
            assertEquals("请分析这张图片", contentBlocks.get(1).getAsJsonObject().get("text").getAsString());
        } finally {
            Files.deleteIfExists(imagePath);
        }
    }

    @Test
    public void normalizeClaudeHistoryMessageKeepsImageOnlyPromptAsImageBlock() throws IOException {
        Path imagePath = Files.createTempFile("claude-history-image-only", ".png");
        try {
            Files.write(imagePath, "png-bytes".getBytes(StandardCharsets.UTF_8));

            JsonObject normalized = ClaudeSessionQueryService.normalizeClaudeHistoryMessage(
                    createUserMessage("[Image #1: " + imagePath + "]\n\n"
                            + "The user has attached the image(s) above. Please use the Read tool to view them.")
            );

            JsonArray contentBlocks = normalized.getAsJsonObject("message").getAsJsonArray("content");
            assertEquals(1, contentBlocks.size());
            assertEquals("image", contentBlocks.get(0).getAsJsonObject().get("type").getAsString());
            assertTrue(contentBlocks.get(0).getAsJsonObject().get("src").getAsString().startsWith("data:image/png;base64,"));
        } finally {
            Files.deleteIfExists(imagePath);
        }
    }

    @Test
    public void normalizeClaudeHistoryMessageStripsAppendedProjectModulesContext() throws IOException {
        Path imagePath = Files.createTempFile("claude-history-image-context", ".png");
        try {
            Files.write(imagePath, "png-bytes".getBytes(StandardCharsets.UTF_8));

            JsonObject normalized = ClaudeSessionQueryService.normalizeClaudeHistoryMessage(
                    createUserMessage("[Image #1: " + imagePath + "]\n\n"
                            + "The user has attached the image(s) above. Please use the Read tool to view them.\n\n"
                            + "用户原始描述\n\n"
                            + "## Project Modules\n\n"
                            + "This project contains multiple modules:\n"
                            + "- `idea-claude-code-gui`\n")
            );

            JsonArray contentBlocks = normalized.getAsJsonObject("message").getAsJsonArray("content");
            assertEquals(2, contentBlocks.size());
            assertEquals("image", contentBlocks.get(0).getAsJsonObject().get("type").getAsString());
            assertEquals("text", contentBlocks.get(1).getAsJsonObject().get("type").getAsString());
            assertEquals("用户原始描述", contentBlocks.get(1).getAsJsonObject().get("text").getAsString());
        } finally {
            Files.deleteIfExists(imagePath);
        }
    }

    private JsonObject createUserMessage(String text) {
        JsonObject textBlock = new JsonObject();
        textBlock.addProperty("type", "text");
        textBlock.addProperty("text", text);

        JsonArray content = new JsonArray();
        content.add(textBlock);

        JsonObject message = new JsonObject();
        message.addProperty("role", "user");
        message.add("content", content);

        JsonObject raw = new JsonObject();
        raw.addProperty("type", "user");
        raw.add("message", message);
        return raw;
    }
}
