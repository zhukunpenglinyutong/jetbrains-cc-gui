package com.github.claudecodegui.session;

import com.google.gson.Gson;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/**
 * Tests for the compaction-checkpoint branch of
 * {@link ClaudeMessageHandler#onMessage(String, String)}.
 *
 * <p>agy reports a compaction mid-turn as a user-shaped message carrying
 * {@code isCompactSummary}; the bridge decodes the CLI's own checkpoint into that
 * shape. The handler must add it as its own transcript entry — the webview turns any
 * message whose raw carries that flag into the compact-summary card — instead of
 * running it through the user-message path, which only looks for a pending
 * optimistic message to stamp with a native uuid.
 */
public class ClaudeMessageHandlerCompactionTest {

    private static final String CHECKPOINT_JSON = """
            {"type":"user","uuid":"gemini-compact-2","isCompactSummary":true,
             "summarizeMetadata":{"native":true,"status":"completed","timestamp":1796116399346,"timestampSource":"item"},
             "message":{"role":"user","content":[{"type":"text","text":"Earlier turns summarized"}]}}
            """;

    /** Keeps a checkpoint visible as its own compact-summary card. */
    @Test
    public void compactionCheckpointBecomesItsOwnMessage() {
        SessionState state = new SessionState();
        RecordingCallbackHandler callbacks = new RecordingCallbackHandler();
        ClaudeMessageHandler handler = handlerFor(state, callbacks);

        handler.onMessage("user", CHECKPOINT_JSON);

        List<ClaudeSession.Message> messages = state.getMessages();
        assertEquals(1, messages.size());
        ClaudeSession.Message added = messages.get(0);
        assertEquals("Earlier turns summarized", added.content);
        assertTrue("the card depends on raw.isCompactSummary surviving into the message",
                added.raw.get("isCompactSummary").getAsBoolean());
        assertTrue("native metadata rides along for the card's subtitle",
                added.raw.getAsJsonObject("summarizeMetadata").get("native").getAsBoolean());
        assertEquals("the frontend is told about the new entry", 1, callbacks.updates.size());
    }

    /**
     * A pending user message must not be touched: without the checkpoint branch this
     * text would run through the uuid-patch search, which is meant for echoed user
     * turns and has no business rewriting a transcript boundary.
     */
    @Test
    public void compactionCheckpointLeavesPendingUserMessagesAlone() {
        SessionState state = new SessionState();
        ClaudeSession.Message pending = new ClaudeSession.Message(
                ClaudeSession.Message.Type.USER, "explain this diff", null);
        state.addMessage(pending);
        ClaudeMessageHandler handler = handlerFor(state, new RecordingCallbackHandler());

        handler.onMessage("user", CHECKPOINT_JSON);

        assertNull("no uuid may be stamped onto an unrelated user message", pending.raw);
        assertEquals(2, state.getMessages().size());
    }

    private static ClaudeMessageHandler handlerFor(SessionState state, RecordingCallbackHandler callbacks) {
        return new ClaudeMessageHandler(
                null,
                state,
                callbacks,
                new MessageParser(),
                new MessageMerger(),
                new Gson()
        );
    }

    private static class RecordingCallbackHandler extends CallbackHandler {
        private final List<List<ClaudeSession.Message>> updates = new ArrayList<>();

        @Override
        public void notifyMessageUpdate(List<ClaudeSession.Message> messages) {
            this.updates.add(messages);
        }
    }
}
