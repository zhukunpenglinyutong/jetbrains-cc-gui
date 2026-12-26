package com.github.claudecodegui.session;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

public class MessageParserTest {

    @Test
    public void restoreFrontendTimestampIgnoresInvalidDatesAndAcceptsEpochZero() {
        ClaudeSession.Message message = new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "prompt");
        JsonObject envelope = new JsonObject();
        envelope.addProperty("timestamp", "0");
        MessageParser.restoreFrontendTimestamp(message, envelope);
        assertEquals(0L, message.timestamp);

        envelope.addProperty("timestamp", 9_000_000_000_000_000L);
        MessageParser.restoreFrontendTimestamp(message, envelope);
        assertEquals(0L, message.timestamp);
        envelope.addProperty("timestamp", "+999999999-12-31T23:59:59Z");
        MessageParser.restoreFrontendTimestamp(message, envelope);
        assertEquals(0L, message.timestamp);
    }

    /**
     * A history reload must forward the compact boundary so the webview can
     * pair it with the summary row instead of losing the compaction stats.
     */
    @Test
    public void parseServerMessageForwardsCompactBoundaryAsSystemMessage() {
        MessageParser parser = new MessageParser();

        JsonObject metadata = new JsonObject();
        metadata.addProperty("trigger", "manual");
        metadata.addProperty("preTokens", 81779);

        JsonObject raw = new JsonObject();
        raw.addProperty("type", "system");
        raw.addProperty("subtype", "compact_boundary");
        raw.addProperty("uuid", "boundary-uuid");
        raw.add("compactMetadata", metadata);

        ClaudeSession.Message parsed = parser.parseServerMessage(raw);

        assertNotNull(parsed);
        assertEquals(ClaudeSession.Message.Type.SYSTEM, parsed.type);
        assertEquals(raw, parsed.raw);
    }

    /** Keep transcript text quoted by the compactor, including user-context headings. */
    @Test
    public void parseServerMessagePreservesCompactionSummaryText() {
        String text = "Earlier command used <command-args>keep notes</command-args>."
                + "\n\n## Workspace Context\n\nThe user wanted to retain this section.";
        JsonObject message = new JsonObject();
        message.addProperty("content", text);
        JsonObject raw = new JsonObject();
        raw.addProperty("type", "user");
        raw.addProperty("isCompactSummary", true);
        raw.add("message", message);

        ClaudeSession.Message parsed = new MessageParser().parseServerMessage(raw);

        assertNotNull(parsed);
        assertEquals(text, parsed.content);
        assertEquals(raw, parsed.raw);
    }

    @Test
    public void parseServerMessageKeepsUserMessageWithOnlyImageBlocks() {
        MessageParser parser = new MessageParser();

        JsonObject imageBlock = new JsonObject();
        imageBlock.addProperty("type", "image");
        imageBlock.addProperty("src", "data:image/png;base64,abc123");

        JsonArray content = new JsonArray();
        content.add(imageBlock);

        JsonObject message = new JsonObject();
        message.add("content", content);

        JsonObject raw = new JsonObject();
        raw.addProperty("type", "user");
        raw.add("message", message);

        ClaudeSession.Message parsed = parser.parseServerMessage(raw);

        assertNotNull(parsed);
        assertEquals(ClaudeSession.Message.Type.USER, parsed.type);
        assertEquals("", parsed.content);
        assertEquals(raw, parsed.raw);
    }

    @Test
    public void parseServerMessageKeepsUserMessageWithOnlyAttachmentBlocks() {
        MessageParser parser = new MessageParser();

        JsonObject attachment = new JsonObject();
        attachment.addProperty("type", "attachment");
        attachment.addProperty("fileName", "notes.txt");

        JsonArray content = new JsonArray();
        content.add(attachment);

        JsonObject message = new JsonObject();
        message.add("content", content);

        JsonObject raw = new JsonObject();
        raw.addProperty("type", "user");
        raw.add("message", message);

        ClaudeSession.Message parsed = parser.parseServerMessage(raw);

        assertNotNull(parsed);
        assertEquals(ClaudeSession.Message.Type.USER, parsed.type);
        assertEquals("", parsed.content);
        assertEquals(raw, parsed.raw);
    }

    @Test
    public void parseServerMessageUnwrapsNormalizedToolUseRawPayload() {
        MessageParser parser = new MessageParser();

        JsonObject toolUse = new JsonObject();
        toolUse.addProperty("type", "tool_use");
        toolUse.addProperty("id", "call-1");
        toolUse.addProperty("name", "glob");
        JsonObject input = new JsonObject();
        input.addProperty("command", "rg TODO");
        toolUse.add("input", input);

        JsonArray content = new JsonArray();
        content.add(toolUse);

        JsonObject normalizedRaw = new JsonObject();
        normalizedRaw.add("content", content);
        normalizedRaw.addProperty("role", "assistant");

        JsonObject envelope = new JsonObject();
        envelope.addProperty("type", "assistant");
        envelope.addProperty("content", "Tool: glob");
        envelope.add("raw", normalizedRaw);

        ClaudeSession.Message parsed = parser.parseServerMessage(envelope);

        assertNotNull(parsed);
        assertEquals(ClaudeSession.Message.Type.ASSISTANT, parsed.type);
        assertEquals("Tool: glob", parsed.content);
        assertEquals(normalizedRaw, parsed.raw);
        assertFalse(parsed.raw.has("raw"));
        assertEquals("tool_use", parsed.raw.getAsJsonArray("content").get(0).getAsJsonObject().get("type").getAsString());
    }

    @Test
    public void parseServerMessageKeepsNormalizedImageOnlyMessage() {
        MessageParser parser = new MessageParser();

        JsonObject imageBlock = new JsonObject();
        imageBlock.addProperty("type", "image");
        imageBlock.addProperty("src", "data:image/png;base64,abc123");

        JsonArray content = new JsonArray();
        content.add(imageBlock);

        JsonObject normalizedRaw = new JsonObject();
        normalizedRaw.add("content", content);
        normalizedRaw.addProperty("role", "user");

        JsonObject envelope = new JsonObject();
        envelope.addProperty("type", "user");
        envelope.addProperty("content", "");
        envelope.add("raw", normalizedRaw);

        ClaudeSession.Message parsed = parser.parseServerMessage(envelope);

        assertNotNull(parsed);
        assertEquals(ClaudeSession.Message.Type.USER, parsed.type);
        assertEquals("", parsed.content);
        assertEquals(normalizedRaw, parsed.raw);
    }

    @Test
    public void parseServerMessageDropsNoResponseRequestedAssistantPlaceholder() {
        MessageParser parser = new MessageParser();

        JsonObject contentBlock = new JsonObject();
        contentBlock.addProperty("type", "text");
        contentBlock.addProperty("text", "No response requested.");

        JsonArray content = new JsonArray();
        content.add(contentBlock);

        JsonObject message = new JsonObject();
        message.add("content", content);

        JsonObject raw = new JsonObject();
        raw.addProperty("type", "assistant");
        raw.add("message", message);

        assertNull(parser.parseServerMessage(raw));
    }

    @Test
    public void parseServerMessageSanitizesAppendedGrokRulesInUserContentAndRawBlocks() {
        MessageParser parser = new MessageParser();

        JsonObject textBlock = new JsonObject();
        textBlock.addProperty("type", "text");
        textBlock.addProperty("text", "hi\n\n## Global Grok Rules (~/.grok/grok-rules.md)\n\n- Rule 1");

        JsonArray content = new JsonArray();
        content.add(textBlock);

        JsonObject message = new JsonObject();
        message.add("content", content);

        JsonObject raw = new JsonObject();
        raw.addProperty("type", "user");
        raw.add("message", message);

        ClaudeSession.Message parsed = parser.parseServerMessage(raw);

        assertNotNull(parsed);
        assertEquals(ClaudeSession.Message.Type.USER, parsed.type);
        assertEquals("hi", parsed.content);
        String rawText = parsed.raw.getAsJsonObject("message")
                .getAsJsonArray("content")
                .get(0).getAsJsonObject()
                .get("text").getAsString();
        assertEquals("hi", rawText);
    }
}
