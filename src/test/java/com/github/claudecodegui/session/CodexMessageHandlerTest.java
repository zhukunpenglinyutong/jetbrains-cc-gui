package com.github.claudecodegui.session;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.provider.pi.PiContextWindows;
import com.github.claudecodegui.session.ClaudeSession.Message;
import com.github.claudecodegui.permission.PermissionRequest;
import com.github.claudecodegui.util.MessageJsonConverter;
import com.github.claudecodegui.util.TokenUsageUtils;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/**
 * Unit tests for translating Codex bridge events into provider-neutral session state.
 */
public class CodexMessageHandlerTest {
    /** Errors belong to the submitted client identity even when a later user is already present. */
    @Test
    public void startupErrorKeepsTheSubmittingClientIdentity() {
        SessionState state = new SessionState();
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler(), "submitted-client");
        JsonObject laterUser = new JsonObject();
        laterUser.addProperty("clientMessageId", "later-client");
        state.addMessage(new Message(Message.Type.USER, "Later visible input", laterUser));

        handler.onError("thread has an active writer");

        Message error = state.getMessages().get(state.getMessages().size() - 1);
        assertEquals(Message.Type.ERROR, error.type);
        assertTrue("startup error must carry its own submission identity", error.raw != null);
        assertEquals("submitted-client", error.raw.get("clientMessageId").getAsString());
        assertEquals("thread has an active writer", error.content);
    }

    /** Normalizes native and legacy image sources before replacing the visible user content. */
    @Test
    public void keepsNativeImageOnlyUserSnapshots() {
        for (String image : List.of("{\"type\":\"image\",\"url\":\"data:image/png;base64,fixture\"}",
                "{\"type\":\"input_image\",\"image_url\":\"data:image/png;base64,fixture\"}",
                "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"media_type\":\"image/png\",\"data\":\"fixture\"}}")) {
            SessionState state = new SessionState();
            CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
            handler.onMessage("user", "{\"codexItemId\":\"picture\",\"codexSnapshot\":true,\"message\":{\"content\":[" + image + "]}}");
            assertEquals(1, state.getMessages().size());
            var block = state.getMessages().get(0).raw.getAsJsonObject("message").getAsJsonArray("content").get(0).getAsJsonObject();
            assertEquals("image", block.get("type").getAsString());
            assertEquals("data:image/png;base64,fixture", block.get("src").getAsString());
        }
    }
    /** Updates the original compaction boundary when its turn identity arrives late. */
    @Test
    public void promotesCompactionTurnIdentityWithoutDuplicatingTheBoundary() {
        SessionState state = new SessionState();
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("assistant", """
                {"codexItemId":"cmp","codexThreadId":"t","codexTurnId":null,"uuid":"stable-cmp","codexSnapshot":true,"isCompactSummary":true,"message":{"content":[{"type":"text","text":""}]}}
                """);
        handler.onMessage("assistant", """
                {"codexItemId":"cmp","codexThreadId":"t","codexTurnId":"turn","uuid":"stable-cmp","codexSnapshot":true,"isCompactSummary":true,"summarizeMetadata":{"native":true,"status":"completed"},"message":{"content":[{"type":"text","text":""}]}}
                """);
        assertEquals(1, state.getMessages().size());
        assertEquals("turn", state.getMessages().get(0).raw.get("codexTurnId").getAsString());
        assertTrue(state.getMessages().get(0).raw.get("isCompactSummary").getAsBoolean());
    }

    @Test
    public void nativeStreamingSnapshotsReplaceEachItemInPlace() {
        SessionState state = new SessionState();
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("assistant", "{\"codexItemId\":\"one\",\"codexSnapshot\":true,\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"a\"}]}}");
        handler.onMessage("assistant", "{\"codexItemId\":\"two\",\"codexSnapshot\":true,\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"b\"}]}}");
        handler.onMessage("assistant", "{\"codexItemId\":\"one\",\"codexSnapshot\":true,\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"ab\"}]}}");
        assertEquals(2, state.getMessages().size());
        assertEquals("ab", state.getMessages().get(0).content);
        assertEquals("b", state.getMessages().get(1).content);
    }

    private static final class RecordingCallback implements ClaudeSession.SessionCallback {
        int streamStartCount = 0;
        int streamEndCount = 0;
        int stateChangeCount = 0;
        int messageUpdateCount = 0;
        int usageUpdateCount = 0;
        int lastUsedTokens = 0;
        int lastMaxTokens = 0;
        boolean lastLoading = false;
        boolean lastBusy = false;
        String lastStateError;
        final List<String> contentDeltas = new ArrayList<>();
        final List<String> thinkingDeltas = new ArrayList<>();
        final List<Message> lastMessages = new ArrayList<>();
        // Story 1.3: records the conversation ids notified through the session
        // callback so the session_id hop can be asserted end to end.
        final List<String> sessionIds = new ArrayList<>();
        // Records the relative order of stream-end vs message-update callbacks so a
        // test can assert stream-end fires BEFORE the error snapshot is pushed.
        final List<String> callOrder = new ArrayList<>();
        // Story 1.9: records the context-ring notifications (used, max) so the
        // [USAGE]-marker path can be asserted end to end.
        final List<int[]> usageUpdates = new ArrayList<>();
        // Records structured runtime events so tests can assert the channel-scoped
        // forwarding survives a binding rebind.
        final List<String> codexRuntimeEvents = new ArrayList<>();

        @Override
        public void onMessageUpdate(List<Message> messages) {
            messageUpdateCount++;
            callOrder.add("messageUpdate");
            lastMessages.clear();
            lastMessages.addAll(messages);
        }

        @Override
        public void onUsageUpdate(int usedTokens, int maxTokens) {
            // Merged from both sides of the upstream merge: the PR's list-based
            // recording and upstream's counter/last-value recording.
            usageUpdates.add(new int[]{usedTokens, maxTokens});
            usageUpdateCount++;
            lastUsedTokens = usedTokens;
            lastMaxTokens = maxTokens;
        }

        @Override
        public void onStateChange(boolean busy, boolean loading, String error) {
            stateChangeCount++;
            lastBusy = busy;
            lastLoading = loading;
            this.lastStateError = error;
        }

        @Override
        public void onSessionIdReceived(String sessionId) {
            sessionIds.add(sessionId);
        }

        @Override
        public void onPermissionRequested(PermissionRequest request) {
        }

        @Override
        public void onThinkingStatusChanged(boolean isThinking) {
        }

        @Override
        public void onSlashCommandsReceived(List<String> slashCommands) {
        }

        @Override
        public void onNodeLog(String log) {
        }

        @Override
        public void onSummaryReceived(String summary) {
        }

        @Override
        public void onStreamStart() {
            streamStartCount++;
        }

        @Override
        public void onStreamEnd() {
            streamEndCount++;
            callOrder.add("streamEnd");
        }

        @Override
        public void onContentDelta(String delta) {
            contentDeltas.add(delta);
        }

        @Override
        public void onThinkingDelta(String delta) {
            thinkingDeltas.add(delta);
        }

        @Override
        public void onCodexRuntimeEvent(String eventJson) {
            codexRuntimeEvents.add(eventJson);
        }
    }

    @Test
    public void previousProcessCannotClearBusyStateAfterNextSendStarts() {
        SessionState state = new SessionState();
        CallbackHandler callbacks = new CallbackHandler();
        RecordingCallback recorded = new RecordingCallback();
        callbacks.setCallback(recorded);
        state.beginTurn();
        CodexMessageHandler previous = new CodexMessageHandler(state, callbacks);
        previous.onMessage("stream_start", "");
        previous.onMessage("stream_end", "");

        // The UI permits a send at stream_end, before the old process exits.
        state.beginTurn();
        previous.onComplete(new SDKResult());
        assertTrue(state.isBusy());
        assertTrue(state.isLoading());
        assertEquals(1, recorded.stateChangeCount);

        CodexMessageHandler current = new CodexMessageHandler(state, callbacks);
        current.onMessage("stream_start", "");
        current.onMessage("content_delta", "current answer");
        int updates = recorded.messageUpdateCount;
        previous.onMessage("content_delta", "stale answer");
        previous.onMessage("stream_end", "");
        previous.onError("old process exited");
        previous.onComplete(new SDKResult());

        assertTrue(state.isBusy());
        assertTrue(state.isLoading());
        assertEquals(null, state.getError());
        assertEquals(updates, recorded.messageUpdateCount);
        assertEquals(List.of("current answer"), recorded.contentDeltas);
        assertEquals(1, recorded.streamEndCount);
        current.onMessage("stream_end", "");
        current.onComplete(new SDKResult());
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
        assertEquals(2, recorded.streamEndCount);
    }

    @Test
    public void replacedSessionIgnoresOldProviderCallbacks() {
        SessionState state = new SessionState();
        state.beginTurn();
        CallbackHandler callbacks = new CallbackHandler();
        RecordingCallback recorded = new RecordingCallback();
        callbacks.setCallback(recorded);
        CodexMessageHandler previous = new CodexMessageHandler(state, callbacks);
        state.rotateRuntimeSessionEpoch();
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
        state.beginTurn();

        previous.onMessage("session_id", "old-session");
        previous.onMessage("content_delta", "old answer");
        previous.onError("old error");
        previous.onComplete(new SDKResult());

        assertEquals(null, state.getSessionId());
        assertEquals(null, state.getError());
        assertTrue(state.isBusy());
        assertTrue(state.isLoading());
        assertEquals(0, recorded.stateChangeCount);
        assertEquals(0, recorded.messageUpdateCount);
    }

    /** Channel-scoped runtime events must survive a binding rebind or the queue gate sticks shut. */
    @Test
    public void orphanedHandlerStillForwardsCodexRuntimeEvents() {
        SessionState state = new SessionState();
        CallbackHandler callbacks = new CallbackHandler();
        RecordingCallback recorded = new RecordingCallback();
        callbacks.setCallback(recorded);
        state.beginTurn();
        CodexMessageHandler orphaned = new CodexMessageHandler(state, callbacks);

        // A restored session, provider switch or newer send rebinds the execution
        // while the previous native operation is still unsettled; its operationDone
        // arrives at this still-registered handler.
        state.rotateRuntimeSessionEpoch();

        orphaned.onMessage("codex_runtime_event",
                "{\"kind\":\"operationDone\",\"clientOperationId\":\"op-1\",\"payload\":{\"outcome\":\"completed\"}}");

        assertEquals(1, recorded.codexRuntimeEvents.size());
        assertTrue(recorded.codexRuntimeEvents.get(0).contains("operationDone"));

        // Session message flow stays fenced to the current binding.
        orphaned.onMessage("assistant",
                "{\"codexSnapshot\":true,\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"late output\"}]}}");
        assertEquals(0, recorded.messageUpdateCount);
    }

    /** Forwarding a channel event cannot give a retired handler authority over the new binding. */
    @Test
    public void orphanedRuntimeSettingsCannotChangeTheCurrentWorkingDirectory() {
        SessionState state = new SessionState();
        state.setSessionId("thread-current");
        state.setCwd("/current");
        state.beginTurn();
        CallbackHandler callbacks = new CallbackHandler();
        RecordingCallback recorded = new RecordingCallback();
        callbacks.setCallback(recorded);
        CodexMessageHandler orphaned = new CodexMessageHandler(state, callbacks);
        state.rotateRuntimeSessionEpoch();
        state.beginTurn();

        orphaned.onMessage("codex_runtime_event",
                "{\"kind\":\"thread/settings/updated\",\"threadId\":\"thread-current\",\"payload\":{\"cwd\":\"/retired\"}}");

        assertEquals("/current", state.getCwd());
        assertEquals(1, recorded.codexRuntimeEvents.size());
        assertEquals(SessionExecutionState.Phase.RUNNING, state.getExecutionSnapshot().phase());
    }

    /** Native interaction and settings updates share the message lock with completion and rebind. */
    @Test
    public void ownedRuntimeEventsUpdateStateUnderTheMessageLock() {
        SessionState state = new SessionState() {
            /** Verify that a native settings update cannot race a binding replacement. */
            @Override
            public void setCwd(String cwd) {
                assertTrue(Thread.holdsLock(this.getMessageStateLock()));
                super.setCwd(cwd);
            }
        };
        state.setSessionId("thread-current");
        state.beginTurn();
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());

        handler.onMessage("codex_runtime_event",
                "{\"kind\":\"thread/settings/updated\",\"threadId\":\"thread-current\",\"payload\":{\"cwd\":\"/native\"}}");
        assertEquals("/native", state.getCwd());
        handler.onMessage("codex_runtime_event", """
                {"kind":"interactionRequested","interactionKey":"approval","payload":{"method":"item/commandExecution/requestApproval"}}
                """);
        assertEquals(SessionExecutionState.Phase.WAITING_USER, state.getExecutionSnapshot().phase());
        handler.onMessage("codex_runtime_event", "{\"kind\":\"interactionResolved\",\"interactionKey\":\"approval\"}");
        assertEquals(SessionExecutionState.Phase.RUNNING, state.getExecutionSnapshot().phase());
    }

    @Test
    public void streamMarkersDriveStandardStreamingLifecycle() {
        SessionState state = new SessionState();
        state.setBusy(true);
        state.setLoading(true);

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "done");
        handler.onMessage("stream_end", "");

        assertEquals(1, callback.streamStartCount);
        assertEquals(1, callback.streamEndCount);
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
        assertTrue(callback.messageUpdateCount >= 2);
        assertEquals("done", callback.lastMessages.get(callback.lastMessages.size() - 1).content);
    }

    @Test
    public void contentDeltaIsForwardedToFrontendStreamingCallback() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "hello");
        handler.onMessage("content_delta", " world");

        assertEquals(List.of("hello", " world"), callback.contentDeltas);
        assertEquals("hello world", state.getMessages().get(0).content);
    }

    @Test
    public void sessionIdEventStoresConversationIdOnTheSessionSlotAndNotifies() {
        // Story 1.3 Task 1: the bridge's "session_id" event (gemini: the
        // conversation UUID emitted with [SESSION_ID]) must land on the single
        // session-id slot — the next send reads it back and resumes the
        // conversation via --conversation — and reach the webview through the
        // session callback. (Duplicate suppression lives in
        // SessionCallbackAdapter, pinned by
        // SessionCallbackAdapterStreamEndTest.duplicateSessionIdsAreForwardedOnlyOnce.)
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("session_id", "d5451c2b-751a-4248-9d75-47344e4bc885");

        assertEquals("d5451c2b-751a-4248-9d75-47344e4bc885", state.getSessionId());
        assertEquals(List.of("d5451c2b-751a-4248-9d75-47344e4bc885"), callback.sessionIds);
    }

    @Test
    public void blankSessionIdEventIsIgnored() {
        // A blank id would wipe a known conversation id off the slot and make
        // the next send start a new conversation — never forward it.
        SessionState state = new SessionState();
        state.setSessionId("existing-conversation-id");

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("session_id", "  ");

        assertEquals("existing-conversation-id", state.getSessionId());
        assertTrue(callback.sessionIds.isEmpty());
    }

    @Test
    public void finalAssistantMessageReusesStreamingPlaceholderInsteadOfAppendingDuplicate() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "收到，测试正常。");
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"收到，测试正常。\"}]}}");

        assertEquals(1, state.getMessages().size());
        assertEquals("收到，测试正常。", state.getMessages().get(0).content);
        assertTrue(state.getMessages().get(0).raw != null);
    }

    @Test
    public void thinkingDeltaIsForwardedAndPreservedWhenFinalTextSnapshotArrives() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("thinking_delta", "先分析");
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"thinking\",\"thinking\":\"先分析\",\"text\":\"先分析\"}]}}");
        handler.onMessage("content_delta", "结论");
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"结论\"}]}}");

        assertEquals(List.of("先分析"), callback.thinkingDeltas);
        assertEquals(1, state.getMessages().size());
        Message message = state.getMessages().get(0);
        assertEquals("结论", message.content);
        var blocks = message.raw.getAsJsonObject("message").getAsJsonArray("content");
        assertEquals("thinking", blocks.get(0).getAsJsonObject().get("type").getAsString());
        assertEquals("先分析", blocks.get(0).getAsJsonObject().get("thinking").getAsString());
        assertEquals("text", blocks.get(1).getAsJsonObject().get("type").getAsString());
        assertEquals("结论", blocks.get(1).getAsJsonObject().get("text").getAsString());
    }

    @Test
    public void userMessageStripsCodexInjectedInstructionsFromContentAndRawBlocks() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("user", "{\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\","
                + "\"text\":\"<agents-instructions>\\n# AGENTS.md instructions\\n"
                + "<INSTRUCTIONS>中文回复</INSTRUCTIONS>\\n</agents-instructions>\\n\\n测试通讯\"}]}}");

        assertEquals(1, state.getMessages().size());
        Message message = state.getMessages().get(0);
        assertEquals("测试通讯", message.content);
        assertEquals("测试通讯", message.raw
                .getAsJsonObject("message")
                .getAsJsonArray("content")
                .get(0)
                .getAsJsonObject()
                .get("text")
                .getAsString());
    }

    @Test
    public void nativeUserMessageClientIdReplacesOptimisticMessage() {
        SessionState state = new SessionState();
        Message optimistic = new Message(Message.Type.USER, "same prompt");
        JsonObject optimisticRaw = new JsonObject();
        optimisticRaw.addProperty("clientMessageId", "cm-1");
        optimistic.raw = optimisticRaw;
        state.addMessage(optimistic);

        CallbackHandler callbackHandler = new CallbackHandler();
        callbackHandler.setCallback(new RecordingCallback());
        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("user", "{\"clientMessageId\":\"cm-1\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"same prompt\"}]}}");

        assertEquals(1, state.getMessages().size());
        assertEquals("cm-1", state.getMessages().get(0).raw.get("clientMessageId").getAsString());
        assertEquals("same prompt", state.getMessages().get(0).content);
    }

    @Test
    public void repeatedNativeItemSnapshotsUpsertOneMessage() {
        SessionState state = new SessionState();
        CallbackHandler callbackHandler = new CallbackHandler();
        callbackHandler.setCallback(new RecordingCallback());

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"codexItemId\":\"item-1\","
                + "\"codexAuthoritative\":false,\"message\":{\"content\":["
                + "{\"type\":\"text\",\"text\":\"partial\"}]}}");
        handler.onMessage("assistant", "{\"codexItemId\":\"item-1\","
                + "\"codexAuthoritative\":true,\"message\":{\"content\":["
                + "{\"type\":\"text\",\"text\":\"complete\"}]}}");
        handler.onMessage("assistant", "{\"codexItemId\":\"item-1\","
                + "\"codexAuthoritative\":true,\"message\":{\"content\":["
                + "{\"type\":\"text\",\"text\":\"complete\"}]}}");

        assertEquals(1, state.getMessages().size());
        assertEquals("complete", state.getMessages().get(0).content);
        assertEquals("item-1", state.getMessages().get(0).raw.get("codexItemId").getAsString());
    }

    @Test
    public void nativeUserConfirmationKeepsTheSubmittedImageForDisplay() {
        SessionState state = new SessionState();
        Message optimistic = new Message(Message.Type.USER, "inspect");
        optimistic.raw = com.google.gson.JsonParser.parseString("""
                {"clientMessageId":"image-client","message":{"content":[
                {"type":"image","source":{"type":"base64","data":"fixture-image"}},
                {"type":"text","text":"inspect"}]}}
                """).getAsJsonObject();
        state.addMessage(optimistic);
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("user", """
                {"clientMessageId":"image-client","codexItemId":"native-image",
                "message":{"content":[{"type":"localImage","path":"image.png"},
                {"type":"text","text":"inspect"}]}}
                """);
        assertEquals(1, state.getMessages().size());
        assertTrue(state.getMessages().get(0).raw.toString().contains("fixture-image"));
        assertEquals(2, state.getMessages().get(0).raw.getAsJsonObject("message").getAsJsonArray("content").size());
    }

    @Test
    public void equalPromptsWithDifferentClientIdsRemainSeparate() {
        SessionState state = new SessionState();
        CallbackHandler callbackHandler = new CallbackHandler();
        callbackHandler.setCallback(new RecordingCallback());

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("user", "{\"clientMessageId\":\"cm-1\",\"codexItemId\":\"u-1\","
                + "\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"same\"}]}}");
        handler.onMessage("user", "{\"clientMessageId\":\"cm-2\",\"codexItemId\":\"u-2\","
                + "\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"same\"}]}}");

        assertEquals(2, state.getMessages().size());
        assertEquals("cm-1", state.getMessages().get(0).raw.get("clientMessageId").getAsString());
        assertEquals("cm-2", state.getMessages().get(1).raw.get("clientMessageId").getAsString());
    }

    @Test
    public void userMessageWithOnlyCodexInjectedInstructionsIsFiltered() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("user", "{\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"<agents-instructions>\\n# AGENTS.md instructions\\n</agents-instructions>\"}]}}");

        assertEquals(0, state.getMessages().size());
        assertEquals(0, callback.messageUpdateCount);
    }

    @Test
    public void userMessageWithOnlySkillMetadataIsFiltered() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("user", "{\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\","
                + "\"text\":\"<skill>\\n<name>autopilot</name>\\n<path>/tmp/SKILL.md</path>\\n</skill>\"}]}}");

        assertEquals(0, state.getMessages().size());
        assertEquals(0, callback.messageUpdateCount);
    }

    @Test
    public void userMessageStripsCodexImagePlaceholderFromContentAndRawBlocks() throws Exception {
        Path imagePath = Files.createTempFile("codex-live-image", ".png");
        Files.write(imagePath, "png-bytes".getBytes(StandardCharsets.UTF_8));
        SessionState state = new SessionState();

        try {
            CallbackHandler callbackHandler = new CallbackHandler();
            RecordingCallback callback = new RecordingCallback();
            callbackHandler.setCallback(callback);

            CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
            JsonObject textBlock = new JsonObject();
            textBlock.addProperty("type", "text");
            textBlock.addProperty("text", "<image name=[Image #1] path=\"" + imagePath
                    + "\">\n</image>\n\n测试通讯");
            JsonArray inputBlocks = new JsonArray();
            inputBlocks.add(textBlock);
            JsonObject inputMessage = new JsonObject();
            inputMessage.addProperty("role", "user");
            inputMessage.add("content", inputBlocks);
            JsonObject payload = new JsonObject();
            payload.add("message", inputMessage);
            handler.onMessage("user", payload.toString());

            assertEquals(1, state.getMessages().size());
            Message message = state.getMessages().get(0);
            assertEquals("测试通讯", message.content);
            JsonArray contentBlocks = message.raw
                    .getAsJsonObject("message")
                    .getAsJsonArray("content");
            assertEquals(2, contentBlocks.size());
            assertEquals("image", contentBlocks.get(0).getAsJsonObject().get("type").getAsString());
            assertTrue(contentBlocks.get(0).getAsJsonObject().get("src").getAsString().startsWith("data:image/png;base64,"));
            assertEquals("测试通讯", contentBlocks.get(1).getAsJsonObject().get("text").getAsString());
        } finally {
            Files.deleteIfExists(imagePath);
        }
    }

    @Test
    public void onCompleteFinalizesStreamingTurnWhenStreamEndIsMissing() {
        SessionState state = new SessionState();
        state.setBusy(true);
        state.setLoading(true);

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "partial");
        handler.onComplete(new SDKResult());

        assertEquals(1, callback.streamStartCount);
        assertEquals(1, callback.streamEndCount);
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
        assertFalse(callback.lastBusy);
        assertFalse(callback.lastLoading);
    }

    @Test
    public void streamEndFinalizesTurnEvenWhenStreamStartIsMissing() {
        SessionState state = new SessionState();
        state.setBusy(true);
        state.setLoading(true);

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onMessage("stream_end", "");

        assertEquals(0, callback.streamStartCount);
        assertEquals(1, callback.streamEndCount);
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
        assertFalse(callback.lastBusy);
        assertFalse(callback.lastLoading);
    }

    @Test
    public void onCompleteWithoutStreamingOnlyClearsState() {
        SessionState state = new SessionState();
        state.setBusy(true);
        state.setLoading(true);

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onComplete(new SDKResult());

        assertEquals(0, callback.streamStartCount);
        assertEquals(0, callback.streamEndCount);
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
        assertFalse(callback.lastBusy);
        assertFalse(callback.lastLoading);
    }

    /**
     * Verifies that result usage remains available for per-turn accounting without
     * being promoted to an untrusted current-context snapshot.
     */
    @Test
    public void resultMessageStampsNormalizedTurnUsageOnLastAssistant() {
        SessionState state = new SessionState();
        state.setModel("gpt-5.1");

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        // ai-bridge Claude-compatible usage: input_tokens INCLUDE cached tokens (OpenAI convention)
        handler.onMessage("result", "{\"type\":\"result\",\"subtype\":\"usage\",\"usage\":{"
                + "\"input_tokens\":37000,\"output_tokens\":353,"
                + "\"cache_creation_input_tokens\":0,\"cache_read_input_tokens\":36310}}");

        Message message = state.getMessages().get(0);
        assertFalse(message.raw.has("usage"));
        // turnUsage is normalized to the Claude schema: input excludes cache
        var turnUsage = message.raw.getAsJsonObject("turnUsage");
        assertEquals(690, turnUsage.get("input_tokens").getAsInt());
        assertEquals(36310, turnUsage.get("cache_read_input_tokens").getAsInt());
        assertEquals(0, turnUsage.get("cache_creation_input_tokens").getAsInt());
        assertEquals(353, turnUsage.get("output_tokens").getAsInt());
        assertEquals(0.00893125, message.raw.get("turnCostUsd").getAsDouble(), 0.0000001);
    }

    @Test
    public void resultMessageAcceptsCodexCachedInputTokenAlias() {
        SessionState state = new SessionState();
        state.setModel("gpt-5.1");

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onMessage("result", "{\"type\":\"result\",\"subtype\":\"usage\",\"usage\":{"
                + "\"input_tokens\":37000,\"output_tokens\":353,\"cached_input_tokens\":36310}}");

        Message message = state.getMessages().get(0);
        var turnUsage = message.raw.getAsJsonObject("turnUsage");
        assertEquals(690, turnUsage.get("input_tokens").getAsInt());
        assertEquals(36310, turnUsage.get("cache_read_input_tokens").getAsInt());
        assertEquals(0.00893125, message.raw.get("turnCostUsd").getAsDouble(), 0.0000001);
    }

    @Test
    public void resultMessageDoesNotStampTurnCostWhenModelHasNoPricing() {
        SessionState state = new SessionState();
        state.setModel("custom-codex-without-pricing");

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onMessage("result", "{\"type\":\"result\",\"subtype\":\"usage\",\"usage\":{"
                + "\"input_tokens\":1200,\"output_tokens\":456}}");

        Message message = state.getMessages().get(0);
        assertTrue(message.raw.has("turnUsage"));
        assertFalse(message.raw.has("turnCostUsd"));
    }

    /**
     * Verifies session-cumulative token_count data is never reused as the active
     * context snapshot when last_token_usage is unavailable.
     */
    @Test
    public void tokenCountEventIgnoresCumulativeUsageWithoutLastUsage() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onMessage("event_msg", "{\"payload\":{\"type\":\"token_count\",\"info\":{"
                + "\"total_token_usage\":{\"input_tokens\":500000,\"output_tokens\":9000,\"cached_input_tokens\":480000}}}}");

        Message message = state.getMessages().get(0);
        assertFalse(message.raw.has("usage"));
        assertFalse(message.raw.has("turnUsage"));
    }

    /**
     * Verifies that last_token_usage supplies the current-context numerator and
     * preserves the provider-reported context-window denominator.
     */
    @Test
    public void tokenCountEventUsesLastTurnUsageForContextStatus() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onMessage("event_msg", "{\"payload\":{\"type\":\"token_count\",\"info\":{"
                + "\"total_token_usage\":{\"input_tokens\":311400,\"output_tokens\":9000,\"cached_input_tokens\":280000},"
                + "\"last_token_usage\":{\"input_tokens\":180000,\"output_tokens\":2400,\"cached_input_tokens\":160000}"
                + ",\"model_context_window\":258400}}}");

        Message message = state.getMessages().get(0);
        assertEquals(180000, message.raw.getAsJsonObject("usage").get("input_tokens").getAsInt());
        assertEquals(2400, message.raw.getAsJsonObject("usage").get("output_tokens").getAsInt());
        assertEquals(160000, message.raw.getAsJsonObject("usage").get("cache_read_input_tokens").getAsInt());
        assertEquals(258400, message.raw.getAsJsonObject("usage").get("model_context_window").getAsInt());
        assertFalse(message.raw.has("turnUsage"));
    }

    /**
     * Verifies that a trusted token_count context snapshot survives the later result
     * message while result usage remains confined to turn accounting.
     */
    @Test
    public void resultUsageDoesNotReplaceCurrentTokenCountUsage() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onMessage("event_msg", "{\"payload\":{\"type\":\"token_count\",\"info\":{"
                + "\"total_token_usage\":{\"input_tokens\":13007800,\"output_tokens\":9000,\"cached_input_tokens\":12000000},"
                + "\"last_token_usage\":{\"input_tokens\":180000,\"output_tokens\":2400,\"cached_input_tokens\":160000}"
                + "}}}");
        handler.onMessage("result", "{\"type\":\"result\",\"subtype\":\"usage\",\"usage\":{"
                + "\"input_tokens\":13007800,\"output_tokens\":9000,\"cached_input_tokens\":12000000}}}");

        Message message = state.getMessages().get(0);
        assertEquals(180000, message.raw.getAsJsonObject("usage").get("input_tokens").getAsInt());
        assertEquals(2400, message.raw.getAsJsonObject("usage").get("output_tokens").getAsInt());
    }

    /**
     * Verifies that token_count arriving before the assistant is retained and attached
     * when the result later provides the per-turn accounting payload.
     */
    @Test
    public void tokenCountBeforeAssistantIsAppliedWhenResultArrives() {
        SessionState state = new SessionState();
        state.setModel("gpt-5.1");

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("event_msg", "{\"payload\":{\"type\":\"token_count\",\"info\":{"
                + "\"last_token_usage\":{\"input_tokens\":49060,\"output_tokens\":231,"
                + "\"cached_input_tokens\":46848},\"model_context_window\":258400}}}");
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onMessage("result", "{\"type\":\"result\",\"subtype\":\"usage\",\"usage\":{"
                + "\"input_tokens\":53383,\"output_tokens\":69,\"cached_input_tokens\":48896}}");

        Message message = state.getMessages().get(0);
        JsonObject contextUsage = message.raw.getAsJsonObject("usage");
        assertEquals(49060, contextUsage.get("input_tokens").getAsInt());
        assertEquals(231, contextUsage.get("output_tokens").getAsInt());
        assertEquals(258400, contextUsage.get("model_context_window").getAsInt());
        assertEquals(4487, message.raw.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
        assertEquals(48896, message.raw.getAsJsonObject("turnUsage").get("cache_read_input_tokens").getAsInt());
        assertEquals(69, message.raw.getAsJsonObject("turnUsage").get("output_tokens").getAsInt());
    }

    @Test
    public void messageEndDoesNotDuplicateStreamEndAfterNormalCompletion() {
        SessionState state = new SessionState();
        state.setBusy(true);
        state.setLoading(true);

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "answer");
        handler.onMessage("stream_end", "");
        handler.onMessage("message_end", "");

        assertEquals(1, callback.streamEndCount);
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
    }

    @Test
    public void onErrorSignalsStreamEndBeforeErrorSnapshotWhileStreaming() {
        // Regression (PR #1421 symmetric fix): the webview's onStreamEnd cancels any
        // pending updateMessages rAF. If onError pushes the error snapshot BEFORE
        // stream-end, that cancellation drops it and the "API request failed" bubble
        // never renders. On a streaming turn, stream-end must fire first.
        SessionState state = new SessionState();
        state.setBusy(true);
        state.setLoading(true);

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "partial");

        handler.onError("API request failed");

        assertEquals(1, callback.streamEndCount);
        int streamEndIdx = callback.callOrder.indexOf("streamEnd");
        int lastUpdateIdx = callback.callOrder.lastIndexOf("messageUpdate");
        assertTrue("stream-end must precede the error-snapshot message update",
                streamEndIdx >= 0 && streamEndIdx < lastUpdateIdx);
        assertEquals(Message.Type.ERROR,
                callback.lastMessages.get(callback.lastMessages.size() - 1).type);
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
    }

    @Test
    public void startupFailureEndsTheOptimisticFrontendStreamBeforeItsErrorSnapshot() {
        // The frontend starts waiting before thread/start or thread/resume can fail.
        SessionState state = new SessionState();
        state.setBusy(true);
        state.setLoading(true);

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onError("thread fixture already has an active writer");

        assertEquals(1, callback.streamEndCount);
        assertTrue(callback.callOrder.indexOf("streamEnd") < callback.callOrder.lastIndexOf("messageUpdate"));
        assertEquals(Message.Type.ERROR,
                callback.lastMessages.get(callback.lastMessages.size() - 1).type);
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
    }

    @Test
    public void usageMessageStampsUsageOnLastAssistantAndPushesContextRing() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onMessage("usage", "{\"input_tokens\":1347,\"cache_read_input_tokens\":34816,"
                + "\"output_tokens\":15,\"total_tokens\":36178}");

        assertEquals(1, callback.usageUpdateCount);
        assertEquals(36163, callback.lastUsedTokens);
        assertEquals(200000, callback.lastMaxTokens);

        Message message = state.getMessages().get(0);
        assertTrue(message.raw.has("usage"));
        JsonObject usage = message.raw.getAsJsonObject("usage");
        assertEquals(1347, usage.get("input_tokens").getAsInt());
        assertEquals(15, usage.get("output_tokens").getAsInt());
        assertEquals(36178, usage.get("total_tokens").getAsInt());
        assertEquals(34816, usage.get("cache_read_input_tokens").getAsInt());
    }

    @Test
    public void usageMessageWithInvalidJsonDoesNotCrashOrPush() {
        SessionState state = new SessionState();

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        // The assistant message itself triggers one message update; the invalid
        // usage payload must not add another one or any usage push.
        int messageUpdatesBeforeUsage = callback.messageUpdateCount;
        handler.onMessage("usage", "not-json");

        assertEquals(0, callback.usageUpdateCount);
        assertEquals(messageUpdatesBeforeUsage, callback.messageUpdateCount);
        Message message = state.getMessages().get(0);
        assertFalse(message.raw.has("usage"));
    }

    @Test
    public void rawUsageWithoutSnakeCaseFiguresDoesNotPushAZeroRing() {
        SessionState state = new SessionState();
        state.setProvider("pi");

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
        handler.onMessage("usage", "{\"input\":1200,\"output\":30,\"cacheRead\":800,\"totalTokens\":2030}");

        assertEquals(0, callback.usageUpdateCount);
        assertFalse(state.getMessages().get(0).raw.has("usage"));
    }

    /** PI's canonical [USAGE] snapshot (normalized in ai-bridge) drives the context ring with the listed window. */
    @Test
    public void piCanonicalUsagePushesTheRegisteredModelWindow() {
        SessionState state = new SessionState();
        state.setProvider("pi");
        state.setModel("strata/qwen4-35b-a3b-ud-iq4_xs");

        PiContextWindows.update(JsonParser.parseString(
                "{\"success\":true,\"models\":[{\"id\":\"strata/qwen4-35b-a3b-ud-iq4_xs\",\"contextWindow\":131100}]}"
        ).getAsJsonObject());
        try {
            CallbackHandler callbackHandler = new CallbackHandler();
            RecordingCallback callback = new RecordingCallback();
            callbackHandler.setCallback(callback);

            CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
            handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}");
            handler.onMessage("usage", "{\"input_tokens\":1200,\"output_tokens\":300,"
                    + "\"cache_read_input_tokens\":8000,\"cache_creation_input_tokens\":400,\"total_tokens\":9900}");

            assertEquals(1, callback.usageUpdateCount);
            assertEquals(1200 + 8000 + 400, callback.usageUpdates.get(0)[0]);
            assertEquals(131_100, callback.usageUpdates.get(0)[1]);
            assertTrue(state.getMessages().get(0).raw.has("usage"));
        } finally {
            PiContextWindows.reset();
        }
    }

    /** Native controls keep the failure in the transcript without requesting a second status toast. */
    @Test
    public void controlFailureKeepsItsErrorMessageButOmitsTheStatusError() {
        for (boolean control : List.of(false, true)) {
            SessionState state = new SessionState();
            state.setBusy(true);
            state.setLoading(true);
            CallbackHandler callbacks = new CallbackHandler();
            RecordingCallback callback = new RecordingCallback();
            callbacks.setCallback(callback);
            CodexMessageHandler handler = control ? new CodexMessageHandler(state, callbacks, false)
                    : new CodexMessageHandler(state, callbacks);
            String error = "thread fixture already has an active writer";
            handler.onError(error);
            assertEquals(error, state.getError());
            assertEquals(error, callback.lastMessages.get(0).content);
            assertEquals(1, callback.streamEndCount);
            assertEquals(1, callback.stateChangeCount);
            assertEquals(control ? null : error, callback.lastStateError);
            assertFalse(callback.lastBusy);
            assertFalse(callback.lastLoading);
        }
    }

    // -----------------------------------------------------------------------
    // Story 1.9 — token usage accounting (AC1–AC4).
    //
    // The gemini CLI bridge delivers turn usage through the shared [USAGE]
    // marker (MarkerCliBridge → onMessage("usage", <canonical json>)). The
    // canonical wire shape is the claude emitUsageTag shape every consumer
    // already reads (TokenUsageUtils, the webview footer's turnUsage reader):
    // input_tokens / output_tokens / cache_creation_input_tokens /
    // cache_read_input_tokens, plus an additive thinking_tokens.
    //
    // Gemini follows TokenUsageUtils' "others" profile: input_tokens is
    // reported cache-exclusive and stays VERBATIM in turnUsage — the codex
    // buildTurnUsage convention (input includes cache → subtract cacheRead)
    // must NOT be applied. thinking_tokens passes through for display but is
    // excluded from the context-ring math (input + cache_creation + cache_read).
    //
    // Review-fix round: handleUsage is gated to provider "gemini" (H1) and
    // attaches to THIS turn's assistant message even when no delta preceded
    // the marker (M2) — every test below runs on a gemini-provider state.

    private static final String GEMINI_CANONICAL_USAGE =
            "{\"input_tokens\":18814,\"output_tokens\":208,\"cache_read_input_tokens\":0,\"thinking_tokens\":207}";

    private Message lastAssistantMessage(CodexMessageHandler handler, SessionState state) {
        List<Message> messages = state.getMessages();
        for (int i = messages.size() - 1; i >= 0; i--) {
            if (messages.get(i).type == Message.Type.ASSISTANT) {
                return messages.get(i);
            }
        }
        return null;
    }

    @Test
    public void usageMarkerStampsCanonicalUsageTurnUsageAndContextRing() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        state.setModel("gemini-3.6-flash-medium");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Answer.");
        handler.onMessage("usage", GEMINI_CANONICAL_USAGE);
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        assertTrue("usage must stamp the current assistant message", assistant != null && assistant.raw != null);

        // message.usage carries the canonical object verbatim (thinking included).
        assertTrue("message.usage must be stamped", assistant.raw.has("message"));
        JsonObject messageUsage = assistant.raw.getAsJsonObject("message").getAsJsonObject("usage");
        assertEquals(18814, messageUsage.get("input_tokens").getAsInt());
        assertEquals(208, messageUsage.get("output_tokens").getAsInt());
        assertEquals(207, messageUsage.get("thinking_tokens").getAsInt());

        // Root turnUsage records the reported figures verbatim — gemini's
        // input is cache-exclusive ("others" profile), no codex subtraction.
        assertTrue("root turnUsage must be stamped for the per-turn footer",
                assistant.raw.has("turnUsage"));
        JsonObject turnUsage = assistant.raw.getAsJsonObject("turnUsage");
        assertEquals(18814, turnUsage.get("input_tokens").getAsInt());
        assertEquals(208, turnUsage.get("output_tokens").getAsInt());
        assertEquals(207, turnUsage.get("thinking_tokens").getAsInt());

        // Unknown model → cost is null → turnCostUsd is never fabricated.
        assertFalse("turnCostUsd must stay absent for unknown models",
                assistant.raw.has("turnCostUsd"));

        // Context ring: one notification, used = input + cache sums (thinking
        // excluded), max = the model's registered context limit.
        assertEquals(1, callback.usageUpdates.size());
        assertEquals(18814, callback.usageUpdates.get(0)[0]);
        int expectedMax = com.github.claudecodegui.handler.provider.ModelProviderHandler
                .resolveContextLimit(state.getProvider(), state.getModel(), state.getCwd());
        assertEquals(expectedMax, callback.usageUpdates.get(0)[1]);
    }

    @Test
    public void usageMarkerThinkingStaysOutOfContextRingMath() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Answer.");
        handler.onMessage("usage",
                "{\"input_tokens\":100,\"cache_creation_input_tokens\":30,"
                        + "\"cache_read_input_tokens\":500,\"output_tokens\":40,\"thinking_tokens\":207}");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        assertTrue(assistant != null && assistant.raw != null && assistant.raw.has("turnUsage"));
        assertEquals("input_tokens stays verbatim — no codex input-includes-cache subtraction",
                100, assistant.raw.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
        assertEquals("thinking passes through to the stored usage",
                207, assistant.raw.getAsJsonObject("turnUsage").get("thinking_tokens").getAsInt());

        // Ring math = input + cache_creation + cache_read (630), thinking NOT added.
        assertEquals(1, callback.usageUpdates.size());
        assertEquals(630, callback.usageUpdates.get(0)[0]);
    }

    @Test
    public void twoTurnsRecordExactlyTheirReportedFigures() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        // Turn 1 — reported: in 100 / out 20 / thinking 5.
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "one");
        handler.onMessage("usage",
                "{\"input_tokens\":100,\"output_tokens\":20,\"thinking_tokens\":5}");
        handler.onMessage("stream_end", "");
        // Turn 2 — reported: in 200 / out 30 / thinking 7.
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "two");
        handler.onMessage("usage",
                "{\"input_tokens\":200,\"output_tokens\":30,\"thinking_tokens\":7}");
        handler.onMessage("stream_end", "");

        List<Message> assistants = new ArrayList<>();
        for (Message m : state.getMessages()) {
            if (m.type == Message.Type.ASSISTANT && m.raw != null && m.raw.has("turnUsage")) {
                assistants.add(m);
            }
        }
        assertEquals("each reported turn stamps exactly its own message", 2, assistants.size());
        JsonObject first = assistants.get(0).raw.getAsJsonObject("turnUsage");
        JsonObject second = assistants.get(1).raw.getAsJsonObject("turnUsage");
        assertEquals(100, first.get("input_tokens").getAsInt());
        assertEquals(20, first.get("output_tokens").getAsInt());
        assertEquals(200, second.get("input_tokens").getAsInt());
        assertEquals(30, second.get("output_tokens").getAsInt());

        // Session totals (AC2) aggregate exactly the reported turns — no
        // cumulative bleed, no invented figures: 100+200 in / 20+30 out.
        int totalIn = first.get("input_tokens").getAsInt() + second.get("input_tokens").getAsInt();
        int totalOut = first.get("output_tokens").getAsInt() + second.get("output_tokens").getAsInt();
        assertEquals(300, totalIn);
        assertEquals(50, totalOut);
    }

    @Test
    public void usageMarkerWithAllZeroFiguresStampsNothing() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Answer.");
        handler.onMessage("usage",
                "{\"input_tokens\":0,\"output_tokens\":0,\"cache_read_input_tokens\":0,\"thinking_tokens\":0}");
        handler.onMessage("stream_end", "");

        assertTrue("a fabricated free turn must not be recorded", callback.usageUpdates.isEmpty());
        for (Message m : state.getMessages()) {
            assertFalse("no turnUsage may be stamped from an all-zero payload",
                    m.raw != null && m.raw.has("turnUsage"));
        }
    }

    @Test
    public void standardTurnWithoutUsageLeavesUsageUntouched() {
        SessionState state = new SessionState();
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "plain turn");
        handler.onMessage("stream_end", "");

        assertTrue(callback.usageUpdates.isEmpty());
        for (Message m : state.getMessages()) {
            assertFalse("no usage must appear when the provider reports none",
                    m.raw != null && (m.raw.has("turnUsage") || m.raw.has("turnCostUsd")));
        }
    }

    // ---------------------------------------------------------------------
    // Story 1.9 review-fix round — H1 (provider gate) and M2 (same-turn guard).


    /**
     * M2: a turn whose text arrives only via the result-fallback delta (or an
     * ERROR turn with no text) has no current assistant message when the
     * [USAGE] marker arrives. The marker must stamp THIS turn's (newly
     * created) message — never the previous turn's bubble.
     */
    @Test
    public void usageMarkerOnTurnWithoutDeltasStampsThisTurnNotThePreviousOne() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        // Turn 1 — normal delta turn, reported in 100 / out 20.
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "one");
        handler.onMessage("usage", "{\"input_tokens\":100,\"output_tokens\":20}");
        handler.onMessage("stream_end", "");
        // Turn 2 — NO deltas at all: usage arrives onto a fresh accumulator.
        handler.onMessage("stream_start", "");
        handler.onMessage("usage", "{\"input_tokens\":200,\"output_tokens\":30}");
        handler.onMessage("stream_end", "");

        List<Message> assistants = new ArrayList<>();
        for (Message m : state.getMessages()) {
            if (m.type == Message.Type.ASSISTANT && m.raw != null && m.raw.has("turnUsage")) {
                assistants.add(m);
            }
        }
        assertEquals("both turns must record their own usage", 2, assistants.size());
        assertEquals("turn 1 keeps exactly its own figures", 100,
                assistants.get(0).raw.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
        assertEquals("turn 2's marker must not fall onto turn 1's message", 200,
                assistants.get(1).raw.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
        assertEquals(30, assistants.get(1).raw.getAsJsonObject("turnUsage").get("output_tokens").getAsInt());
        assertEquals(2, callback.usageUpdates.size());
        assertEquals(200, callback.usageUpdates.get(1)[0]);
    }

    @Test
    public void openCodeUsageMarkerUpdatesContextRingWithTotalTokensAndModelContextWindow() {
        SessionState state = new SessionState();
        state.setProvider("opencode");
        state.setModel("mlx/local/Qwen3-Coder-30B-A3B-Instruct-Ternary2x");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Step complete.");
        handler.onMessage("usage",
                "{\"input_tokens\":4820,\"output_tokens\":108,\"cache_read_input_tokens\":14189,"
                        + "\"cache_creation_input_tokens\":0,\"total_tokens\":19117,\"model_context_window\":32768}");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        assertTrue(assistant != null && assistant.raw != null && assistant.raw.has("turnUsage"));
        JsonObject turnUsage = assistant.raw.getAsJsonObject("turnUsage");
        assertEquals(4820, turnUsage.get("input_tokens").getAsInt());
        assertEquals(108, turnUsage.get("output_tokens").getAsInt());
        assertEquals(14189, turnUsage.get("cache_read_input_tokens").getAsInt());
        assertEquals(19117, turnUsage.get("total_tokens").getAsInt());

        assertEquals(1, callback.usageUpdates.size());
        assertEquals(19117, callback.usageUpdates.get(0)[0]);
        assertEquals(32768, callback.usageUpdates.get(0)[1]);
    }

    @Test
    public void openCodeUsageMarkersSumStepsForTheTurnAndKeepTheLatestForTheRing() {
        SessionState state = new SessionState();
        state.setProvider("opencode");
        state.setModel("anthropic/claude-sonnet-4-5");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Reading the file.");
        handler.onMessage("usage", "{\"input_tokens\":8725,\"output_tokens\":23,\"cache_read_input_tokens\":0,"
                + "\"cache_creation_input_tokens\":0,\"total_tokens\":8759,\"cost_usd\":0.5}");
        handler.onMessage("content_delta", " Done.");
        handler.onMessage("usage", "{\"input_tokens\":6723,\"output_tokens\":8,\"cache_read_input_tokens\":2048,"
                + "\"cache_creation_input_tokens\":0,\"total_tokens\":8794,\"cost_usd\":0.25}");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        JsonObject turnUsage = assistant.raw.getAsJsonObject("turnUsage");
        assertEquals(8725 + 6723, turnUsage.get("input_tokens").getAsInt());
        assertEquals(23 + 8, turnUsage.get("output_tokens").getAsInt());
        assertEquals(2048, turnUsage.get("cache_read_input_tokens").getAsInt());
        assertEquals(0.75, assistant.raw.get("turnCostUsd").getAsDouble(), 1e-9);

        JsonObject contextUsage = assistant.raw.getAsJsonObject("message").getAsJsonObject("usage");
        assertEquals(8794, contextUsage.get("total_tokens").getAsInt());
        assertEquals(2, callback.usageUpdates.size());
        assertEquals(8794, callback.usageUpdates.get(1)[0]);
    }

    @Test
    public void openCodeReportedZeroCostIsNotReplacedByListPrice() {
        SessionState state = new SessionState();
        state.setProvider("opencode");
        state.setModel("github-copilot/claude-sonnet-4-5");
        CallbackHandler callbackHandler = new CallbackHandler();
        callbackHandler.setCallback(new RecordingCallback());

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Hi.");
        handler.onMessage("usage", "{\"input_tokens\":120000,\"output_tokens\":4000,\"total_tokens\":124000,\"cost_usd\":0}");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        assertTrue(assistant.raw.has("turnUsage"));
        assertFalse(assistant.raw.has("turnCostUsd"));
    }

    @Test
    public void geminiUsageMarkersSumStepsForTheTurnAndKeepTheLatestForTheRing() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        state.setModel("gemini-3.1-pro-preview");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Checking...");
        handler.onMessage("usage",
                "{\"input_tokens\":3100,\"output_tokens\":416,\"cache_read_input_tokens\":181891,\"thinking_tokens\":276}");
        handler.onMessage("content_delta", " Done.");
        handler.onMessage("usage",
                "{\"input_tokens\":3486,\"output_tokens\":236,\"cache_read_input_tokens\":228502,\"thinking_tokens\":83}");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        JsonObject turnUsage = assistant.raw.getAsJsonObject("turnUsage");
        assertEquals(3100 + 3486, turnUsage.get("input_tokens").getAsInt());
        assertEquals(416 + 236, turnUsage.get("output_tokens").getAsInt());
        assertEquals(181891 + 228502, turnUsage.get("cache_read_input_tokens").getAsInt());
        assertEquals(276 + 83, turnUsage.get("thinking_tokens").getAsInt());

        JsonObject contextUsage = assistant.raw.getAsJsonObject("message").getAsJsonObject("usage");
        assertEquals(3486, contextUsage.get("input_tokens").getAsInt());
        assertEquals(228502, contextUsage.get("cache_read_input_tokens").getAsInt());
        assertEquals(2, callback.usageUpdates.size());
        assertEquals(3486 + 228502, callback.usageUpdates.get(1)[0]);
        assertEquals(1_000_000, callback.usageUpdates.get(1)[1]);
    }

    @Test
    public void geminiAcpContextSurvivesTheFinalSnapshotWithoutInflatingTheTurn() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        HandlerContext context = new HandlerContext(null, null, null, null, null);
        context.setCurrentProvider("gemini");
        CallbackHandler callbacks = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbacks.setCallback(callback);
        CodexMessageHandler handler = new CodexMessageHandler(state, callbacks);
        handler.onMessage("stream_start", "");
        handler.onMessage("usage", "{\"input_tokens\":300,\"model_context_window\":999}");
        handler.onMessage("stream_end", "");

        handler.onMessage("stream_start", "");
        handler.onMessage("context_usage", "{\"used\":450,\"size\":4096}");
        handler.onMessage("content_delta", "done");
        handler.onMessage("context_usage", "{\"used\":500,\"size\":4096}");
        handler.onMessage("usage", "{\"input_tokens\":42,\"output_tokens\":7,\"contextSnapshot\":false}");
        handler.onMessage("stream_end", "");

        assertEquals(500, callback.lastUsedTokens);
        assertEquals(4096, callback.lastMaxTokens);
        JsonObject recovered = JsonParser.parseString(
                MessageJsonConverter.buildUsageUpdateJson(callback.lastMessages, context)).getAsJsonObject();
        assertEquals(500, recovered.get("usedTokens").getAsInt());
        assertEquals(4096, recovered.get("maxTokens").getAsInt());
        assertEquals(2, state.getMessages().size());
        Message assistant = lastAssistantMessage(handler, state);
        assertEquals("done", assistant.content);
        assertEquals(42, assistant.raw.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
        assertFalse("context occupancy is not a billable step",
                assistant.raw.getAsJsonObject("message").has("usage"));
    }

    @Test
    public void geminiOnlyValidNewSnapshotsReplaceTheCurrentContext() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("usage", "{\"input_tokens\":300}");
        handler.onMessage("context_usage", "{\"used\":500,\"size\":4096}");
        handler.onMessage("context_usage", "{\"used\":-1,\"size\":4096}");
        handler.onMessage("context_usage", "{\"used\":12,\"size\":0}");
        handler.onMessage("context_usage", "{\"size\":4096}");
        handler.onMessage("context_usage", "{\"used\":4294967296,\"size\":4096}");
        JsonObject raw = lastAssistantMessage(handler, state).raw;
        assertEquals(500, TokenUsageUtils.findLastUsageFromRawMessages(List.of(raw), "gemini")
                .get("input_tokens").getAsInt());
        assertEquals(500, TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini")
                .get("input_tokens").getAsInt());
        handler.onMessage("usage", "{\"input_tokens\":620}");
        assertEquals(620, TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini")
                .get("input_tokens").getAsInt());
        assertEquals(920, raw.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
    }

    /** Keeps delayed Gemini steps in the turn total without rewinding the context ring. */
    @Test
    public void delayedGeminiUsageOnlyContributesToTurnTotals() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        state.setModel("gemini-3.1-pro-preview");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);
        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("usage", "{\"input_tokens\":500,\"output_tokens\":9}");
        handler.onMessage("usage", "{\"input_tokens\":300,\"output_tokens\":7,\"contextSnapshot\":false}");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        assertEquals(800, assistant.raw.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
        assertFalse(assistant.raw.getAsJsonObject("turnUsage").has("contextSnapshot"));
        JsonObject usage = assistant.raw.getAsJsonObject("message").getAsJsonObject("usage");
        assertEquals(500, usage.get("input_tokens").getAsInt());
        assertFalse(usage.has("contextSnapshot"));
        assertEquals(1, callback.usageUpdates.size());
        assertEquals(500, callback.usageUpdates.get(0)[0]);
    }

    @Test
    public void geminiContextUsagePersistsOnCurrentAssistantMessageWithoutRevertingToHistory() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        state.setModel("gemini-4-carbon-high");
        // Seed a resumed session whose historical assistant message carries an older usage snapshot.
        JsonObject oldRaw = new JsonObject();
        oldRaw.addProperty("type", "assistant");
        JsonObject oldMsg = new JsonObject();
        JsonObject oldUsage = new JsonObject();
        oldUsage.addProperty("input_tokens", 120_000);
        oldUsage.addProperty("model_context_window", 1_048_576);
        oldMsg.add("usage", oldUsage);
        oldRaw.add("message", oldMsg);
        state.addMessage(new Message(Message.Type.ASSISTANT, "Earlier turn", oldRaw));

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);
        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);

        handler.onMessage("stream_start", "");
        // Pre-turn placeholder used=0 must not flash 0% or overwrite the previous turn.
        handler.onMessage("context_usage", "{\"used\":0,\"size\":1048576}");
        assertEquals(0, callback.usageUpdates.size());
        assertEquals(120_000, TokenUsageUtils.extractContextTokens(
                TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini"), "gemini"));

        // Live ACP usage_update arrives before text, and text-only streaming must persist it
        // immediately (before any [USAGE] marker arrives or even when no [USAGE] arrives at all).
        handler.onMessage("context_usage", "{\"used\":245000,\"size\":1048576}");
        handler.onMessage("content_delta", "Updated reply");
        JsonObject afterDeltaUsage = TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini");
        assertNotNull(afterDeltaUsage);
        assertEquals(245_000, TokenUsageUtils.extractContextTokens(afterDeltaUsage, "gemini"));
        assertEquals(1_048_576, TokenUsageUtils.extractMaxTokens(afterDeltaUsage, 1_000_000));

        // Later context_usage update during the same text-only turn also overwrites cleanly.
        handler.onMessage("context_usage", "{\"used\":260000,\"size\":1048576}");
        handler.onMessage("usage", "{\"input_tokens\":5000,\"output_tokens\":200,\"contextSnapshot\":false}");
        handler.onMessage("stream_end", "");

        JsonObject latestUsage = TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini");
        assertNotNull(latestUsage);
        assertEquals(260_000, TokenUsageUtils.extractContextTokens(latestUsage, "gemini"));
        assertEquals(1_048_576, TokenUsageUtils.extractMaxTokens(latestUsage, 1_000_000));
        // Turn footer still reflects per-turn [USAGE] totals separately from context occupancy.
        Message assistant = lastAssistantMessage(handler, state);
        assertEquals(5_000, assistant.raw.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
        assertEquals(2, callback.usageUpdates.size());
        assertEquals(260_000, callback.usageUpdates.get(1)[0]);
        assertEquals(1_048_576, callback.usageUpdates.get(1)[1]);
    }

    @Test
    public void geminiPureTextTurnWithoutUsageMarkerStillRetainsContextUsageAfterStreamEnd() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        state.setModel("gemini-4-carbon-high");
        JsonObject oldRaw = new JsonObject();
        oldRaw.addProperty("type", "assistant");
        JsonObject oldMsg = new JsonObject();
        JsonObject oldUsage = new JsonObject();
        oldUsage.addProperty("input_tokens", 80_000);
        oldUsage.addProperty("model_context_window", 1_048_576);
        oldMsg.add("usage", oldUsage);
        oldRaw.add("message", oldMsg);
        state.addMessage(new Message(Message.Type.ASSISTANT, "Older turn", oldRaw));

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);
        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);

        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Reply arriving before late context_usage");
        handler.onMessage("context_usage", "{\"used\":190000,\"size\":1048576}");
        handler.onMessage("stream_end", "");

        JsonObject latestUsage = TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini");
        assertNotNull(latestUsage);
        assertEquals(190_000, TokenUsageUtils.extractContextTokens(latestUsage, "gemini"));
        assertEquals(1_048_576, TokenUsageUtils.extractMaxTokens(latestUsage, 1_000_000));
    }

    @Test
    public void ompUsageMarkersFeedTheTurnFooterCostAndContextRing() {
        SessionState state = new SessionState();
        state.setProvider("omp");
        state.setModel("slow");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        // OMP reports a step's usage before the tool call it ends with.
        handler.onMessage("usage", "{\"input_tokens\":4,\"output_tokens\":179,\"cache_read_input_tokens\":0,"
                + "\"cache_creation_input_tokens\":14888,\"total_tokens\":15071,\"cost_usd\":0.1227,"
                + "\"model_context_window\":1000000}");
        handler.onMessage("assistant", "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":["
                + "{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"bash\",\"input\":{\"command\":\"ls\"}}]}}");
        handler.onMessage("content_delta", "Done.");
        handler.onMessage("usage", "{\"input_tokens\":2,\"output_tokens\":4,\"cache_read_input_tokens\":14888,"
                + "\"cache_creation_input_tokens\":120,\"total_tokens\":15014,\"cost_usd\":0.002,"
                + "\"model_context_window\":1000000}");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        JsonObject turnUsage = assistant.raw.getAsJsonObject("turnUsage");
        assertEquals(6, turnUsage.get("input_tokens").getAsInt());
        assertEquals(183, turnUsage.get("output_tokens").getAsInt());
        assertEquals(14888, turnUsage.get("cache_read_input_tokens").getAsInt());
        assertEquals(15008, turnUsage.get("cache_creation_input_tokens").getAsInt());
        assertEquals(0.1247, assistant.raw.get("turnCostUsd").getAsDouble(), 1e-9);

        // The ring shows what the latest step sent to the model, against OMP's own window.
        assertEquals(2, callback.usageUpdates.size());
        assertEquals(2 + 120 + 14888, callback.usageUpdates.get(1)[0]);
        assertEquals(1_000_000, callback.usageUpdates.get(1)[1]);
        // The tool call merged into the same assistant message kept its usage.
        assertEquals(15014, assistant.raw.getAsJsonObject("message").getAsJsonObject("usage").get("total_tokens").getAsInt());
    }

    /** Keeps native summary text intact in the marker handler actually used by Gemini. */
    @Test
    public void geminiCompactionPreservesQuotedCommandTagsAndPendingUserMessage() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        Message pending = new Message(Message.Type.USER, "compact the context", null);
        state.addMessage(pending);
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        String summary = "Earlier work used <command-name>/compact</command-name> and <system_reminder>quoted text</system_reminder>.";
        JsonObject message = new JsonObject();
        message.addProperty("type", "user");
        message.addProperty("isCompactSummary", true);
        JsonObject body = new JsonObject();
        body.addProperty("role", "user");
        JsonObject text = new JsonObject();
        text.addProperty("type", "text");
        text.addProperty("text", summary);
        JsonArray blocks = new JsonArray();
        blocks.add(text);
        body.add("content", blocks);
        message.add("message", body);

        handler.onMessage("user", message.toString());

        assertEquals(2, state.getMessages().size());
        assertEquals("compact the context", pending.content);
        assertNull(pending.raw);
        Message checkpoint = state.getMessages().get(1);
        assertEquals(summary, checkpoint.content);
        assertEquals(summary, checkpoint.raw.getAsJsonObject("message")
                .getAsJsonArray("content").get(0).getAsJsonObject().get("text").getAsString());
        assertTrue(checkpoint.raw.get("isCompactSummary").getAsBoolean());
    }

    /** Replaces thin streamed edit_file inputs in place while updating Gemini context usage per step. */
    @Test
    public void geminiToolInputEnrichmentUpdatesInPlaceBesideMidTurnUsage() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        state.setModel("gemini-3.1-pro-preview");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("usage",
                "{\"input_tokens\":12000,\"output_tokens\":180,\"thinking_tokens\":130}");
        handler.onMessage("assistant", "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":["
                + "{\"type\":\"tool_use\",\"id\":\"2\",\"name\":\"edit_file\",\"input\":{\"Path\":\"/proj/a.ts\"}}]}}");
        handler.onMessage("assistant", "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":["
                + "{\"type\":\"tool_use\",\"id\":\"2\",\"name\":\"edit_file\","
                + "\"input\":{\"Path\":\"/proj/a.ts\",\"Target\":\"old\\n\",\"Replacement\":\"new1\\nnew2\\n\"}}]}}");
        handler.onMessage("user", "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":["
                + "{\"type\":\"tool_result\",\"tool_use_id\":\"2\",\"content\":\"ok\",\"is_error\":false}]}}");
        handler.onMessage("usage",
                "{\"input_tokens\":2400,\"output_tokens\":22,\"cache_read_input_tokens\":10500,\"thinking_tokens\":20}");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        JsonArray content = assistant.raw.getAsJsonObject("message").getAsJsonArray("content");
        List<JsonObject> toolUses = new ArrayList<>();
        for (int i = 0; i < content.size(); i++) {
            JsonObject block = content.get(i).getAsJsonObject();
            if ("tool_use".equals(block.get("type").getAsString())
                    && "2".equals(block.get("id").getAsString())) {
                toolUses.add(block);
            }
        }
        assertEquals(1, toolUses.size());
        JsonObject input = toolUses.get(0).getAsJsonObject("input");
        assertEquals("/proj/a.ts", input.get("Path").getAsString());
        assertEquals("old\n", input.get("Target").getAsString());
        assertEquals("new1\nnew2\n", input.get("Replacement").getAsString());

        assertEquals(2, callback.usageUpdates.size());
        assertEquals(12000, callback.usageUpdates.get(0)[0]);
        assertEquals(1_000_000, callback.usageUpdates.get(0)[1]);
        assertEquals(12900, callback.usageUpdates.get(1)[0]);
        assertEquals(1_000_000, callback.usageUpdates.get(1)[1]);

        JsonObject turnUsage = assistant.raw.getAsJsonObject("turnUsage");
        assertEquals(14400, turnUsage.get("input_tokens").getAsInt());
        assertEquals(202, turnUsage.get("output_tokens").getAsInt());
        assertEquals(10500, turnUsage.get("cache_read_input_tokens").getAsInt());
        assertEquals(150, turnUsage.get("thinking_tokens").getAsInt());
    }

    @Test
    public void multiSegmentStreamingPreservesPreAndPostToolTextBlocksAndCumulativeContent() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("thinking_delta", "Plan 1");
        handler.onMessage("content_delta", "Running tests...");
        handler.onMessage("assistant", "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":["
                + "{\"type\":\"tool_use\",\"id\":\"call_1\",\"name\":\"run_command\",\"input\":{\"CommandLine\":\"test\"}}]}}");
        handler.onMessage("user", "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":["
                + "{\"type\":\"tool_result\",\"tool_use_id\":\"call_1\",\"content\":\"ok\",\"is_error\":false}]}}");
        handler.onMessage("thinking_delta", "Plan 2");
        handler.onMessage("content_delta", "Summary part 1");
        handler.onMessage("content_delta", " and final tail.");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        assertNotNull(assistant);
        assertEquals("Running tests...Summary part 1 and final tail.", assistant.content);
        assertNotNull(assistant.raw);
        JsonArray blocks = assistant.raw.getAsJsonObject("message").getAsJsonArray("content");
        assertEquals(5, blocks.size());
        assertEquals("thinking", blocks.get(0).getAsJsonObject().get("type").getAsString());
        assertEquals("Plan 1", blocks.get(0).getAsJsonObject().get("thinking").getAsString());
        assertEquals("text", blocks.get(1).getAsJsonObject().get("type").getAsString());
        assertEquals("Running tests...", blocks.get(1).getAsJsonObject().get("text").getAsString());
        assertEquals("tool_use", blocks.get(2).getAsJsonObject().get("type").getAsString());
        assertEquals("call_1", blocks.get(2).getAsJsonObject().get("id").getAsString());
        assertEquals("thinking", blocks.get(3).getAsJsonObject().get("type").getAsString());
        assertEquals("Plan 2", blocks.get(3).getAsJsonObject().get("thinking").getAsString());
        assertEquals("text", blocks.get(4).getAsJsonObject().get("type").getAsString());
        assertEquals("Summary part 1 and final tail.", blocks.get(4).getAsJsonObject().get("text").getAsString());
    }

    @Test
    public void geminiReplayKeepsTheOpeningWhenAnotherToolFollowsTheGrowingText() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("assistant", """
                {"type":"assistant","partial":true,"message":{"role":"assistant","content":[
                    {"type":"tool_use","id":"t","name":"bash","input":{}}]}}
                """);
        assertFalse(state.getMessages().get(0).raw.has("partial"));
        handler.onMessage("content_delta", "A more");
        String replay = """
                {"type":"assistant","message":{"role":"assistant","content":[
                    {"type":"tool_use","id":"t","name":"bash"},{"type":"text","text":"A"},
                    {"type":"tool_use","id":"u","name":"bash"},{"type":"text","text":"A more!"},
                    {"type":"tool_use","id":"v","name":"bash"}]}}
                """;
        handler.onMessage("assistant", replay);
        handler.onMessage("assistant", replay);
        handler.onMessage("stream_end", "");

        assertEquals(1, state.getMessages().size());
        Message answer = state.getMessages().get(0);
        assertEquals("AA more!", answer.content);
        assertEquals(JsonParser.parseString(replay).getAsJsonObject().get("message"), answer.raw.get("message"));
    }

    @Test
    public void postToolSingleSegmentSnapshotWithUnstreamedTailAndPrefixOverlapPreservesSegmentOne() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "Okay.");
        handler.onMessage("assistant", "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":["
                + "{\"type\":\"tool_use\",\"id\":\"call_1\",\"name\":\"run_command\",\"input\":{\"CommandLine\":\"ls\"}}]}}");
        handler.onMessage("user", "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":["
                + "{\"type\":\"tool_result\",\"tool_use_id\":\"call_1\",\"content\":\"done\",\"is_error\":false}]}}");
        // Segment 2 partially streams, then lands as a fuller single-segment snapshot whose text
        // shares a prefix ("Okay.") with Segment 1 before the tool call.
        handler.onMessage("content_delta", "Okay. ");
        handler.onMessage("assistant", "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":["
                + "{\"type\":\"text\",\"text\":\"Okay. All checks passed.\"}]}}");
        handler.onMessage("stream_end", "");

        Message assistant = lastAssistantMessage(handler, state);
        assertNotNull(assistant);
        assertEquals("Okay.Okay. All checks passed.", assistant.content);
        JsonArray blocks = assistant.raw.getAsJsonObject("message").getAsJsonArray("content");
        assertEquals(3, blocks.size());
        assertEquals("Okay.", blocks.get(0).getAsJsonObject().get("text").getAsString());
        assertEquals("call_1", blocks.get(1).getAsJsonObject().get("id").getAsString());
        assertEquals("Okay. All checks passed.", blocks.get(2).getAsJsonObject().get("text").getAsString());
    }

    @Test
    public void geminiCompactTurnRetainsPostCompactionContextUsageWithoutRevertingToPreCompactionHistory() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        state.setModel("gemini-4-carbon-high");
        JsonObject oldRaw = new JsonObject();
        oldRaw.addProperty("type", "assistant");
        JsonObject oldMsg = new JsonObject();
        JsonObject oldUsage = new JsonObject();
        oldUsage.addProperty("input_tokens", 820_000);
        oldUsage.addProperty("model_context_window", 1_048_576);
        oldMsg.add("usage", oldUsage);
        oldRaw.add("message", oldMsg);
        state.addMessage(new Message(Message.Type.ASSISTANT, "Pre-compact turn", oldRaw));

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);
        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);

        handler.onMessage("stream_start", "");
        handler.onMessage("context_usage", "{\"used\":35000,\"size\":1048576}");
        handler.onMessage("user", "{\"type\":\"user\",\"isCompactSummary\":true,"
                + "\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Compacted summary\"}]}}");
        handler.onMessage("stream_end", "");

        JsonObject latestUsage = TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini");
        assertNotNull(latestUsage);
        assertEquals(35_000, TokenUsageUtils.extractContextTokens(latestUsage, "gemini"));
        assertEquals(1_048_576, TokenUsageUtils.extractMaxTokens(latestUsage, 1_000_000));
    }

    @Test
    public void geminiCompactTurnWithThinkingDeltaReStampsPostCompactionContextUsageOnCurrentAssistant() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        state.setModel("gemini-4-carbon-high");
        JsonObject oldRaw = new JsonObject();
        oldRaw.addProperty("type", "assistant");
        JsonObject oldMsg = new JsonObject();
        JsonObject oldUsage = new JsonObject();
        oldUsage.addProperty("input_tokens", 820_000);
        oldUsage.addProperty("model_context_window", 1_048_576);
        oldMsg.add("usage", oldUsage);
        oldRaw.add("message", oldMsg);
        state.addMessage(new Message(Message.Type.ASSISTANT, "Pre-compact turn", oldRaw));

        CallbackHandler callbackHandler = new CallbackHandler();
        RecordingCallback callback = new RecordingCallback();
        callbackHandler.setCallback(callback);
        CodexMessageHandler handler = new CodexMessageHandler(state, callbackHandler);

        handler.onMessage("stream_start", "");
        handler.onMessage("thinking_delta", "Summarizing context...");
        handler.onMessage("context_usage", "{\"used\":35000,\"size\":1048576}");
        handler.onMessage("user", "{\"type\":\"user\",\"isCompactSummary\":true,"
                + "\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"Compacted summary\"}]}}");
        handler.onMessage("stream_end", "");

        JsonObject latestUsage = TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini");
        assertNotNull(latestUsage);
        assertEquals(35_000, TokenUsageUtils.extractContextTokens(latestUsage, "gemini"));
        assertEquals(1_048_576, TokenUsageUtils.extractMaxTokens(latestUsage, 1_000_000));
    }

    @Test
    public void nativeTextReplacementKeepsTheUnkeyedThinkingOnReplay() {
        SessionState state = new SessionState();
        state.setProvider("codex");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("thinking_delta", "analysis");
        handler.onMessage("content_delta", "draft");
        String fixed = """
                {"type":"assistant","codexItemId":"a","codexSnapshot":true,"codexAuthoritative":true,
                 "message":{"content":[{"type":"text","text":"fixed"}]}}
                """;
        handler.onMessage("assistant", fixed);
        handler.onMessage("assistant", fixed);
        Message answer = state.getMessages().get(0);
        JsonArray blocks = answer.raw.getAsJsonObject("message").getAsJsonArray("content");
        assertEquals(2, blocks.size());
        assertEquals("analysis", blocks.get(0).getAsJsonObject().get("thinking").getAsString());
        assertEquals("fixed", blocks.get(1).getAsJsonObject().get("text").getAsString());
    }

    @Test
    public void nativeToolSnapshotKeepsEarlierUnkeyedText() {
        SessionState state = new SessionState();
        state.setProvider("codex");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "before");
        handler.onMessage("assistant", """
                {"type":"assistant","codexItemId":"t","codexSnapshot":true,
                 "message":{"content":[{"type":"tool_use","id":"t","name":"bash","input":{}}]}}
                """);
        Message opening = state.getMessages().get(0);
        assertEquals("before", opening.content);
        assertEquals("before", opening.raw.getAsJsonObject("message").getAsJsonArray("content")
                .get(0).getAsJsonObject().get("text").getAsString());
    }

    @Test
    public void geminiOutputOnlyStepContributesToTotalWithoutClearingContext() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("usage", "{\"input_tokens\":31,\"output_tokens\":7}");
        handler.onMessage("usage", "{\"output_tokens\":9}");
        handler.onMessage("user", """
                {"type":"user","isCompactSummary":true,
                 "message":{"content":[{"type":"text","text":"Earlier conversation"}]}}
                """);
        handler.onMessage("stream_end", "");
        JsonObject usage = TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini");
        assertEquals(31, TokenUsageUtils.extractContextTokens(usage, "gemini"));
        assertEquals(16, state.getMessages().get(0).raw.getAsJsonObject("turnUsage").get("output_tokens").getAsInt());
    }

    @Test
    public void firstAuthoritativeNativeSnapshotReplacesLegacyDraftText() {
        SessionState state = new SessionState();
        state.setProvider("codex");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "draft");
        handler.onMessage("assistant", """
                {"type":"assistant","codexItemId":"a","codexSnapshot":true,"codexAuthoritative":true,
                 "message":{"role":"assistant","content":[{"type":"text","text":"fixed"}]}}
                """);
        handler.onMessage("stream_end", "");

        assertEquals(1, state.getMessages().size());
        Message answer = state.getMessages().get(0);
        assertEquals("fixed", answer.content);
        JsonArray blocks = answer.raw.getAsJsonObject("message").getAsJsonArray("content");
        assertEquals("Only the accepted text should render", 1, blocks.size());
        assertEquals("fixed", blocks.get(0).getAsJsonObject().get("text").getAsString());
    }

    @Test
    public void nativeTextAliasesReplaceAnonymousDraftOnReplay() {
        assertDraftReplaced("input_text", "fixed", true);
        assertDraftReplaced("output_text", "fixed", true);
    }

    @Test
    public void anonymousFinalCanCorrectShortenOrClearTheDraft() {
        assertDraftReplaced("text", "fixed", false);
        assertDraftReplaced("text", "dra", false);
        assertDraftReplaced("text", "", false);
        assertDraftReplaced("input_text", "fixed", false);
    }

    private void assertDraftReplaced(String type, String text, boolean keyed) {
        SessionState state = new SessionState();
        state.setProvider("codex");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "draft");
        JsonObject accepted = JsonParser.parseString("""
                {"type":"assistant","codexThreadId":"t","codexTurnId":"u","codexItemType":"agentMessage",
                 "codexSnapshot":true,"codexAuthoritative":true,"message":{"role":"assistant",
                 "content":[{"type":"%s","text":"%s","annotations":[]}]}}
                """.formatted(type, text)).getAsJsonObject();
        if (keyed) {
            accepted.addProperty("codexItemId", "a");
        }
        handler.onMessage("assistant", accepted.toString());
        assertEquals(text, state.getMessages().get(0).content);
        handler.onMessage("assistant", accepted.toString());
        handler.onMessage("stream_end", "");

        assertEquals(1, state.getMessages().size());
        Message answer = state.getMessages().get(0);
        assertEquals(text, answer.content);
        assertEquals(JsonParser.parseString("""
                [{"type":"text","text":"%s","annotations":[]}]
                """.formatted(text)), answer.raw.getAsJsonObject("message").getAsJsonArray("content"));
    }

    @Test
    public void anonymousFinalDoesNotOwnTheNextReply() {
        SessionState state = new SessionState();
        state.setProvider("codex");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        String answer = """
                {"type":"assistant","codexItemType":"agent_message","codexAuthoritative":true,
                 "message":{"content":[{"type":"text","text":"%s"}]}}
                """;
        handler.onMessage("assistant", answer.formatted("first"));
        handler.onMessage("assistant", answer.formatted("second"));
        handler.onMessage("content_delta", "third draft");
        handler.onMessage("assistant", answer.formatted("third"));
        handler.onMessage("stream_end", "");
        assertEquals(List.of("first", "second", "third"), state.getMessages().stream().map(m -> m.content).toList());
    }

    @Test
    public void firstToolCanSplitTwoAlreadyStreamedDeltas() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "before");
        handler.onMessage("content_delta", "after");
        String replay = """
                {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"before"},
                 {"type":"tool_use","id":"t","name":"read","input":{}},{"type":"text","text":"after"}]}}
                """;
        handler.onMessage("assistant", replay);
        handler.onMessage("assistant", replay);
        handler.onMessage("stream_end", "");

        assertEquals(1, state.getMessages().size());
        Message answer = state.getMessages().get(0);
        assertEquals(JsonParser.parseString(replay), answer.raw);
        assertEquals("beforeafter", answer.content);
    }

    @Test
    public void nativeCompactionKeepsAnonymousProseInItsOwnRow() {
        SessionState state = new SessionState();
        state.setProvider("codex");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "before");
        handler.onMessage("assistant", """
                {"type":"assistant","codexItemId":"c","codexItemType":"contextCompaction","codexSnapshot":true,
                 "codexAuthoritative":false,"isCompactSummary":true,"summarizeMetadata":{"native":true,"status":"inProgress"},
                 "message":{"content":[{"type":"text","text":""}]}}
                """);
        handler.onMessage("content_delta", "reply");
        handler.onMessage("assistant", """
                {"type":"assistant","codexItemId":"c","codexItemType":"contextCompaction","codexSnapshot":true,
                 "codexAuthoritative":true,"isCompactSummary":true,"summarizeMetadata":{"native":true,"status":"completed"},
                 "message":{"content":[{"type":"text","text":"summary"}]}}
                """);
        handler.onMessage("content_delta", "!");
        handler.onMessage("stream_end", "");

        List<Message> messages = state.getMessages();
        assertEquals(3, messages.size());
        assertEquals("reply!", messages.get(2).content);
        assertEquals("before", messages.get(0).content);
        assertEquals("summary", messages.get(1).content);
        assertTrue(messages.get(1).raw.get("isCompactSummary").getAsBoolean());
    }

    @Test
    public void idLessThinkingDeltaStaysWithTheOpenNativeReasoningItem() {
        SessionState state = new SessionState();
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("assistant", """
                {"codexItemId":"r","codexSnapshot":true,"codexAuthoritative":false,
                 "message":{"content":[{"type":"thinking","thinking":""}]}}
                """);
        handler.onMessage("thinking_delta", "plan");
        handler.onMessage("assistant", """
                {"codexItemId":"r","codexSnapshot":true,"codexAuthoritative":true,
                 "message":{"content":[{"type":"thinking","thinking":"plan"}]}}
                """);
        assertEquals(1, state.getMessages().size());
        assertEquals("plan", state.getMessages().get(0).raw.getAsJsonObject("message")
                .getAsJsonArray("content").get(0).getAsJsonObject().get("thinking").getAsString());
    }

    @Test
    public void nativeToolIsNotPartOfTheNextUnkeyedDraft() {
        SessionState state = new SessionState();
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("assistant", """
                {"codexItemId":"t","codexSnapshot":true,
                 "message":{"content":[{"type":"tool_use","id":"t","name":"bash","input":{}}]}}
                """);
        handler.onMessage("content_delta", "draft");
        handler.onMessage("assistant", """
                {"codexItemId":"a","codexAuthoritative":true,"message":{"content":[{"type":"text","text":"fixed"}]}}
                """);
        assertEquals(2, state.getMessages().size());
        assertEquals(1, state.getMessages().get(0).raw.getAsJsonObject("message").getAsJsonArray("content").size());
        assertEquals("fixed", state.getMessages().get(1).content);
    }

    @Test
    public void finalStringSnapshotExtendsTheStreamedText() {
        SessionState state = new SessionState();
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "A");
        handler.onMessage("assistant", "{\"message\":{\"content\":\"A longer\"}}");
        assertEquals("A longer", state.getMessages().get(0).content);
    }

    @Test
    public void cumulativeStringOnlyAddsTheUnstreamedTailAfterATool() {
        SessionState state = new SessionState();
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "A");
        handler.onMessage("assistant", """
                {"message":{"content":[{"type":"tool_use","id":"t","name":"bash","input":{}}]}}
                """);
        handler.onMessage("content_delta", "B");
        handler.onMessage("assistant", "{\"message\":{\"content\":\"ABC\"}}");
        handler.onMessage("assistant", "{\"message\":{\"content\":\"ABC\"}}");
        Message answer = state.getMessages().get(0);
        assertEquals("ABC", answer.content);
        JsonArray blocks = answer.raw.getAsJsonObject("message").getAsJsonArray("content");
        assertEquals(3, blocks.size());
        assertEquals("BC", blocks.get(2).getAsJsonObject().get("text").getAsString());
    }

    @Test
    public void usageBeforeStreamStartDoesNotOverwriteLoadedHistory() {
        SessionState state = new SessionState();
        state.setProvider("codex");
        JsonObject previous = new JsonObject();
        state.addMessage(new Message(Message.Type.ASSISTANT, "previous", previous));
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("event_msg", """
                {"payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":120}}}}
                """);
        handler.onMessage("result", "{\"usage\":{\"input_tokens\":450}}");
        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "answer");
        assertFalse(previous.has("usage"));
        assertFalse(previous.has("turnUsage"));
        JsonObject answer = state.getMessages().get(1).raw;
        assertEquals(120, TokenUsageUtils.extractContextTokens(answer.getAsJsonObject("usage"), "codex"));
        assertEquals(450, answer.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
    }

    @Test
    public void earlyTokenCountBelongsToThisTurnEvenWhenResultFollowsStreamEnd() {
        SessionState state = new SessionState();
        state.setProvider("codex");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("assistant", "{\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"previous\"}]}}");
        handler.onMessage("stream_start", "");
        handler.onMessage("event_msg", """
                {"payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":49060},
                 "model_context_window":258400}}}
                """);
        handler.onMessage("assistant", """
                {"type":"assistant","codexItemId":"a","codexSnapshot":true,"codexAuthoritative":true,
                 "message":{"role":"assistant","content":[{"type":"text","text":"fixed"}]}}
                """);
        handler.onMessage("stream_end", "");
        handler.onMessage("result", """
                {"usage":{"input_tokens":53383,"output_tokens":69,"cached_input_tokens":48896}}
                """);

        JsonObject answer = state.getMessages().get(1).raw;
        assertEquals(49060, TokenUsageUtils.extractContextTokens(answer.getAsJsonObject("usage"), "codex"));
        assertEquals(258400, TokenUsageUtils.extractMaxTokens(answer.getAsJsonObject("usage"), 0));
        assertEquals(4487, answer.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
        assertFalse(state.getMessages().get(0).raw.has("usage"));
    }

    @Test
    public void earlyUsageWaitsForThisTurnsFirstDeltaAndDoesNotLeakIntoTheNextTurn() {
        SessionState state = new SessionState();
        state.setProvider("codex");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        String count = """
                {"payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":120}}}}
                """;
        String result = """
                {"usage":{"input_tokens":450,"output_tokens":9}}
                """;
        handler.onMessage("stream_start", "");
        handler.onMessage("event_msg", count);
        handler.onMessage("result", result);
        assertTrue(state.getMessages().isEmpty());
        handler.onMessage("content_delta", "answer");
        handler.onMessage("stream_end", "");

        JsonObject first = state.getMessages().get(0).raw;
        assertEquals(120, TokenUsageUtils.extractContextTokens(first.getAsJsonObject("usage"), "codex"));
        assertEquals(450, first.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());

        handler.onMessage("stream_start", "");
        handler.onMessage("event_msg", count);
        handler.onMessage("stream_end", "");
        handler.onMessage("result", "{\"usage\":{\"input_tokens\":900}}");
        assertEquals(1, state.getMessages().size());
        assertEquals(450, first.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());

        handler.onMessage("stream_start", "");
        handler.onMessage("content_delta", "next");
        JsonObject next = state.getMessages().get(1).raw;
        assertFalse(next.has("usage"));
        assertFalse(next.has("turnUsage"));
    }

    @Test
    public void codexResultAfterStreamEndRetainsContextAcrossItemReplacement() {
        SessionState state = new SessionState();
        state.setProvider("codex");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        String result = """
                {"type":"result","usage":{"input_tokens":53383,"output_tokens":69,"cached_input_tokens":48896}}
                """;
        handler.onMessage("stream_start", "");
        handler.onMessage("assistant", """
                {"type":"assistant","codexItemId":"a","codexSnapshot":true,"codexAuthoritative":false,
                 "message":{"role":"assistant","content":[{"type":"text","text":"fix"}]}}
                """);
        handler.onMessage("event_msg", """
                {"type":"event_msg","payload":{"type":"token_count","info":{
                 "last_token_usage":{"input_tokens":49060,"output_tokens":231,"cached_input_tokens":46848},
                 "model_context_window":258400}}}
                """);
        handler.onMessage("result", result);
        handler.onMessage("assistant", """
                {"type":"assistant","codexItemId":"a","codexSnapshot":true,"codexAuthoritative":true,
                 "message":{"role":"assistant","content":[{"type":"text","text":"fixed"}]}}
                """);
        // The app-server emits the terminal result after STREAM_END when turn.usage is present.
        handler.onMessage("stream_end", "");
        handler.onMessage("result", result);

        JsonObject usage = TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "codex");
        assertEquals(49060, TokenUsageUtils.extractContextTokens(usage, "codex"));
        assertEquals(258400, TokenUsageUtils.extractMaxTokens(usage, 0));
    }

    @Test
    public void geminiCompactionWithOnlyStoredStepUsageKeepsTheSnapshotAcceptedByTheBridge() {
        SessionState state = new SessionState();
        state.setProvider("gemini");
        CodexMessageHandler handler = new CodexMessageHandler(state, new CallbackHandler());
        handler.onMessage("stream_start", "");
        // With only a zero placeholder, ACP forwards the stored step snapshots before the summary.
        handler.onMessage("usage", """
                {"input_tokens":42,"output_tokens":9}
                """);
        handler.onMessage("usage", """
                {"input_tokens":31,"output_tokens":7}
                """);
        handler.onMessage("user", """
                {"type":"user","isCompactSummary":true,"summarizeMetadata":{"native":true,"status":"completed"},
                 "message":{"role":"user","content":[{"type":"text","text":"Earlier conversation"}]}}
                """);
        handler.onMessage("stream_end", "");

        JsonObject usage = TokenUsageUtils.findLastUsageFromSessionMessages(state.getMessages(), "gemini");
        assertEquals(31, TokenUsageUtils.extractContextTokens(usage, "gemini"));
        JsonObject turn = state.getMessages().get(0).raw.getAsJsonObject("turnUsage");
        assertEquals(73, turn.get("input_tokens").getAsInt());
        assertEquals(16, turn.get("output_tokens").getAsInt());
    }
}
