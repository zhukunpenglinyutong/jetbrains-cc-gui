package com.github.claudecodegui.session;

import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.permission.PermissionManager;
import com.google.gson.JsonObject;
import org.junit.After;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class ClaudeSessionTest {
    private final List<ClaudeSession> sessions = new ArrayList<>();

    @After
    public void retireTestSessionActivity() {
        // Later storage suites must not depend on GC to retire simulated busy sessions.
        for (ClaudeSession session : sessions) {
            session.getState().setBusy(false);
            session.getState().getExecutionState().rebind();
        }
    }

    private ClaudeSession createSession(CodexSDKBridge bridge) {
        ClaudeSession session = new ClaudeSession(null, null, bridge, null);
        sessions.add(session);
        return session;
    }

    @Test
    public void executionCancellationRequiresProviderAcknowledgement() throws Exception {
        BlockingCodexBridge bridge = new BlockingCodexBridge(false);
        ClaudeSession session = createSession(bridge);
        session.setProvider("codex");
        session.getState().setChannelId("stop-channel");
        session.getState().beginTurn();
        CodexMessageHandler handler = new CodexMessageHandler(session.getState(), new CallbackHandler());
        java.util.concurrent.CompletableFuture<Void> stop = session.interrupt();
        assertTrue(bridge.awaitInterrupt());
        assertEquals(SessionExecutionState.Phase.STOPPING, session.getState().getExecutionSnapshot().phase());
        handler.onError("Process interrupted during stop");
        assertEquals(SessionExecutionState.Outcome.NONE, session.getState().getExecutionSnapshot().outcome());
        bridge.releaseInterrupt();
        stop.join();
        assertEquals(SessionExecutionState.Outcome.NONE, session.getState().getExecutionSnapshot().outcome());
        SDKResult confirmed = SDKResult.error("Process terminated");
        confirmed.cancelled = true;
        handler.onComplete(confirmed);
        assertEquals(SessionExecutionState.Outcome.CANCELLED, session.getState().getExecutionSnapshot().outcome());
    }

    @Test
    public void failedInterruptDoesNotClaimCancellation() {
        BlockingCodexBridge bridge = new BlockingCodexBridge(true);
        ClaudeSession session = createSession(bridge);
        session.setProvider("codex");
        session.getState().setChannelId("failing-stop-channel");
        session.getState().beginTurn();
        try {
            session.interrupt().join();
            throw new AssertionError("Expected failed interrupt");
        } catch (CompletionException expected) {
            assertEquals(SessionExecutionState.Phase.UNKNOWN, session.getState().getExecutionSnapshot().phase());
            assertEquals(SessionExecutionState.Outcome.NONE, session.getState().getExecutionSnapshot().outcome());
        }
    }

    @Test
    public void interruptTargetsTheNativeClaudeRuntimeEvenBetweenForegroundTurns() throws Exception {
        String[] target = new String[3];
        var bridge = new com.github.claudecodegui.provider.claude.ClaudeSDKBridge() {
            @Override
            public void interruptChannel(String channelId, String sessionId, String epoch) {
                target[0] = channelId;
                target[1] = sessionId;
                target[2] = epoch;
            }

            @Override
            public void interruptChannel(String channelId) {
                throw new AssertionError("A keyless abort could stop a different native runtime");
            }
        };
        ClaudeSession session = new ClaudeSession(null, bridge, null, null);
        session.setSessionInfo("workflow-session", "/workspace");
        session.getState().setChannelId("workflow-channel");
        String epoch = session.getRuntimeSessionEpoch();
        SessionExecutionState.Snapshot executionBeforeStop = session.getState().getExecutionSnapshot();
        assertFalse(session.isBusy());
        session.interrupt().get(5, TimeUnit.SECONDS);
        assertEquals("workflow-channel", target[0]);
        assertEquals("workflow-session", target[1]);
        assertEquals(epoch, target[2]);
        assertEquals(executionBeforeStop, session.getState().getExecutionSnapshot());
        assertFalse(session.getState().getExecutionState().hasLiveTurn());
    }

    @Test
    public void claudeStopControlAckWaitsForTheOriginalSendCancellationResult() throws Exception {
        BlockingClaudeBridge bridge = new BlockingClaudeBridge();
        ClaudeSession session = new ClaudeSession(null, bridge, null, null);
        sessions.add(session);
        session.setSessionInfo("native-session", "/workspace");
        session.getState().setChannelId("native-channel");
        session.getState().beginTurn();
        ClaudeMessageHandler handler = new ClaudeMessageHandler(null, session.getState(), new CallbackHandler(),
                new MessageParser(), new MessageMerger(), new com.google.gson.Gson());

        var stop = session.interrupt();
        assertTrue(bridge.interruptStarted.await(5, TimeUnit.SECONDS));
        assertEquals(SessionExecutionState.Phase.STOPPING, session.getState().getExecutionSnapshot().phase());
        bridge.interruptRelease.countDown();
        stop.get(5, TimeUnit.SECONDS);
        assertEquals(SessionExecutionState.Outcome.NONE, session.getState().getExecutionSnapshot().outcome());
        assertEquals(SessionExecutionState.Phase.UNKNOWN, session.getState().getExecutionSnapshot().phase());

        SDKResult cancelled = SDKResult.error("Native turn cancelled");
        cancelled.cancelled = true;
        handler.onComplete(cancelled);
        assertEquals(SessionExecutionState.Outcome.CANCELLED, session.getState().getExecutionSnapshot().outcome());
    }

    @Test
    public void delayedIdleClaudeStopCannotSettleANewerForegroundTurn() throws Exception {
        BlockingClaudeBridge bridge = new BlockingClaudeBridge();
        ClaudeSession session = new ClaudeSession(null, bridge, null, null);
        sessions.add(session);
        session.setSessionInfo("workflow-session", "/workspace");
        session.getState().setChannelId("workflow-channel");
        session.getState().beginTurn();
        ClaudeMessageHandler previous = new ClaudeMessageHandler(null, session.getState(), new CallbackHandler(),
                new MessageParser(), new MessageMerger(), new com.google.gson.Gson());
        previous.onComplete(SDKResult.success("Foreground complete; background workflow continues"));
        assertFalse(session.isBusy());

        var stop = session.interrupt();
        assertTrue(bridge.interruptStarted.await(5, TimeUnit.SECONDS));
        session.getState().beginTurn();
        SessionExecutionState.Snapshot nextTurn = session.getState().getExecutionSnapshot();
        bridge.interruptRelease.countDown();
        stop.get(5, TimeUnit.SECONDS);
        SDKResult cancelled = SDKResult.error("Old native runtime cancelled");
        cancelled.cancelled = true;
        previous.onComplete(cancelled);

        assertEquals(nextTurn, session.getState().getExecutionSnapshot());
        assertTrue(session.isBusy());
        assertTrue(session.getState().isLoading());
    }

    @Test
    public void setSessionInfoNotifiesSessionIdWhenRestoringHistorySession() {
        ClaudeSession session = createSession(null);
        RecordingCallback callback = new RecordingCallback();
        session.setCallback(callback);

        session.setSessionInfo("history-session-123", "/workspace/demo");

        assertEquals("history-session-123", session.getSessionId());
        assertEquals("history-session-123", callback.lastSessionId);
        assertEquals("/workspace/demo", session.getCwd());
    }

    @Test
    public void hasNoTurnStartTimestampBeforeFirstSubmission() {
        ClaudeSession session = createSession(null);

        assertEquals(0L, session.getLastTurnStartedAtMillis());
    }

    /** Restored Codex controls and the next send share their existing default runtime. */
    @Test
    public void restoredCodexKeepsItsControlChannelBeforeFirstSend() throws Exception {
        ClaudeSession session = createSession(null);
        session.setProvider("codex");
        session.setSessionInfo("restored-root", "/workspace/demo");

        assertEquals("codex", session.getChannelId());
        assertEquals("codex", session.launchClaude().get(5, TimeUnit.SECONDS));
        session.getState().setChannelId("existing-channel");
        session.setSessionInfo("restored-root", "/workspace/demo");
        assertEquals("existing-channel", session.getChannelId());
    }

    /** A new Codex chat still defers allocating its normal send channel. */
    @Test
    public void emptyCodexSessionDoesNotClaimARestoredControlChannel() {
        ClaudeSession session = createSession(null);
        session.setProvider("codex");
        session.setSessionInfo(null, "/workspace/demo");
        assertNull(session.getChannelId());
    }

    @Test
    public void interruptDoesNotResetAReplacementChannel() throws Exception {
        BlockingCodexBridge bridge = new BlockingCodexBridge(false);
        ClaudeSession session = createSession(bridge);
        session.setProvider("codex");
        session.getState().setChannelId("old-channel");
        session.getState().setBusy(true);
        session.getState().setLoading(true);

        java.util.concurrent.CompletableFuture<Void> interrupt = session.interrupt();
        assertTrue(bridge.awaitInterrupt());
        session.getState().setChannelId("new-channel");
        session.getState().setError("new-channel-state");
        bridge.releaseInterrupt();
        interrupt.join();

        assertEquals("new-channel", session.getChannelId());
        assertTrue(session.isBusy());
        assertTrue(session.isLoading());
        assertEquals("new-channel-state", session.getError());
    }

    @Test
    public void delayedInterruptDoesNotResetNextTurnOnSameChannel() throws Exception {
        BlockingCodexBridge bridge = new BlockingCodexBridge(false);
        ClaudeSession session = createSession(bridge);
        session.setProvider("codex");
        session.getState().setChannelId("shared-channel");
        session.getState().beginTurn();

        java.util.concurrent.CompletableFuture<Void> interrupt = session.interrupt();
        assertTrue(bridge.awaitInterrupt());
        session.getState().beginTurn();
        session.getState().setError("next-turn-state");
        bridge.releaseInterrupt();
        interrupt.join();

        assertTrue(session.isBusy());
        assertTrue(session.isLoading());
        assertEquals("next-turn-state", session.getError());
    }

    @Test
    public void endingControlWaitingClearsWaitingStateWhenNoSendInterleaved() {
        ClaudeSession session = createSession(null);

        session.setCodexControlWaiting(true);
        assertTrue(session.isBusy());
        assertTrue(session.isLoading());

        session.setCodexControlWaiting(false);
        assertFalse(session.isBusy());
        assertFalse(session.isLoading());
    }

    @Test
    public void endingControlWaitingKeepsTheLiveSendState() {
        ClaudeSession session = createSession(null);
        session.setCodexControlWaiting(true);

        // The user sends while the control operation runs; its beginTurn owns
        // the waiting state when the operation completes.
        session.getState().beginTurn();
        session.setCodexControlWaiting(false);
        assertTrue(session.isBusy());
        assertTrue(session.isLoading());

        // A later control operation can claim the wait after the send has ended.
        session.getState().setBusy(false);
        session.getState().setLoading(false);
        session.setCodexControlWaiting(true);
        session.setCodexControlWaiting(false);
        assertFalse(session.isBusy());
        assertFalse(session.isLoading());
    }

    /** Controls must leave an already submitted message in charge of its wait. */
    @Test
    public void controlWaitingCannotBorrowAnActiveSend() {
        ClaudeSession session = createSession(null);
        session.getState().beginTurn();
        session.getState().setError("send-state");

        session.setCodexControlWaiting(true);
        session.setCodexControlWaiting(false);

        assertTrue(session.isBusy());
        assertTrue(session.isLoading());
        assertEquals("send-state", session.getError());
    }

    /** A restored control callback cannot end a message submitted after it. */
    @Test
    public void controlCallbackLeavesTheNextSendAlone() {
        ClaudeSession session = createSession(null);
        MessageCallback control = session.createCodexControlCallback();
        control.onMessage("stream_start", "");
        session.getState().beginTurn();
        session.getState().setError("next-send-state");

        control.onMessage("stream_end", "");
        control.onError("old-control-error");
        control.onComplete(new SDKResult());

        assertTrue(session.isBusy());
        assertTrue(session.isLoading());
        assertEquals("next-send-state", session.getError());
        assertTrue(session.getMessages().isEmpty());
    }

    /** Restoring another chat invalidates the old control's display receiver. */
    @Test
    public void replacedSessionIgnoresOldControlCallbacks() {
        ClaudeSession session = createSession(null);
        session.setCodexControlWaiting(true);
        MessageCallback control = session.createCodexControlCallback();
        session.getState().rotateRuntimeSessionEpoch();
        assertFalse(session.isBusy());
        assertFalse(session.isLoading());
        session.getState().beginTurn();
        session.getState().setError("restored-state");

        control.onError("old-control-error");
        control.onComplete(new SDKResult());

        assertTrue(session.isBusy());
        assertTrue(session.isLoading());
        assertEquals("restored-state", session.getError());
        assertTrue(session.getMessages().isEmpty());
    }

    /** Restoring history must retire the old display receiver and its waiting state. */
    @Test
    public void restoredThreadIgnoresThePreviousControlsMessagesAndTerminal() {
        ClaudeSession session = createSession(null);
        session.setProvider("codex");
        session.setSessionInfo("old-thread", "/workspace");
        assertTrue(session.setCodexControlWaiting(true));
        MessageCallback control = session.createCodexControlCallback();
        session.setSessionInfo("restored-thread", "/workspace");
        assertFalse(session.isBusy());
        assertFalse(session.isLoading());
        Object historyLoad = new Object();
        session.getState().claimLoading(historyLoad);
        session.getState().setError("restored-state");

        control.onMessage("session_id", "old-thread");
        control.onMessage("content_delta", "old answer");
        control.onMessage("stream_end", "");
        control.onError("old-control-error");
        control.onComplete(new SDKResult());

        assertEquals("restored-thread", session.getSessionId());
        assertFalse(session.isBusy());
        assertTrue(session.isLoading());
        assertTrue(session.getState().ownsLoading(historyLoad));
        assertEquals("restored-state", session.getError());
        assertTrue(session.getMessages().isEmpty());
    }

    /** Reselecting the old thread must not revive a callback retired by history restoration. */
    @Test
    public void reselectedThreadIgnoresItsPreviousControlReceiver() {
        ClaudeSession session = createSession(null);
        session.setProvider("codex");
        session.setSessionInfo("old-thread", "/workspace");
        assertTrue(session.setCodexControlWaiting(true));
        MessageCallback control = session.createCodexControlCallback();
        session.setSessionInfo("restored-thread", "/workspace");
        session.setSessionInfo("old-thread", "/workspace");
        assertTrue(session.setCodexControlWaiting(true));

        control.onMessage("content_delta", "old answer");
        control.onError("old-control-error");
        control.onComplete(new SDKResult());

        assertTrue(session.isBusy());
        assertTrue(session.isLoading());
        assertNull(session.getError());
        assertTrue(session.getMessages().isEmpty());
    }

    /** Refreshing the selected thread's metadata must preserve its live receiver. */
    @Test
    public void updatingTheSelectedThreadKeepsItsControlReceiver() {
        ClaudeSession session = createSession(null);
        session.setProvider("codex");
        session.setSessionInfo("selected-thread", "/workspace");
        assertTrue(session.setCodexControlWaiting(true));
        MessageCallback control = session.createCodexControlCallback();

        session.setSessionInfo("selected-thread", "/workspace/updated");

        assertTrue(session.isBusy());
        assertTrue(session.isLoading());
        control.onComplete(new SDKResult());
        assertFalse(session.isBusy());
        assertFalse(session.isLoading());
        assertEquals("/workspace/updated", session.getCwd());
    }

    /** A Stop acknowledgement from the old thread cannot unlock restored history. */
    @Test
    public void delayedInterruptLeavesRestoredHistoryLoading() throws Exception {
        BlockingCodexBridge bridge = new BlockingCodexBridge(false);
        ClaudeSession session = createSession(bridge);
        session.setProvider("codex");
        session.setSessionInfo("old-thread", "/workspace");
        session.getState().beginTurn();

        java.util.concurrent.CompletableFuture<Void> interrupt = session.interrupt();
        assertTrue(bridge.awaitInterrupt());
        session.setSessionInfo("restored-thread", "/workspace");
        Object historyLoad = new Object();
        session.getState().claimLoading(historyLoad);
        session.getState().setError("restored-state");
        bridge.releaseInterrupt();
        interrupt.join();

        assertFalse(session.isBusy());
        assertTrue(session.isLoading());
        assertTrue(session.getState().ownsLoading(historyLoad));
        assertEquals("restored-state", session.getError());
    }

    @Test(expected = CompletionException.class)
    public void interruptCompletesExceptionallyWhenProviderInterruptFails() {
        BlockingCodexBridge bridge = new BlockingCodexBridge(true);
        ClaudeSession session = createSession(bridge);
        session.setProvider("codex");
        session.getState().setChannelId("failing-channel");

        session.interrupt().join();
    }

    @Test
    public void nativeAutoKeepsResidualPermissionRequestsInteractive() {
        ClaudeSession session = createSession(null);

        session.setPermissionMode("auto");
        assertEquals(PermissionManager.PermissionMode.DEFAULT, session.getPermissionManager().getPermissionMode());

        session.setPermissionMode("bypassPermissions");
        assertEquals(PermissionManager.PermissionMode.ALLOW_ALL, session.getPermissionManager().getPermissionMode());
    }

    /** Checks that timeout also triggers pending read cleanup. */
    @Test
    public void boundedEditorContextTimesOutAndTriggersCancellationHook() throws Exception {
        java.util.concurrent.CompletableFuture<com.google.gson.JsonObject> stalled =
                new java.util.concurrent.CompletableFuture<>();
        CountDownLatch cleanupTriggered = new CountDownLatch(1);
        stalled.whenComplete((res, ex) -> {
            if (ex != null) {
                cleanupTriggered.countDown();
            }
        });

        com.google.gson.JsonObject result = ClaudeSession
                .awaitBoundedEditorContext(stalled, 50L)
                .get(5, TimeUnit.SECONDS);

        assertEquals(0, result.size());
        assertTrue("Timed-out send must complete the context future exceptionally",
                stalled.isCompletedExceptionally());
        assertTrue("Timed-out send must trigger the context future cleanup hook",
                cleanupTriggered.await(5, TimeUnit.SECONDS));
    }

    /** Checks fallback and successful context delivery. */
    @Test
    public void boundedEditorContextFallsBackOnFailureNullAndPreservesSuccessfulContext() throws Exception {
        com.google.gson.JsonObject nullFallback = ClaudeSession
                .awaitBoundedEditorContext(null, 50L)
                .get(5, TimeUnit.SECONDS);
        assertEquals(0, nullFallback.size());

        java.util.concurrent.CompletableFuture<com.google.gson.JsonObject> failed =
                new java.util.concurrent.CompletableFuture<>();
        failed.completeExceptionally(new IllegalStateException("context boom"));
        com.google.gson.JsonObject fallback = ClaudeSession
                .awaitBoundedEditorContext(failed, 1000L)
                .get(5, TimeUnit.SECONDS);
        assertEquals(0, fallback.size());

        com.google.gson.JsonObject payload = new com.google.gson.JsonObject();
        payload.addProperty("active", "/workspace/Main.java");
        com.google.gson.JsonObject resolved = ClaudeSession
                .awaitBoundedEditorContext(java.util.concurrent.CompletableFuture.completedFuture(payload), 1000L)
                .get(5, TimeUnit.SECONDS);
        assertEquals("/workspace/Main.java", resolved.get("active").getAsString());
    }

    /** A steer carrying file tags injects the referenced file into the message,
     *  so the daemon sees the same context a normal send would deliver. */
    @Test
    public void steerInjectsFileTagContextIntoMessage() throws Exception {
        SteerRecordingCodexBridge bridge = new SteerRecordingCodexBridge();
        ClaudeSession session = new ClaudeSession(null, null, bridge, null);
        sessions.add(session);
        session.getState().setProvider("codex");
        session.getState().setSessionId("session-steer");
        session.getState().setRuntimeSessionEpoch("epoch-steer");

        session.steer("steer-1", "Use this file", null, List.of("C:/repo/Notes.md"),
                "session-steer", "epoch-steer")
                .get(5, TimeUnit.SECONDS);

        assertEquals("steer-1", bridge.lastSteerId);
        assertTrue("the steered text keeps the user sentence",
                bridge.lastText.contains("Use this file"));
        assertTrue("the referenced file is part of the steered message",
                bridge.lastText.contains("Notes.md"));
    }

    /**
     * A steer carrying both file tags and selected skills reaches the bridge with
     * the file context injected into the text and the skills on the steer (review
     * item 7).
     */
    @Test
    public void steerCarriesFileTagContextAndSelectedSkills() throws Exception {
        SteerRecordingCodexBridge bridge = new SteerRecordingCodexBridge();
        ClaudeSession session = new ClaudeSession(null, null, bridge, null);
        sessions.add(session);
        session.getState().setProvider("codex");
        session.getState().setSessionId("session-steer");
        session.getState().setRuntimeSessionEpoch("epoch-steer");

        com.google.gson.JsonArray skills = new com.google.gson.JsonArray();
        com.google.gson.JsonObject skill = new com.google.gson.JsonObject();
        skill.addProperty("name", "review");
        skill.addProperty("path", "/repo/SKILL.md");
        skills.add(skill);
        session.steer("steer-skills", "Use this file", null, List.of("C:/repo/Notes.md"),
                "session-steer", "epoch-steer", null, null, skills)
                .get(5, TimeUnit.SECONDS);

        assertTrue("the steered text keeps the user sentence", bridge.lastText.contains("Use this file"));
        assertTrue("the referenced file is part of the steered message",
                bridge.lastText.contains("Notes.md"));
        assertNotNull("the selected skills reach the bridge", bridge.lastSkills);
        assertEquals("review", bridge.lastSkills.getAsJsonArray().get(0)
                .getAsJsonObject().get("name").getAsString());
    }

    /** The probe answer forwarded to the webview carries the active turn identity. */
    @Test
    public void steerCapabilitiesPublishTurnIdentity() throws Exception {
        CapabilitiesCodexBridge bridge = new CapabilitiesCodexBridge();
        ClaudeSession session = new ClaudeSession(null, null, bridge, null);
        sessions.add(session);
        session.getState().setProvider("codex");
        session.getState().setSessionId("session-caps");
        List<JsonObject> published = new ArrayList<>();
        session.setCallback(new CapabilitiesRecordingCallback(published));

        session.requestSteerCapabilities().get(5, TimeUnit.SECONDS);

        assertEquals(1, published.size());
        JsonObject caps = published.get(0);
        assertTrue(caps.get("steer").getAsBoolean());
        assertEquals("thread-live", caps.get("threadId").getAsString());
        assertEquals("turn-live", caps.get("turnId").getAsString());
        assertEquals("session-caps", caps.get("sessionId").getAsString());
    }

    private static final class SteerRecordingCodexBridge extends CodexSDKBridge {
        String lastSteerId;
        String lastText;
        String lastSessionId;
        String lastEpoch;
        String lastThreadId;
        String lastTurnId;
        com.google.gson.JsonArray lastSkills;

        @Override
        public java.util.concurrent.CompletableFuture<JsonObject> steerLive(
                String steerId,
                String text,
                List<ClaudeSession.Attachment> attachments,
                String sessionEpoch,
                String sessionId
        ) {
            return steerLive(steerId, text, attachments, sessionEpoch, sessionId, null, null, null);
        }

        @Override
        public java.util.concurrent.CompletableFuture<JsonObject> steerLive(
                String steerId,
                String text,
                List<ClaudeSession.Attachment> attachments,
                String sessionEpoch,
                String sessionId,
                String threadId,
                String turnId
        ) {
            return steerLive(steerId, text, attachments, sessionEpoch, sessionId, threadId, turnId,
                    null);
        }

        @Override
        public java.util.concurrent.CompletableFuture<JsonObject> steerLive(
                String steerId,
                String text,
                List<ClaudeSession.Attachment> attachments,
                String sessionEpoch,
                String sessionId,
                String threadId,
                String turnId,
                com.google.gson.JsonArray skills
        ) {
            lastSteerId = steerId;
            lastText = text;
            lastSessionId = sessionId;
            lastEpoch = sessionEpoch;
            lastThreadId = threadId;
            lastTurnId = turnId;
            lastSkills = skills;
            JsonObject result = new JsonObject();
            result.addProperty("accepted", true);
            return java.util.concurrent.CompletableFuture.completedFuture(result);
        }
    }

    private static final class CapabilitiesCodexBridge extends CodexSDKBridge {
        @Override
        public java.util.concurrent.CompletableFuture<JsonObject> getCapabilities(String sessionId) {
            JsonObject caps = new JsonObject();
            caps.addProperty("steer", true);
            caps.addProperty("threadId", "thread-live");
            caps.addProperty("turnId", "turn-live");
            return java.util.concurrent.CompletableFuture.completedFuture(caps);
        }
    }

    /** Records the steer capabilities a session publishes. */
    private static final class CapabilitiesRecordingCallback implements ClaudeSession.SessionCallback {
        private final List<JsonObject> capabilities;

        CapabilitiesRecordingCallback(List<JsonObject> capabilities) {
            this.capabilities = capabilities;
        }

        @Override public void onMessageUpdate(List<ClaudeSession.Message> messages) { }
        @Override public void onStateChange(boolean busy, boolean loading, String error) { }
        @Override public void onSessionIdReceived(String sessionId) { }
        @Override public void onPermissionRequested(
                com.github.claudecodegui.permission.PermissionRequest request) { }
        @Override public void onThinkingStatusChanged(boolean isThinking) { }
        @Override public void onSlashCommandsReceived(List<String> slashCommands) { }
        @Override public void onNodeLog(String log) { }
        @Override public void onSummaryReceived(String summary) { }
        @Override public void onSteerCapabilities(JsonObject caps) { capabilities.add(caps); }
    }

    private static class RecordingCallback implements ClaudeSession.SessionCallback {
        private String lastSessionId;

        @Override
        public void onMessageUpdate(List<ClaudeSession.Message> messages) {
        }

        @Override
        public void onStateChange(boolean busy, boolean loading, String error) {
        }

        @Override
        public void onSessionIdReceived(String sessionId) {
            this.lastSessionId = sessionId;
        }

        @Override
        public void onPermissionRequested(com.github.claudecodegui.permission.PermissionRequest request) {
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
    }

    private static class BlockingClaudeBridge extends com.github.claudecodegui.provider.claude.ClaudeSDKBridge {
        private final CountDownLatch interruptStarted = new CountDownLatch(1);
        private final CountDownLatch interruptRelease = new CountDownLatch(1);

        @Override
        public void interruptChannel(String channelId, String sessionId, String epoch) {
            interruptStarted.countDown();
            try {
                if (!interruptRelease.await(5, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("interrupt test timed out");
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("interrupt test interrupted", e);
            }
        }
    }

    private static class BlockingCodexBridge extends CodexSDKBridge {
        private final CountDownLatch interruptStarted = new CountDownLatch(1);
        private final CountDownLatch interruptRelease = new CountDownLatch(1);
        private final boolean fail;

        private BlockingCodexBridge(boolean fail) {
            this.fail = fail;
        }

        @Override
        public void interruptChannel(String channelId) {
            interruptStarted.countDown();
            if (fail) {
                throw new IllegalStateException("interrupt failed");
            }
            try {
                if (!interruptRelease.await(5, TimeUnit.SECONDS)) {
                    throw new IllegalStateException("interrupt test timed out");
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("interrupt test interrupted", e);
            }
        }

        private boolean awaitInterrupt() throws InterruptedException {
            return interruptStarted.await(5, TimeUnit.SECONDS);
        }

        private void releaseInterrupt() {
            interruptRelease.countDown();
        }
    }
}
