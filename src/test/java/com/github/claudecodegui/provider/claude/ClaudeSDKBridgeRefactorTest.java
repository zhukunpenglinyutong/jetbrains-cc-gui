package com.github.claudecodegui.provider.claude;

import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.CallbackHandler;
import com.github.claudecodegui.session.ClaudeMessageHandler;
import com.github.claudecodegui.session.MessageMerger;
import com.github.claudecodegui.session.MessageParser;
import com.github.claudecodegui.session.SessionExecutionState;
import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class ClaudeSDKBridgeRefactorTest {

    @Test
    public void requestBuilderKeepsWorkflowModeSeparateAndEmitsExplicitDisable() {
        ClaudeRequestParamsBuilder builder = new ClaudeRequestParamsBuilder(new Gson());
        JsonObject enabled = builder.buildSendParams("hello", "session", "epoch", "/workspace",
                "default", "claude-sonnet-5", null, null, null, true, false, "max", true, false);
        assertTrue(enabled.get("ultracode").getAsBoolean());
        assertEquals("max", enabled.get("reasoningEffort").getAsString());
        JsonObject disabled = builder.buildSendParams("next", "session", "epoch", "/workspace",
                "default", "claude-sonnet-5", null, null, null, true, false, "high", false, false);
        assertFalse(disabled.get("ultracode").getAsBoolean());
        assertEquals("high", disabled.get("reasoningEffort").getAsString());
        JsonObject staleCodexSelection = builder.buildSendParams("hello", "session", "epoch", "/workspace",
                "default", "claude-sonnet-5", null, null, null, true, false, "ultra", false, false);
        assertFalse(staleCodexSelection.has("reasoningEffort"));
        assertFalse(staleCodexSelection.get("ultracode").getAsBoolean());
    }

    @Test
    public void sanitizerRedactsCommonSecretsWithoutTouchingShortValues() {
        ClaudeLogSanitizer sanitizer = new ClaudeLogSanitizer();

        String sanitized = sanitizer.sanitizeSensitiveData(
                "{\"apiKey\":\"secret-value-123456\",\"token\":\"abcdefghi\",\"password\":\"hunter2\",\"note\":\"safe\"}"
        );

        assertTrue(sanitized.contains("apiKey: [REDACTED]"));
        assertTrue(sanitized.contains("token: [REDACTED]"));
        assertTrue(sanitized.contains("\"password\":\"hunter2\""));
        assertTrue(sanitized.contains("\"note\":\"safe\""));
    }

    @Test
    public void requestBuilderIncludesOptionalFieldsAndSkipsNullAttachments() {
        ClaudeRequestParamsBuilder builder = new ClaudeRequestParamsBuilder(new Gson());
        List<ClaudeSession.Attachment> attachments = new ArrayList<>();
        attachments.add(createAttachment("image.png", "image/png", "base64-image"));
        attachments.add(null);

        JsonObject openedFiles = new JsonObject();
        openedFiles.addProperty("/tmp/demo.txt", "demo");

        JsonObject params = builder.buildSendParams(
                "hello",
                "session-1",
                "epoch-1",
                "/workspace",
                "acceptEdits",
                "claude-sonnet-4-6",
                attachments,
                openedFiles,
                "system prompt",
                Boolean.TRUE,
                Boolean.TRUE,
                "xhigh",
                false,
                false
        );

        assertEquals("hello", params.get("message").getAsString());
        assertEquals("session-1", params.get("sessionId").getAsString());
        assertEquals("epoch-1", params.get("runtimeSessionEpoch").getAsString());
        assertEquals("/workspace", params.get("cwd").getAsString());
        assertEquals("acceptEdits", params.get("permissionMode").getAsString());
        assertEquals("claude-sonnet-4-6", params.get("model").getAsString());
        assertEquals("system prompt", params.get("agentPrompt").getAsString());
        assertTrue(params.get("streaming").getAsBoolean());
        assertTrue(params.get("disableThinking").getAsBoolean());
        assertEquals("xhigh", params.get("reasoningEffort").getAsString());
        assertTrue(params.has("attachments"));
        assertEquals(1, params.getAsJsonArray("attachments").size());
        assertEquals("image.png", params.getAsJsonArray("attachments").get(0).getAsJsonObject().get("fileName").getAsString());
        assertTrue(params.has("openedFiles"));
    }

    @Test
    public void requestBuilderOmitsAttachmentsWhenAllEntriesAreNull() {
        ClaudeRequestParamsBuilder builder = new ClaudeRequestParamsBuilder(new Gson());
        List<ClaudeSession.Attachment> attachments = new ArrayList<>();
        attachments.add(null);

        JsonObject params = builder.buildSendParams(
                "hello",
                null,
                null,
                null,
                null,
                null,
                attachments,
                null,
                null,
                null,
                null,
                null,
                false,
                false
        );

        assertFalse(params.has("attachments"));
        assertEquals("", params.get("sessionId").getAsString());
        assertEquals("", params.get("cwd").getAsString());
    }

    @Test
    public void streamAdapterRoutesMessageAndDeltaLines() {
        ClaudeStreamAdapter adapter = new ClaudeStreamAdapter(new Gson());
        RecordingCallback callback = new RecordingCallback();
        SDKResult result = new SDKResult();
        StringBuilder assistantContent = new StringBuilder();
        AtomicBoolean hadSendError = new AtomicBoolean(false);
        AtomicReference<String> lastNodeError = new AtomicReference<>(null);
        AtomicBoolean wasAborted = new AtomicBoolean(false);

        adapter.processOutputLine("[MESSAGE] {\"type\":\"assistant\",\"content\":\"ignored\"}", callback, result, assistantContent, hadSendError, lastNodeError, wasAborted);
        adapter.processOutputLine("[CONTENT_DELTA] \"Hello\\nWorld\"", callback, result, assistantContent, hadSendError, lastNodeError, wasAborted);
        adapter.processOutputLine("[THINKING_DELTA] \"reasoning\"", callback, result, assistantContent, hadSendError, lastNodeError, wasAborted);
        adapter.processOutputLine("[SESSION_ID] session-123", callback, result, assistantContent, hadSendError, lastNodeError, wasAborted);

        assertEquals(1, result.messages.size());
        assertEquals("assistant", callback.events.get(0).type);
        assertEquals("content_delta", callback.events.get(1).type);
        assertEquals("Hello\nWorld", callback.events.get(1).payload);
        assertEquals("thinking_delta", callback.events.get(2).type);
        assertEquals("reasoning", callback.events.get(2).payload);
        assertEquals("session_id", callback.events.get(3).type);
        assertEquals("Hello\nWorld", assistantContent.toString());
        assertFalse(hadSendError.get());
        assertEquals(null, lastNodeError.get());
    }

    /** Only the SDK envelope carries the receipt identity and subagent metadata. */
    @Test
    public void streamAdapterRoutesToolReceiptOnceWithItsEnvelope() {
        ClaudeStreamAdapter adapter = new ClaudeStreamAdapter(new Gson());
        RecordingCallback callback = new RecordingCallback();
        SDKResult result = new SDKResult();
        String block = """
                {"type":"tool_result","tool_use_id":"tool","content":"ok"}""";
        String envelope = """
                {"type":"user","uuid":"receipt","toolUseResult":{"agentId":"agent"},"message":{"content":[%s]}}""".formatted(block);
        for (String line : List.of("[MESSAGE] " + envelope, "[TOOL_RESULT] " + block)) {
            adapter.processOutputLine(line, callback, result, new StringBuilder(), new AtomicBoolean(), new AtomicReference<>());
        }
        assertEquals(1, result.messages.size());
        assertEquals(1, callback.events.size());
        assertEquals("user", callback.events.get(0).type);
        assertEquals(envelope, callback.events.get(0).payload);
    }

    @Test
    public void streamAdapterRoutesBlockResetLines() {
        ClaudeStreamAdapter adapter = new ClaudeStreamAdapter(new Gson());
        RecordingCallback callback = new RecordingCallback();
        SDKResult result = new SDKResult();
        AtomicBoolean hadSendError = new AtomicBoolean(false);
        AtomicReference<String> lastNodeError = new AtomicReference<>(null);
        AtomicBoolean wasAborted = new AtomicBoolean(false);

        adapter.processOutputLine("[BLOCK_RESET]", callback, result, new StringBuilder(),
                hadSendError, lastNodeError, wasAborted);

        assertEquals(1, callback.events.size());
        assertEquals("block_reset", callback.events.get(0).type);
        assertEquals("", callback.events.get(0).payload);
    }

    @Test
    public void processInvokerRecognizesBlockResetAsBridgeLine() throws Exception {
        ClaudeProcessInvoker invoker = new ClaudeProcessInvoker(
                null,
                new Gson(),
                null,
                null,
                null,
                null,
                null,
                null,
                new ClaudeStreamAdapter(new Gson())
        );
        Method method = ClaudeProcessInvoker.class.getDeclaredMethod("isRecognizedBridgeLine", String.class);
        method.setAccessible(true);

        assertTrue((Boolean) method.invoke(invoker, "[BLOCK_RESET]"));
    }

    @Test
    public void streamAdapterMarksSendErrorsAndPreservesParsedMessage() {
        ClaudeStreamAdapter adapter = new ClaudeStreamAdapter(new Gson());
        RecordingCallback callback = new RecordingCallback();
        SDKResult result = new SDKResult();
        StringBuilder assistantContent = new StringBuilder();
        AtomicBoolean hadSendError = new AtomicBoolean(false);
        AtomicReference<String> lastNodeError = new AtomicReference<>(null);
        AtomicBoolean wasAborted = new AtomicBoolean(false);

        adapter.processOutputLine("[SEND_ERROR] {\"error\":\"boom\"}", callback, result, assistantContent, hadSendError, lastNodeError, wasAborted);

        assertTrue(hadSendError.get());
        assertFalse(result.success);
        assertFalse(result.cancelled);
        assertEquals("boom", result.error);
        assertEquals(1, callback.errors.size());
        assertEquals("boom", callback.errors.get(0));
    }

    @Test
    public void streamAdapterSuppressesSendErrorAfterUserAbort() {
        ClaudeStreamAdapter adapter = new ClaudeStreamAdapter(new Gson());
        RecordingCallback callback = new RecordingCallback();
        SDKResult result = new SDKResult();
        StringBuilder assistantContent = new StringBuilder();
        AtomicBoolean hadSendError = new AtomicBoolean(false);
        AtomicReference<String> lastNodeError = new AtomicReference<>(null);
        AtomicBoolean wasAborted = new AtomicBoolean(true);

        adapter.processOutputLine("[SEND_ERROR] {\"error\":\"Request aborted by user\"}", callback, result, assistantContent, hadSendError, lastNodeError, wasAborted);

        assertFalse(hadSendError.get());
        assertEquals(null, result.error);
        assertTrue(callback.errors.isEmpty());
    }

    @Test
    public void daemonExecutorCompletesGracefullyOnUserAbort() throws Exception {
        assertDaemonAbortCompletesTheTurn(false, false);
    }

    @Test
    public void daemonExecutorRecordsCancellationWhenAbortRacesAnExceptionalFuture() throws Exception {
        assertDaemonAbortCompletesTheTurn(true, false);
    }

    @Test
    public void daemonAbortStillSettlesCancellationAfterAnEarlierSendError() throws Exception {
        assertDaemonAbortCompletesTheTurn(false, true);
    }

    private void assertDaemonAbortCompletesTheTurn(boolean exceptionalCompletion, boolean errorBeforeAbort) throws Exception {
        Gson gson = new Gson();
        ClaudeDaemonRequestExecutor executor = new ClaudeDaemonRequestExecutor(
                com.intellij.openapi.diagnostic.Logger.getInstance(ClaudeDaemonRequestExecutor.class),
                new ClaudeRequestParamsBuilder(gson),
                new ClaudeStreamAdapter(gson),
                new ClaudeJsonOutputExtractor()
        );
        SessionState state = new SessionState();
        state.setProvider("claude");
        state.beginTurn();
        state.getExecutionState().activity(state.getExecutionState().currentTurn(), SessionExecutionState.Phase.STOPPING);
        ClaudeMessageHandler handler = new ClaudeMessageHandler(null, state, new CallbackHandler(),
                new MessageParser(), new MessageMerger(), gson);
        RecordingCallback callback = new RecordingCallback() {
            @Override
            public void onComplete(SDKResult result) {
                super.onComplete(result);
                handler.onComplete(result);
            }
        };

        SDKResult result = executor.sendMessageViaDaemon(
                new AbortingDaemonBridge(exceptionalCompletion, errorBeforeAbort),
                "channel-1",
                "hello",
                null,
                null,
                "/workspace",
                null,
                "default",
                "claude-sonnet-4-6",
                null,
                null,
                Boolean.TRUE,
                null,
                null,
                false,
                false,
                callback
        ).get(5, TimeUnit.SECONDS);

        assertFalse(result.success);
        assertTrue(result.cancelled);
        assertEquals("User interrupted", result.error);
        assertEquals(1, callback.completions.size());
        assertEquals(errorBeforeAbort ? 1 : 0, callback.errors.size());
        assertEquals(SessionExecutionState.Outcome.CANCELLED, state.getExecutionSnapshot().outcome());
        assertFalse(state.isBusy());
        assertFalse(state.isLoading());
    }

    @Test
    public void jsonOutputExtractorFindsLastJsonLineAfterLogs() {
        ClaudeJsonOutputExtractor extractor = new ClaudeJsonOutputExtractor();

        String json = extractor.extractLastJsonLine("debug line\nanother log\n{\"success\":true,\"value\":1}");

        assertEquals("{\"success\":true,\"value\":1}", json);
    }

    @Test
    public void jsonOutputExtractorPrefersNestedCauseMessage() {
        ClaudeJsonOutputExtractor extractor = new ClaudeJsonOutputExtractor();

        String message = extractor.extractErrorMessage(new RuntimeException("", new IllegalStateException("boom")));

        assertEquals("boom", message);
    }

    private ClaudeSession.Attachment createAttachment(String fileName, String mediaType, String data) {
        return new ClaudeSession.Attachment(fileName, mediaType, data);
    }

    private static class RecordingCallback implements MessageCallback {
        private final List<Event> events = new ArrayList<>();
        private final List<String> errors = new ArrayList<>();
        private final List<SDKResult> completions = new ArrayList<>();

        @Override
        public void onMessage(String type, String content) {
            events.add(new Event(type, content));
        }

        @Override
        public void onError(String error) {
            errors.add(error);
        }

        @Override
        public void onComplete(SDKResult result) {
            completions.add(result);
        }
    }

    private static class AbortingDaemonBridge extends DaemonBridge {
        private final boolean exceptionalCompletion;
        private final boolean errorBeforeAbort;

        AbortingDaemonBridge(boolean exceptionalCompletion, boolean errorBeforeAbort) {
            super(null, null, null);
            this.exceptionalCompletion = exceptionalCompletion;
            this.errorBeforeAbort = errorBeforeAbort;
        }

        @Override
        public CompletableFuture<Boolean> sendCommand(
                String method,
                JsonObject params,
                DaemonOutputCallback callback
        ) {
            if (errorBeforeAbort) {
                callback.onLine("[SEND_ERROR] {\"error\":\"Transport failed before abort acknowledgement\"}");
            }
            callback.onAbort();
            if (exceptionalCompletion) {
                return CompletableFuture.failedFuture(new IllegalStateException("Transport closed after abort"));
            }
            return CompletableFuture.completedFuture(false);
        }

        @Override
        public boolean isAlive() {
            return true;
        }
    }

    private static class Event {
        private final String type;
        private final String payload;

        private Event(String type, String payload) {
            this.type = type;
            this.payload = payload;
        }
    }
}
