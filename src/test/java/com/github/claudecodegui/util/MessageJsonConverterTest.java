package com.github.claudecodegui.util;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.CustomModelContextWindowProvider;
import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class MessageJsonConverterTest {

    /** A tool-only prefix still separates the next thought from the previous tool. */
    @Test
    public void replayKeepsZeroOffsetsAfterToolOnlyPrefix() {
        var assistant = new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "", JsonParser.parseString("""
                {"message":{"content":[{"type":"tool_use","id":"t"}]}}
                """).getAsJsonObject());
        JsonObject baseline = MessageJsonConverter.buildStreamingReplayBaseline(List.of(assistant), true);
        assertEquals(JsonParser.parseString("""
                [{"contentLength":0,"thinkingLength":0}]
                """), baseline.get("boundaries"));
    }

    /** Mixed envelopes must select the same block array as the WebView. */
    @Test
    public void replayPrefersNestedBlocksAndFallsBackToOuterBlocksForStringBodies() {
        var raw = JsonParser.parseString("""
                {"content":[{"type":"thinking","thinking":"outer"}],
                 "message":{"content":[{"type":"thinking","thinking":"nested"}]}}
                """).getAsJsonObject();
        var assistant = new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "", raw);
        assertEquals("nested", MessageJsonConverter.buildStreamingReplayBaseline(List.of(assistant), false).get("thinking").getAsString());
        raw.getAsJsonObject("message").addProperty("content", "summary");
        assertEquals("outer", MessageJsonConverter.buildStreamingReplayBaseline(List.of(assistant), false).get("thinking").getAsString());
    }

    /** A steer continues the current reply while a deferred prompt starts a new one. */
    @Test
    public void replayBaselineSkipsOnlySteersInsertedIntoTheCurrentTurn() {
        var assistant = new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "Opening");
        var steer = new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "Keep going",
                JsonParser.parseString("{\"steered\":true,\"steerId\":\"s1\"}").getAsJsonObject());
        assertEquals("Opening", MessageJsonConverter.buildStreamingReplayBaseline(List.of(assistant, steer), false).get("content").getAsString());

        steer.raw.addProperty("steered", false);
        assertEquals("", MessageJsonConverter.buildStreamingReplayBaseline(List.of(assistant, steer), false).get("content").getAsString());
    }

    /** Reloading between compaction and the next delta must not replay the closed text. */
    @Test
    public void replayStopsAtCompactionEvenBeforeTheSummary() {
        var assistant = new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "before");
        var boundary = new ClaudeSession.Message(ClaudeSession.Message.Type.SYSTEM, "",
                JsonParser.parseString("{\"subtype\":\"compact_boundary\"}").getAsJsonObject());
        var summary = new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "summary",
                JsonParser.parseString("{\"isCompactSummary\":true}").getAsJsonObject());
        var partialSummary = new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "partial", JsonParser.parseString("""
                {"isCompactSummary":true,"summarizeMetadata":{"messagesSummarized":4}}
                """).getAsJsonObject());
        for (var row : List.of(boundary, summary, partialSummary)) {
            var baseline = MessageJsonConverter.buildStreamingReplayBaseline(List.of(assistant, row), false);
            assertEquals("", baseline.get("content").getAsString());
        }
    }

    /** History rows with a display label or an assistant-role summary do not start another turn. */
    @Test
    public void replayIgnoresStructuredResultsAndAssistantSummaries() {
        var assistant = new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "Opening");
        var result = new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "Result", JsonParser.parseString("""
                {"message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"done"}]}}
                """).getAsJsonObject());
        var summary = new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "Summary",
                JsonParser.parseString("{\"isCompactSummary\":true}").getAsJsonObject());
        JsonObject baseline = MessageJsonConverter.buildStreamingReplayBaseline(List.of(assistant, result, summary), false);
        assertEquals("Opening", baseline.get("content").getAsString());
    }

    @Rule
    public final TemporaryFolder temporaryFolder = new TemporaryFolder();

    @Test
    public void codexUsageDisplayPrefersOnlyTheSelectedModelsCustomWindow() throws Exception {
        Path config = temporaryFolder.newFile("config.json").toPath();
        Files.writeString(config, """
                {"customModelContextWindows":{"codex":{"custom-model":256000}}}
                """);
        CustomModelContextWindowProvider.setInstanceForTests(CustomModelContextWindowProvider.createForTests(config));
        try {
            HandlerContext context = new HandlerContext(null, null, null, null, null);
            context.setCurrentProvider("codex");
            context.setCurrentModel("startup-model");
            ClaudeSession session = new ClaudeSession(null, null, null, null);
            session.setProvider("codex");
            session.setModelVerbatim("custom-model");
            context.setSession(session);
            JsonObject raw = JsonParser.parseString("""
                    {"usage":{"input_tokens":139800,"output_tokens":5000,"model_context_window":475000}}
                    """).getAsJsonObject();
            List<ClaudeSession.Message> messages = List.of(
                    new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "done", raw));

            JsonObject custom = JsonParser.parseString(MessageJsonConverter.buildUsageUpdateJson(messages, context)).getAsJsonObject();
            assertEquals(256_000, custom.get("maxTokens").getAsInt());
            assertEquals(139_800, custom.get("usedTokens").getAsInt());
            assertEquals(54, custom.get("percentage").getAsInt());
            assertEquals(475_000, raw.getAsJsonObject("usage").get("model_context_window").getAsInt());

            session.setModelVerbatim("another-model");
            JsonObject reported = JsonParser.parseString(MessageJsonConverter.buildUsageUpdateJson(messages, context)).getAsJsonObject();
            assertEquals(475_000, reported.get("maxTokens").getAsInt());
        } finally {
            CustomModelContextWindowProvider.setInstanceForTests(null);
        }
    }

    /** A replay starts after the active assistant's text, reasoning and closed blocks. */
    @Test
    public void replayBaselineUsesActiveAssistantAcrossToolResults() {
        JsonObject raw = JsonParser.parseString("""
                {"message":{"content":[
                  {"type":"thinking","thinking":"Plan"},
                  {"type":"text","text":"Checking"},
                  {"type":"tool_use","id":"tool-1","name":"Read"},
                  {"type":"thinking","text":"Next"}
                ]}}
                """).getAsJsonObject();
        var assistant = new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "Checking", raw);
        var toolResult = new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "[tool_result]");
        var summary = new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "Compact summary",
                JsonParser.parseString("{\"isCompactSummary\":true,\"summarizeMetadata\":{\"native\":true}}").getAsJsonObject());
        var question = new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "Next question");

        var messages = List.of(assistant, toolResult, summary);
        JsonObject baseline = MessageJsonConverter.buildStreamingReplayBaseline(messages, false);
        assertEquals("Checking", baseline.get("content").getAsString());
        assertEquals("PlanNext", baseline.get("thinking").getAsString());
        assertEquals(JsonParser.parseString("""
                [{"contentLength":0,"thinkingLength":4},{"contentLength":8,"thinkingLength":4}]
                """), baseline.get("boundaries"));

        JsonArray closed = MessageJsonConverter.buildStreamingReplayBaseline(messages, true).getAsJsonArray("boundaries");
        assertEquals(JsonParser.parseString("{\"contentLength\":8,\"thinkingLength\":8}"), closed.get(2));

        JsonObject nextTurn = MessageJsonConverter.buildStreamingReplayBaseline(List.of(assistant, toolResult, summary, question), false);
        assertEquals("", nextTurn.get("content").getAsString());
        assertEquals("", nextTurn.get("thinking").getAsString());
        assertTrue(nextTurn.getAsJsonArray("boundaries").isEmpty());
    }

    @Test
    public void userTransportStripsPerTurnContextFromDisplayAndRawBlocksWithoutMutatingTranscript() {
        JsonObject raw = JsonParser.parseString("""
                {"type":"user","uuid":"user-uuid","message":{"content":[
                  {"type":"text","text":"Explain this diff"},
                  {"type":"image","source":{"type":"base64","data":"image-bytes"}},
                  {"type":"tool_result","tool_use_id":"tool-1","content":"<system-reminder>tool output</system-reminder>"},
                  {"type":"text","text":"<system-reminder>\\nThe following IDE context applies only to this user message.\\nIDE context for this turn\\n</system-reminder>"}
                ]}}
                """).getAsJsonObject();
        JsonObject original = raw.deepCopy();
        ClaudeSession.Message message = new ClaudeSession.Message(ClaudeSession.Message.Type.USER,
                "Explain this diff\n<system-reminder>\nThe following IDE context applies only to this user message.\nIDE context for this turn\n</system-reminder>", raw);

        JsonObject transport = JsonParser.parseString(MessageJsonConverter.convertMessagesToJson(List.of(message)))
                .getAsJsonArray().get(0).getAsJsonObject();

        assertEquals("Explain this diff", transport.get("content").getAsString());
        JsonObject transportRaw = transport.getAsJsonObject("raw");
        assertEquals("user-uuid", transportRaw.get("uuid").getAsString());
        JsonArray blocks = transportRaw.getAsJsonObject("message").getAsJsonArray("content");
        assertEquals(3, blocks.size());
        assertEquals("Explain this diff", blocks.get(0).getAsJsonObject().get("text").getAsString());
        assertEquals(original.getAsJsonObject("message").getAsJsonArray("content").get(1), blocks.get(1));
        assertEquals(original.getAsJsonObject("message").getAsJsonArray("content").get(2), blocks.get(2));
        assertEquals(original, raw);
    }

    @Test
    public void userAndAssistantTransportPreserveLiteralTagsInStringContent() {
        String text = "Request\n<system-reminder>IDE context</system-reminder>";
        JsonObject raw = new JsonObject();
        raw.addProperty("type", "user");
        raw.addProperty("content", text);
        raw.addProperty("text", text);
        JsonObject nested = new JsonObject();
        nested.addProperty("content", text);
        raw.add("message", nested);
        JsonObject sanitized = MessageJsonConverter.truncateRawForTransport(raw);
        assertEquals(text, sanitized.get("content").getAsString());
        assertEquals(text, sanitized.get("text").getAsString());
        assertEquals(text, sanitized.getAsJsonObject("message").get("content").getAsString());

        raw.addProperty("type", "assistant");
        JsonObject assistant = JsonParser.parseString(MessageJsonConverter.convertMessagesToJson(List.of(
                new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, text, raw))))
                .getAsJsonArray().get(0).getAsJsonObject();
        assertEquals(text, assistant.get("content").getAsString());
        assertEquals(raw, assistant.getAsJsonObject("raw"));
    }

    @Test
    public void transportKeepsCompactBoundarySubtypeAndMetadataForTheSummaryCard() {
        JsonObject metadata = new JsonObject();
        metadata.addProperty("trigger", "manual");
        metadata.addProperty("preTokens", 81779);
        JsonObject raw = new JsonObject();
        raw.addProperty("type", "system");
        raw.addProperty("subtype", "compact_boundary");
        raw.add("compactMetadata", metadata);
        ClaudeSession.Message message = new ClaudeSession.Message(ClaudeSession.Message.Type.SYSTEM, "", raw);

        JsonObject transport = JsonParser.parseString(MessageJsonConverter.convertMessagesToJson(List.of(message)))
                .getAsJsonArray().get(0).getAsJsonObject().getAsJsonObject("raw");

        assertEquals("compact_boundary", transport.get("subtype").getAsString());
        assertEquals(81779, transport.getAsJsonObject("compactMetadata").get("preTokens").getAsInt());
    }

    @Test
    public void convertMessagesToJsonKeepsOnlyFrontendRelevantRawFields() {
        JsonObject textBlock = new JsonObject();
        textBlock.addProperty("type", "text");
        textBlock.addProperty("text", "Hello from Claude");

        JsonArray content = new JsonArray();
        content.add(textBlock);

        JsonObject message = new JsonObject();
        message.addProperty("id", "msg-1");
        message.addProperty("model", "claude-sonnet-4-6");
        JsonObject usage = new JsonObject();
        usage.addProperty("input_tokens", 321);
        message.add("usage", usage);
        message.add("content", content);

        JsonObject raw = new JsonObject();
        raw.addProperty("uuid", "uuid-1");
        raw.addProperty("type", "assistant");
        raw.addProperty("sessionId", "session-1");
        raw.addProperty("parentUuid", "parent-1");
        raw.addProperty("timestamp", "2026-11-15T10:00:05.000Z");
        JsonObject sessionUsage = new JsonObject();
        sessionUsage.addProperty("input_tokens", 99999);
        raw.add("usage", sessionUsage);
        raw.add("message", message);
        JsonObject turnUsage = new JsonObject();
        turnUsage.addProperty("input_tokens", 1200);
        turnUsage.addProperty("cache_read_input_tokens", 36310);
        turnUsage.addProperty("output_tokens", 456);
        raw.add("turnUsage", turnUsage);
        raw.addProperty("turnCostUsd", 0.0123);

        ClaudeSession.Message sessionMessage = new ClaudeSession.Message(
                ClaudeSession.Message.Type.ASSISTANT,
                "Hello from Claude",
                raw
        );

        JsonArray transportMessages = JsonParser.parseString(
                MessageJsonConverter.convertMessagesToJson(List.of(sessionMessage))
        ).getAsJsonArray();

        JsonObject transportRaw = transportMessages.get(0).getAsJsonObject().getAsJsonObject("raw");
        assertEquals("uuid-1", transportRaw.get("uuid").getAsString());
        assertEquals("assistant", transportRaw.get("type").getAsString());
        assertFalse(transportRaw.has("sessionId"));
        // The daemon's steered-row rewrite keeps uuid/parentUuid/timestamp
        // together; the transport must not cut parentUuid out of that set.
        assertEquals("parent-1", transportRaw.get("parentUuid").getAsString());
        // Top-level usage is session-cumulative status-bar data, never per message.
        assertFalse(transportRaw.has("usage"));
        // The transcript timestamp lets the webview rebuild a restored turn's duration.
        assertEquals("2026-11-15T10:00:05.000Z", transportRaw.get("timestamp").getAsString());

        // turnUsage (whole-turn aggregate) is transported for the per-turn token display
        assertTrue(transportRaw.has("turnUsage"));
        assertEquals(1200, transportRaw.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
        assertTrue(transportRaw.has("turnCostUsd"));
        assertEquals(0.0123, transportRaw.get("turnCostUsd").getAsDouble(), 0.000001);

        JsonObject transportMessage = transportRaw.getAsJsonObject("message");
        assertTrue(transportMessage.has("content"));
        assertFalse(transportMessage.has("model"));
        // message.id + message.usage let turnMetadataReconstruction.ts rebuild turnUsage
        // for restored turns (deduped by id); the footer itself only renders turnUsage.
        assertEquals("msg-1", transportMessage.get("id").getAsString());
        assertEquals(321, transportMessage.getAsJsonObject("usage").get("input_tokens").getAsInt());
    }

    @Test
    public void truncateRawForTransportPreservesToolResultBlocksWhileDroppingOuterMetadata() {
        JsonObject toolResult = new JsonObject();
        toolResult.addProperty("type", "tool_result");
        toolResult.addProperty("tool_use_id", "tool-1");
        toolResult.addProperty("content", "x".repeat(25000));

        JsonArray content = new JsonArray();
        content.add(toolResult);

        JsonObject message = new JsonObject();
        message.add("content", content);

        JsonObject raw = new JsonObject();
        raw.addProperty("type", "user");
        raw.addProperty("uuid", "uuid-2");
        raw.addProperty("cwd", "/workspace");
        raw.addProperty("parentUuid", "parent-2");
        raw.add("message", message);

        JsonObject transportRaw = MessageJsonConverter.truncateRawForTransport(raw);

        assertFalse(transportRaw.has("cwd"));
        assertEquals("parent-2", transportRaw.get("parentUuid").getAsString());

        JsonObject transportToolResult = transportRaw
                .getAsJsonObject("message")
                .getAsJsonArray("content")
                .get(0)
                .getAsJsonObject();

        assertEquals("tool-1", transportToolResult.get("tool_use_id").getAsString());
        assertTrue(transportToolResult.get("content").getAsString().contains("truncated"));
    }

    /** Limit the text without changing sibling image blocks or the provider record. */
    @Test
    public void truncateRawForTransportTruncatesNestedArrayToolResultTextAndKeepsOuterContent() {
        JsonObject text = new JsonObject();
        text.addProperty("type", "text");
        text.addProperty("text", "x".repeat(25000));
        JsonObject image = new JsonObject();
        image.addProperty("type", "image");
        JsonArray items = new JsonArray();
        items.add(text);
        items.add(image);
        JsonObject toolResult = new JsonObject();
        toolResult.addProperty("type", "tool_result");
        toolResult.addProperty("tool_use_id", "tool-1");
        toolResult.add("content", items);
        JsonArray nestedContent = new JsonArray();
        nestedContent.add(toolResult);
        JsonObject nested = new JsonObject();
        nested.add("content", nestedContent);
        JsonObject raw = new JsonObject();
        raw.addProperty("type", "user");
        raw.addProperty("content", "outer");
        raw.add("message", nested);

        JsonObject transport = MessageJsonConverter.truncateRawForTransport(raw);
        JsonArray blocks = transport.getAsJsonObject("message").getAsJsonArray("content");
        JsonObject truncated = blocks.get(0).getAsJsonObject().getAsJsonArray("content").get(0).getAsJsonObject();
        assertEquals(20000, truncated.get("text").getAsString().length());
        assertTrue(truncated.get("text").getAsString().contains("original length: 25000 chars"));
        assertEquals(image, blocks.get(0).getAsJsonObject().getAsJsonArray("content").get(1));
        assertEquals("outer", transport.get("content").getAsString());
    }

    /** A steered user row keeps its provenance so the webview can render it. */
    @Test
    public void steeredRowKeepsProvenanceFieldsThroughTransport() {
        JsonObject raw = JsonParser.parseString("""
                {"type":"user","uuid":"user-uuid","steered":true,"steerId":"steer-1","rowUuid":"row-1",
                 "message":{"role":"user","content":[{"type":"text","text":"use the other file"}]}}
                """).getAsJsonObject();

        JsonObject transportRaw = MessageJsonConverter.truncateRawForTransport(raw);

        assertTrue(transportRaw.get("steered").getAsBoolean());
        assertEquals("steer-1", transportRaw.get("steerId").getAsString());
        assertEquals("row-1", transportRaw.get("rowUuid").getAsString());
        assertEquals("user-uuid", transportRaw.get("uuid").getAsString());
    }
}
