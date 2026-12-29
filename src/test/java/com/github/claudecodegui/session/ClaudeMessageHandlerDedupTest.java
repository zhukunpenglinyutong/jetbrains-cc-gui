package com.github.claudecodegui.session;

import com.github.claudecodegui.provider.common.SDKResult;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Before;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * Tests for ClaudeMessageHandler dedup logic.
 * Uses a recording CallbackHandler to verify notifications.
 */
public class ClaudeMessageHandlerDedupTest {

    private RecordingCallbackHandler callbackHandler;
    private ClaudeMessageHandler handler;

    @Before
    public void setUp() {
        callbackHandler = new RecordingCallbackHandler();
        SessionState state = new SessionState();
        MessageParser messageParser = new MessageParser();
        MessageMerger messageMerger = new MessageMerger();
        Gson gson = new GsonBuilder().create();

        handler = new ClaudeMessageHandler(
                null, // project not needed for these tests
                state,
                callbackHandler,
                messageParser,
                messageMerger,
                gson
        );
    }

    @Test
    public void literalUserTagsAndSeparateIdeContextStillMatchTheOptimisticMessageExactly() {
        SessionState state = new SessionState();
        ClaudeSession.Message optimistic = new ClaudeSession.Message(
                ClaudeSession.Message.Type.USER, "Explain <skill>this diff</skill>", null);
        state.addMessage(optimistic);
        ClaudeMessageHandler handler = new ClaudeMessageHandler(null, state, callbackHandler,
                new MessageParser(), new MessageMerger(), new Gson());

        handler.onMessage("user", """
                {"type":"user","uuid":"native-user-uuid","message":{"content":[
                  {"type":"text","text":"Explain <skill>this diff</skill>"},
                  {"type":"text","text":"<system-reminder>\\nThe following IDE context applies only to this user message.\\nIDE context for this turn\\n</system-reminder>"}
                ]}}
                """);

        assertEquals("native-user-uuid", optimistic.raw.get("uuid").getAsString());
        assertEquals("Explain <skill>this diff</skill>", optimistic.content);
        assertEquals(1, state.getMessages().size());
    }

    /** The first echo identifies its send and a repeat must not identify the next one. */
    @Test
    public void repeatedUserEchoDoesNotPatchANewerSameTextSubmission() {
        SessionState state = new SessionState();
        ClaudeMessageHandler userHandler = new ClaudeMessageHandler(null, state, this.callbackHandler,
                new MessageParser(), new MessageMerger(), new Gson());
        String echo = """
                {"type":"user","uuid":"native-uuid-1","message":{"content":[{"type":"text","text":"continue"}]}}
                """;
        state.addMessage(this.userPrompt("continue", "cm-1"));
        userHandler.onMessage("user", echo);
        assertEquals(List.of("continue|native-uuid-1|cm-1"), this.callbackHandler.uuidPatches);

        ClaudeSession.Message pending = this.userPrompt("continue", "cm-2");
        state.addMessage(pending);
        userHandler.onMessage("user", echo);

        assertFalse(pending.raw.has("uuid"));
        assertEquals(1, this.callbackHandler.uuidPatches.size());
    }

    @Test
    public void currentHandlerCannotClaimAnOlderEchoWithTheSamePromptText() {
        SessionState state = new SessionState();
        ClaudeSession.Message first = this.userPrompt("continue", "cm-1");
        first.timestamp = 1764524100100L;
        state.addMessage(first);
        ClaudeSession.Message second = this.userPrompt("continue", "cm-2");
        second.timestamp = 1764524100456L;
        state.addMessage(second);
        ClaudeMessageHandler userHandler = new ClaudeMessageHandler(null, state, this.callbackHandler,
                new MessageParser(), new MessageMerger(), new Gson(), null, state.getTurnOwner(), "cm-2");

        userHandler.onMessage("user", """
                {"type":"user","uuid":"old","timestamp":1764524100455,"message":{"content":"continue"}}
                """);
        userHandler.onMessage("user", """
                {"type":"user","uuid":"old","clientMessageId":"cm-1","message":{"content":"continue"}}
                """);
        assertFalse(second.raw.has("uuid"));
        assertTrue(this.callbackHandler.uuidPatches.isEmpty());

        // A matching identity on the echo itself is stronger evidence than its timestamp.
        userHandler.onMessage("user", """
                {"type":"user","uuid":"new","clientMessageId":"cm-2","timestamp":1764524100455,"message":{"content":"continue"}}
                """);
        assertEquals(List.of("continue|new|cm-2"), this.callbackHandler.uuidPatches);
        assertFalse(first.raw.has("uuid"));
    }

    private ClaudeSession.Message userPrompt(String text, String clientMessageId) {
        JsonObject raw = new JsonObject();
        raw.addProperty("clientMessageId", clientMessageId);
        return new ClaudeSession.Message(ClaudeSession.Message.Type.USER, text, raw);
    }

    /** An echo during a later turn cannot claim an older unresolved prompt by text. */
    @Test
    public void ignoresEchoMatchingOnlyAnEarlierUnresolvedPrompt() {
        SessionState state = new SessionState();
        ClaudeSession.Message earlier = this.userPrompt("earlier", "cm-1");
        state.addMessage(earlier);
        state.addMessage(this.userPrompt("latest", "cm-2"));
        ClaudeMessageHandler userHandler = new ClaudeMessageHandler(null, state, this.callbackHandler,
                new MessageParser(), new MessageMerger(), new Gson(), null, state.getTurnOwner(), "cm-2");

        userHandler.onMessage("user", """
                {"type":"user","uuid":"echo","message":{"content":"earlier"}}
                """);

        assertFalse(earlier.raw.has("uuid"));
        assertTrue(this.callbackHandler.uuidPatches.isEmpty());
    }

    @Test
    public void blockReset_startsNewThinkingBlockForIndependentAssistantTurn() {
        handler.onMessage("stream_start", "");
        handler.onMessage("thinking_delta", "first thought");
        handler.onMessage("block_reset", "");
        handler.onMessage("thinking_delta", "second thought");

        List<ClaudeSession.Message> messages = this.callbackHandler.lastUpdate();
        JsonArray content = messages.get(0).raw.getAsJsonObject("message").getAsJsonArray("content");

        assertEquals("Independent thinking turns must remain separate blocks", 2, content.size());
        assertEquals("first thought", content.get(0).getAsJsonObject().get("thinking").getAsString());
        assertEquals("second thought", content.get(1).getAsJsonObject().get("thinking").getAsString());
    }

    /** Publish both rows so the card can render even without a streaming response. */
    @Test
    public void compactRowsArePublishedWithoutAStream() {
        SessionState state = new SessionState();
        ClaudeMessageHandler compactHandler = new ClaudeMessageHandler(null, state, this.callbackHandler,
                new MessageParser(), new MessageMerger(), new Gson());

        compactHandler.onMessage("system", """
                {"type":"system","subtype":"compact_boundary","uuid":"boundary-uuid",
                 "compact_metadata":{"trigger":"manual","pre_tokens":81779,"post_tokens":10676,
                 "duration_ms":83390},"logical_parent_uuid":"tail-uuid"}
                """);
        compactHandler.onMessage("user", """
                {"type":"user","uuid":"summary-uuid","isCompactSummary":true,
                 "message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context. Summary follows."}}
                """);
        compactHandler.onComplete(SDKResult.success(""));

        List<ClaudeSession.Message> messages = this.callbackHandler.lastUpdate();
        assertEquals(state.getMessages(), messages);
        assertEquals(2, messages.size());

        ClaudeSession.Message boundary = messages.get(0);
        assertEquals(ClaudeSession.Message.Type.SYSTEM, boundary.type);
        assertEquals("compact_boundary", boundary.raw.get("subtype").getAsString());
        JsonObject metadata = boundary.raw.getAsJsonObject("compactMetadata");
        assertEquals("manual", metadata.get("trigger").getAsString());
        assertEquals(81779, metadata.get("preTokens").getAsInt());
        assertEquals(10676, metadata.get("postTokens").getAsInt());
        assertEquals(83390, metadata.get("durationMs").getAsInt());
        assertTrue(!metadata.has("native"));

        ClaudeSession.Message summary = messages.get(1);
        assertEquals(ClaudeSession.Message.Type.USER, summary.type);
        assertEquals("summary-uuid", summary.raw.get("uuid").getAsString());
        assertTrue(summary.raw.get("isCompactSummary").getAsBoolean());
    }

    /** A compaction mid-turn closes the assistant row and starts a new one after the summary. */
    @Test
    public void compactionSplitsAssistantRowsAroundTheSummary() {
        this.handler.onMessage("stream_start", "");
        this.handler.onMessage("content_delta", "be");
        this.handler.onMessage("content_delta", "fore");
        this.handler.onMessage("system", "{\"type\":\"system\",\"subtype\":\"compact_boundary\"}");
        this.handler.onMessage("user", """
                {"type":"user","isCompactSummary":true,"message":{"role":"user","content":"Summary"}}
                """);
        this.handler.onMessage("content_delta", "after");
        this.handler.onMessage("stream_end", "");

        List<ClaudeSession.Message> messages = this.callbackHandler.lastUpdate();
        assertEquals(1, this.callbackHandler.compactionBoundaryCount);
        assertEquals(List.of("before", "", "Summary", "after"), messages.stream().map(message -> message.content).toList());
        for (var answer : List.of(messages.get(0), messages.get(3))) {
            assertEquals(ClaudeSession.Message.Type.ASSISTANT, answer.type);
            JsonArray blocks = answer.raw.getAsJsonObject("message").getAsJsonArray("content");
            assertEquals(1, blocks.size());
            assertEquals(answer.content, blocks.get(0).getAsJsonObject().get("text").getAsString());
        }
    }

    /** A boundary without a summary must not suppress a later standalone summary. */
    @Test
    public void independentSummarySplitsTheNextSegment() {
        this.handler.onMessage("stream_start", "");
        this.handler.onMessage("content_delta", "first");
        this.handler.onMessage("system", """
                {"type":"system","subtype":"compact_boundary","uuid":"first-boundary"}
                """);
        this.handler.onMessage("content_delta", "second");
        this.handler.onMessage("user", """
                {"type":"user","isCompactSummary":true,"message":{"role":"user","content":"Summary"}}
                """);
        this.handler.onMessage("content_delta", "third");
        this.handler.onMessage("stream_end", "");
        assertEquals(2, this.callbackHandler.compactionBoundaryCount);
        List<ClaudeSession.Message> messages = this.callbackHandler.lastUpdate();
        assertEquals(List.of("first", "", "second", "Summary", "third"), messages.stream().map(message -> message.content).toList());
        assertTrue(messages.get(3).raw.get("isCompactSummary").getAsBoolean());
    }

    /** A live frame can repeat a row that a history load already displayed. */
    @Test
    public void compactRowsKeepExistingMetadataAndDoNotDuplicateOnReplay() {
        SessionState state = new SessionState();
        ClaudeMessageHandler compactHandler = new ClaudeMessageHandler(null, state, this.callbackHandler,
                new MessageParser(), new MessageMerger(), new Gson());

        String boundary = """
                {"type":"system","subtype":"compact_boundary","uuid":"boundary-uuid",
                 "compactMetadata":{"trigger":"auto","preTokens":90000,"postTokens":5000,"durationMs":800}}
                """;
        String summary = """
                {"type":"user","uuid":"summary-uuid","isCompactSummary":true,
                 "message":{"role":"user","content":"Summary"}}
                """;
        compactHandler.onMessage("system", boundary);
        compactHandler.onMessage("user", summary);
        compactHandler.onMessage("system", boundary);
        compactHandler.onMessage("user", summary);

        List<ClaudeSession.Message> rows = state.getMessages();
        assertEquals(2, rows.size());
        JsonObject metadata = rows.get(0).raw.getAsJsonObject("compactMetadata");
        assertEquals(90000, metadata.get("preTokens").getAsInt());
        assertEquals(5000, metadata.get("postTokens").getAsInt());
        assertEquals(800, metadata.get("durationMs").getAsInt());
    }

    /** A literal user message that merely starts like a summary must stay a normal message. */
    @Test
    public void userTypedSummaryPreambleIsNotPromoted() {
        SessionState state = new SessionState();
        ClaudeMessageHandler handler = new ClaudeMessageHandler(null, state, this.callbackHandler,
                new MessageParser(), new MessageMerger(), new Gson());

        ClaudeSession.Message optimistic = new ClaudeSession.Message(
                ClaudeSession.Message.Type.USER,
                "This session is being continued from a previous conversation", null);
        state.addMessage(optimistic);

        handler.onMessage("user", """
                {"type":"user","uuid":"typed-uuid",
                 "message":{"role":"user","content":"This session is being continued from a previous conversation"}}
                """);

        assertEquals("typed-uuid", optimistic.raw.get("uuid").getAsString());
        assertEquals(1, state.getMessages().size());
        assertTrue("no compact card for typed text", optimistic.raw.get("isCompactSummary") == null);
    }

    /**
     * Test that content delta is skipped when it duplicates existing content after conservative sync.
     */
    @Test
    public void handleContentDelta_skipsDuplicateAfterConservativeSync() {
        // Simulate stream start
        handler.onMessage("stream_start", "");
        callbackHandler.clear();

        // Simulate conservative sync with full content "ABC"
        String fullMessage = "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"ABC\"}]}}";
        handler.onMessage("assistant", fullMessage);
        callbackHandler.clear();

        // Now try to send a duplicate delta "C" which is already in "ABC"
        handler.onMessage("content_delta", "C");

        // Should NOT notify frontend about the duplicate delta
        assertTrue("Duplicate delta should not be notified",
                callbackHandler.contentDeltas.isEmpty());
    }

    /**
     * Test that replayed chunks are skipped after a conservative full-message sync.
     */
    @Test
    public void handleContentDelta_skipsChunkedReplayAfterConservativeSync() {
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "A");
        callbackHandler.clear();

        // Full assistant snapshot advanced the backend state from "A" to "ABC".
        String fullMessage = "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"ABC\"}]}}";
        handler.onMessage("assistant", fullMessage);
        callbackHandler.clear();

        // The SDK can still deliver the already-synced tail as small deltas.
        handler.onMessage("content_delta", "B");
        handler.onMessage("content_delta", "C");

        assertTrue("Chunked replay should not be notified",
                callbackHandler.contentDeltas.isEmpty());

        handler.onMessage("content_delta", "D");
        assertEquals("Novel content after replay should still be notified",
                List.of("D"), callbackHandler.contentDeltas);
    }

    /**
     * Test that a delta partially covered by conservative sync only forwards its novel suffix.
     */
    @Test
    public void handleContentDelta_trimsSyncedPrefixFromPartialReplay() {
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "A");
        callbackHandler.clear();

        String fullMessage = "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"ABC\"}]}}";
        handler.onMessage("assistant", fullMessage);

        handler.onMessage("content_delta", "BCD");

        assertEquals("Deliver the snapshot's new suffix and only the novel part of the replay",
                List.of("BC", "D"), callbackHandler.contentDeltas);
    }

    /**
     * Test replay skipping across tool-separated text blocks.
     */
    @Test
    public void handleContentDelta_skipsReplayAcrossToolSeparatedTextBlocks() {
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Before.");
        callbackHandler.clear();

        String fullMessage = "{\"type\":\"assistant\",\"message\":{\"content\":["
                + "{\"type\":\"text\",\"text\":\"Before.\"},"
                + "{\"type\":\"tool_use\",\"id\":\"tool-1\",\"name\":\"Read\"},"
                + "{\"type\":\"text\",\"text\":\"After.\"}"
                + "]}}";
        handler.onMessage("assistant", fullMessage);
        callbackHandler.clear();

        handler.onMessage("content_delta", "Aft");
        handler.onMessage("content_delta", "er.");

        assertTrue("Tool-separated replay should not be notified",
                callbackHandler.contentDeltas.isEmpty());

        handler.onMessage("content_delta", " Done.");
        assertEquals("Novel text after tool-separated replay should still be notified",
                List.of(" Done."), callbackHandler.contentDeltas);
    }

    /**
     * Test that thinking deltas replayed after a full assistant snapshot are skipped.
     */
    @Test
    public void handleThinkingDelta_skipsChunkedReplayAfterConservativeSync() {
        handler.onMessage("stream_start", "");

        String fullMessage = "{\"type\":\"assistant\",\"message\":{\"content\":["
                + "{\"type\":\"thinking\",\"thinking\":\"Let me think\",\"text\":\"Let me think\"}"
                + "]}}";
        handler.onMessage("assistant", fullMessage);
        callbackHandler.clear();

        handler.onMessage("thinking_delta", "Let ");
        handler.onMessage("thinking_delta", "me ");
        handler.onMessage("thinking_delta", "think");

        assertTrue("Chunked thinking replay should not be notified",
                callbackHandler.thinkingDeltas.isEmpty());

        handler.onMessage("thinking_delta", " more");
        assertEquals("Novel thinking after replay should still be notified",
                List.of(" more"), callbackHandler.thinkingDeltas);
    }

    /**
     * Thinking replay content must concatenate blocks the way the delta stream
     * does. The webview needs both the snapshot's suffix and subsequent novel deltas.
     */
    @Test
    public void thinkingReplayAcrossToolSeparatedSegmentsStaysAlignedWithTheDeltaStream() {
        handler.onMessage("stream_start", "");

        String firstSnapshot = "{\"type\":\"assistant\",\"message\":{\"content\":["
                + "{\"type\":\"thinking\",\"thinking\":\"AB\",\"text\":\"AB\"},"
                + "{\"type\":\"tool_use\",\"id\":\"tool-1\",\"name\":\"Read\"}"
                + "]}}";
        handler.onMessage("assistant", firstSnapshot);
        handler.onMessage("thinking_delta", "A");
        handler.onMessage("thinking_delta", "B");
        callbackHandler.clear();

        String secondSnapshot = "{\"type\":\"assistant\",\"message\":{\"content\":["
                + "{\"type\":\"thinking\",\"thinking\":\"AB\",\"text\":\"AB\"},"
                + "{\"type\":\"tool_use\",\"id\":\"tool-1\",\"name\":\"Read\"},"
                + "{\"type\":\"thinking\",\"thinking\":\"C\",\"text\":\"C\"}"
                + "]}}";
        this.handler.onMessage("assistant", secondSnapshot);

        this.handler.onMessage("thinking_delta", "CD");

        assertEquals("The second segment reaches the webview without a gap or repeated prefix",
                List.of("C", "D"), this.callbackHandler.thinkingDeltas);
    }

    /** Replayed text leaves the active thinking block available to a novel suffix. */
    @Test
    public void replayedTextKeepsTheSnapshotThinkingBlockOpen() {
        this.handler.onMessage("stream_start", "");
        this.handler.onMessage("assistant", """
                {"type":"assistant","message":{"content":[
                  {"type":"text","text":"A"},
                  {"type":"tool_use","id":"tool-1","name":"Read"},
                  {"type":"thinking","thinking":"B"}
                ]}}
                """);

        this.handler.onMessage("content_delta", "A");
        this.handler.onMessage("thinking_delta", "BC");
        this.handler.onMessage("stream_end", "");

        List<List<ClaudeSession.Message>> updates = this.callbackHandler.messageUpdates;
        JsonArray blocks = updates.get(updates.size() - 1).get(0).raw.getAsJsonObject("message").getAsJsonArray("content");
        assertEquals(3, blocks.size());
        assertEquals("BC", blocks.get(2).getAsJsonObject().get("thinking").getAsString());
    }

    /**
     * Test that non-duplicate delta is processed normally.
     */
    @Test
    public void handleContentDelta_processesNonDuplicateNormally() {
        // Simulate stream start
        handler.onMessage("stream_start", "");
        callbackHandler.clear();

        // Send a normal delta "ABC"
        handler.onMessage("content_delta", "ABC");

        // Should notify frontend
        assertEquals("Non-duplicate delta should be notified",
                List.of("ABC"), callbackHandler.contentDeltas);

        callbackHandler.clear();

        // Send another non-duplicate delta "DEF"
        handler.onMessage("content_delta", "DEF");

        // Should notify frontend
        assertEquals("Second non-duplicate delta should be notified",
                List.of("DEF"), callbackHandler.contentDeltas);
    }

    /**
     * Test that thinking delta is processed when not duplicate.
     */
    @Test
    public void handleThinkingDelta_processesNonDuplicateNormally() {
        // Simulate stream start
        handler.onMessage("stream_start", "");
        callbackHandler.clear();

        // Send a thinking delta directly - handleThinkingDelta sets isThinking internally
        handler.onMessage("thinking_delta", "Let me think");

        // Should notify frontend
        assertEquals("Non-duplicate thinking delta should be notified",
                List.of("Let me think"), callbackHandler.thinkingDeltas);
    }

    /**
     * Test that syncedContentOffset is reset on stream end.
     */
    @Test
    public void streamEnd_resetsSyncedContentOffset() {
        // Simulate stream start
        handler.onMessage("stream_start", "");

        // Send some content
        handler.onMessage("content_delta", "ABC");

        // End stream
        handler.onMessage("stream_end", "");

        // Start a new stream
        handler.onMessage("stream_start", "");
        callbackHandler.clear();

        // Send a new delta (should not be dedup'd because offset was reset)
        handler.onMessage("content_delta", "ABC");

        // Should notify frontend (not dedup'd)
        assertEquals("Delta after stream end reset should be notified",
                List.of("ABC"), callbackHandler.contentDeltas);
    }

    /**
     * Test that syncedThinkingOffset is reset on stream end.
     */
    @Test
    public void streamEnd_resetsSyncedThinkingOffset() {
        // Simulate stream start
        handler.onMessage("stream_start", "");

        // Send thinking delta directly - handleThinkingDelta sets isThinking internally
        handler.onMessage("thinking_delta", "Analysis");

        // End stream
        handler.onMessage("stream_end", "");

        // Start a new stream
        handler.onMessage("stream_start", "");
        callbackHandler.clear();

        // Send the same delta (should not be dedup'd because offset was reset)
        handler.onMessage("thinking_delta", "Analysis");

        // Should notify frontend (not dedup'd because offset was reset)
        assertEquals("Thinking delta after stream end reset should be notified",
                List.of("Analysis"), callbackHandler.thinkingDeltas);
    }

    /**
     * Test that very short delta (single char) matching suffix is dedup'd.
     * This is a known trade-off documented in the code.
     */
    @Test
    public void handleContentDelta_shortDeltaSuffixMatchIsDedupd() {
        // Simulate stream start
        handler.onMessage("stream_start", "");
        callbackHandler.clear();

        // Simulate conservative sync with content "A"
        String fullMessage = "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"A\"}]}}";
        handler.onMessage("assistant", fullMessage);
        callbackHandler.clear();

        // Send delta "A" - matches the suffix of existing content "A"
        handler.onMessage("content_delta", "A");

        // Should be dedup'd (this is the documented trade-off)
        assertTrue("Short delta suffix match should be dedup'd",
                callbackHandler.contentDeltas.isEmpty());
    }

    /**
     * Test that dedup does not trigger when syncedContentOffset is zero.
     */
    @Test
    public void handleContentDelta_noDedupWhenOffsetIsZero() {
        // Simulate stream start (syncedContentOffset is 0)
        handler.onMessage("stream_start", "");
        callbackHandler.clear();

        // Send delta "A" - offset is 0, no dedup
        handler.onMessage("content_delta", "A");

        // Should be processed (offset is 0, no dedup)
        assertEquals("First delta should be processed when offset is zero",
                List.of("A"), callbackHandler.contentDeltas);
    }

    /**
     * Recording callback handler that captures all notifications for testing.
     * Extends CallbackHandler and overrides relevant methods.
     */
    private static class RecordingCallbackHandler extends CallbackHandler {
        final List<String> contentDeltas = new ArrayList<>();
        final List<String> thinkingDeltas = new ArrayList<>();
        final List<List<ClaudeSession.Message>> messageUpdates = new ArrayList<>();
        final List<String> uuidPatches = new ArrayList<>();
        int streamStartCount = 0;
        int streamEndCount = 0;
        int compactionBoundaryCount = 0;

        List<ClaudeSession.Message> lastUpdate() {
            return this.messageUpdates.get(this.messageUpdates.size() - 1);
        }

        void clear() {
            this.compactionBoundaryCount = 0;
            contentDeltas.clear();
            thinkingDeltas.clear();
        }

        @Override
        public void notifyMessageUpdate(List<ClaudeSession.Message> messages) {
            messageUpdates.add(messages);
        }

        @Override
        public void notifyContentDelta(String delta) {
            contentDeltas.add(delta);
        }

        @Override
        public void notifyThinkingDelta(String delta) {
            thinkingDeltas.add(delta);
        }

        @Override
        public void notifyStreamStart() {
            streamStartCount++;
        }

        @Override
        public void notifyStreamEnd() {
            streamEndCount++;
        }

        @Override
        public void notifyCompactionBoundary() {
            this.compactionBoundaryCount++;
        }

        @Override
        public void notifyUserMessageUuidPatched(String content, String uuid, String clientMessageId) {
            this.uuidPatches.add(content + "|" + uuid + "|" + clientMessageId);
        }
    }
}
