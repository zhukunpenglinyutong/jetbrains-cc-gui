package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.provider.common.DaemonBridge.DaemonEventListener;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/** Pins the Codex steer capability probe and the daemon bypass used for steer. */
public class CodexSDKBridgeSteerLiveTest {

    @Test
    public void steerWithoutDaemonIsRejectedLocally() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();

        JsonObject result = bridge.steerLive("steer-1", "Use B", null, "epoch-1", "session-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals("no_active_turn", result.get("reason").getAsString());
        assertFalse(result.get("accepted").getAsBoolean());
    }

    @Test
    public void steerSendsContractParamsThroughNonSpawningPath() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("accepted", true);
        answer.addProperty("steerId", "steer-2");
        daemon.answer = answer;
        install(bridge, daemon);
        bridge.setSteerChannelIdResolver(() -> "channel-1");

        JsonObject result = bridge.steerLive("steer-2", "Use B", null, "epoch-1", "session-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals("codex.steer", daemon.method.get());
        assertEquals("codex.steer", daemon.noSpawnCall.get());
        assertEquals("Use B", daemon.params.get().get("message").getAsString());
        assertEquals("epoch-1", daemon.params.get().get("sessionEpoch").getAsString());
        assertEquals("channel-1", daemon.params.get().get("channelId").getAsString());
        assertEquals("session-1", daemon.params.get().get("sessionId").getAsString());
        assertTrue(result.get("accepted").getAsBoolean());
    }

    @Test
    public void steerUsesTheEpochRegisteredByCodexSend() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("accepted", true);
        daemon.answer = answer;
        install(bridge, daemon);
        bridge.setSteerChannelIdResolver(() -> "channel-1");
        registerBridgeEpoch(bridge, "channel-1", "epoch-registered-by-send");

        JsonObject result = bridge.steerLive("steer-3", "Use B", null, "epoch-from-session-state", "session-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals("epoch-registered-by-send",
                daemon.params.get().get("sessionEpoch").getAsString());
        assertTrue(result.get("accepted").getAsBoolean());
    }

    @Test
    public void capabilitiesWithoutDaemonAreFalse() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();

        assertFalse(bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS)
                .get("steer").getAsBoolean());
    }

    @Test
    public void capabilitiesReadDaemonAnswer() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("steer", true);
        daemon.answer = answer;
        install(bridge, daemon);
        bridge.setSteerChannelIdResolver(() -> "channel-1");
        bridge.setSteerEpochResolver(() -> "epoch-1");

        JsonObject result = bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS);

        assertEquals("codex.getCapabilities", daemon.method.get());
        assertEquals("codex.getCapabilities", daemon.noSpawnCall.get());
        assertEquals("channel-1", daemon.params.get().get("channelId").getAsString());
        assertEquals("epoch-1", daemon.params.get().get("sessionEpoch").getAsString());
        assertTrue(result.get("steer").getAsBoolean());
    }

    @Test
    public void deadDaemonIsNeverSentACommand() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        daemon.alive = false;
        install(bridge, daemon);

        assertFalse(bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS)
                .get("steer").getAsBoolean());
        assertNull(daemon.method.get());
    }

    @Test
    public void codexSteerResultEventIsNormalizedForSteerListeners() {
        CodexSDKBridge bridge = new CodexSDKBridge();
        AtomicReference<String> receivedEvent = new AtomicReference<>();
        AtomicReference<JsonObject> received = new AtomicReference<>();
        bridge.addSteerEventListener((event, data) -> {
            receivedEvent.set(event);
            received.set(data);
        });

        JsonObject codexEvent = new JsonObject();
        codexEvent.addProperty("event", "codex_event");
        codexEvent.addProperty("kind", "steerResult");
        codexEvent.addProperty("sessionId", "session-1");
        JsonObject payload = new JsonObject();
        payload.addProperty("steerId", "steer-9");
        payload.addProperty("status", "folded");
        payload.addProperty("atResult", false);
        codexEvent.add("payload", payload);
        bridge.handleCodexDaemonEvent("codex_event", codexEvent);

        assertEquals("steer_result", receivedEvent.get());
        assertEquals("session-1", received.get().get("sessionId").getAsString());
        assertEquals("steer-9", received.get().get("steerId").getAsString());
        assertEquals("folded", received.get().get("status").getAsString());
    }

    /**
     * A steer dispatched without a session id still reaches the window: the
     * bridge fills the gap from the same resolver the dispatch used, so the
     * receipt is attributable instead of being dropped as a stray event.
     */
    @Test
    public void steerResultWithoutSessionIdIsAttributedThroughTheResolver() {
        CodexSDKBridge bridge = new CodexSDKBridge();
        bridge.setSteerSessionIdResolver(() -> "session-from-resolver");
        AtomicReference<String> receivedEvent = new AtomicReference<>();
        AtomicReference<JsonObject> received = new AtomicReference<>();
        bridge.addSteerEventListener((event, data) -> {
            receivedEvent.set(event);
            received.set(data);
        });

        JsonObject codexEvent = new JsonObject();
        codexEvent.addProperty("event", "codex_event");
        codexEvent.addProperty("kind", "steerResult");
        JsonObject payload = new JsonObject();
        payload.addProperty("steerId", "steer-10");
        payload.addProperty("status", "folded");
        codexEvent.add("payload", payload);
        bridge.handleCodexDaemonEvent("codex_event", codexEvent);

        assertEquals("steer_result", receivedEvent.get());
        assertEquals("session-from-resolver", received.get().get("sessionId").getAsString());
        assertEquals("steer-10", received.get().get("steerId").getAsString());
    }

    /** Without any session id the receipt stays unattributed rather than guessed. */
    @Test
    public void steerResultWithoutAnySessionIdStaysUnattributed() {
        CodexSDKBridge bridge = new CodexSDKBridge();
        AtomicReference<JsonObject> received = new AtomicReference<>();
        bridge.addSteerEventListener((event, data) -> received.set(data));

        JsonObject codexEvent = new JsonObject();
        codexEvent.addProperty("event", "codex_event");
        codexEvent.addProperty("kind", "steerResult");
        JsonObject payload = new JsonObject();
        payload.addProperty("steerId", "steer-11");
        payload.addProperty("status", "folded");
        codexEvent.add("payload", payload);
        bridge.handleCodexDaemonEvent("codex_event", codexEvent);

        assertFalse(received.get().has("sessionId"));
    }


    /** A steer whose daemon answer arrives after the 10 s timeout is reported
     *  as an unconfirmed accept, and a late explicit reject still settles the
     *  webview row through a synthetic steer_result event. */
    @Test
    public void timeoutPublishesUnconfirmedAcceptAndKeepsTheRecord() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        install(bridge, daemon);
        bridge.setSteerChannelIdResolver(() -> "channel-1");
        bridge.setSteerEpochResolver(() -> "epoch-1");
        AtomicReference<JsonObject> lateEvent = new AtomicReference<>();
        bridge.addSteerEventListener((event, data) -> lateEvent.set(data));

        // Delayed daemon: it never answers within the 100 ms reply window.
        daemon.delayAnswerMs = 500;
        daemon.syntheticListener = (event, data) -> bridge.handleCodexDaemonEvent(event, data);
        JsonObject result = bridge.steerLive("steer-timeout", "Use B", null, "epoch-1", "session-1",
                null, null, 100)
                .get(5, TimeUnit.SECONDS);

        assertNull("a timeout is not a reject", result);
        assertTrue("the steer command was still written", "codex.steer".equals(daemon.method.get()));

        // A late explicit reject arrives after the future already timed out; it
        // must still be forwarded so the webview can restore its row.
        JsonObject reject = new JsonObject();
        reject.addProperty("accepted", false);
        reject.addProperty("steerId", "steer-timeout");
        reject.addProperty("reason", "no_active_turn");
        daemon.answer = reject;
        daemon.replyLater();
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (System.nanoTime() < deadline && lateEvent.get() == null) {
            Thread.sleep(10);
        }
        assertNotNull("late reject must be forwarded as a steer_result event", lateEvent.get());
        assertEquals("steer-timeout", lateEvent.get().get("steerId").getAsString());
        assertEquals("no_active_turn", lateEvent.get().get("reason").getAsString());
    }

    /** One bad image rejects the whole steer: no partial message reaches the daemon. */
    @Test
    public void invalidImageAttachmentRejectsEntireSteer() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        install(bridge, daemon);
        bridge.setSteerChannelIdResolver(() -> "channel-1");
        bridge.setSteerEpochResolver(() -> "epoch-1");

        // Valid image first (so a partial delivery would succeed), then an
        // invalid base64 image that fails decoding.
        List<ClaudeSession.Attachment> attachments = new java.util.ArrayList<>();
        attachments.add(new ClaudeSession.Attachment("ok.png", "image/png",
                java.util.Base64.getEncoder().encodeToString("ok".getBytes())));
        attachments.add(new ClaudeSession.Attachment("bad.png", "image/png", "!!!not-base64!!!"));

        JsonObject result = bridge.steerLive("steer-attach", "Use it", attachments, "epoch-1", "session-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals("attachment_failed", result.get("reason").getAsString());
        assertFalse("a rejected steer must never reach the daemon", daemon.method.get() != null);
    }

    /** buildCodexAttachments must not silently skip a failed image. */
    @Test
    public void buildCodexAttachmentsThrowsOnSingleFailure() {
        CodexSDKBridge bridge = new CodexSDKBridge();
        List<ClaudeSession.Attachment> attachments = new java.util.ArrayList<>();
        attachments.add(new ClaudeSession.Attachment("bad.png", "image/png", "!!!not-base64!!!"));
        try {
            bridge.buildCodexAttachments(attachments);
            assertTrue("expected an exception for a bad image", false);
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("Cannot process image attachment"));
        }
    }

    /** The steer carries the native turn identity the webview clicked into. */
    @Test
    public void steerCarriesClickTimeTurnIdentity() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("accepted", true);
        daemon.answer = answer;
        install(bridge, daemon);
        bridge.setSteerChannelIdResolver(() -> "channel-1");
        registerBridgeEpoch(bridge, "channel-1", "epoch-registered-by-send");

        bridge.steerLive("steer-turn", "Use B", null, "epoch-from-session-state", "session-1",
                "thread-click", "turn-click")
                .get(5, TimeUnit.SECONDS);

        assertEquals("thread-click", daemon.params.get().get("threadId").getAsString());
        assertEquals("turn-click", daemon.params.get().get("turnId").getAsString());
        // Routing still uses the bridge epoch; turn validation stays on the click values.
        assertEquals("epoch-registered-by-send",
                daemon.params.get().get("sessionEpoch").getAsString());
    }

    /** Without a recorded turn identity the steer omits the fields entirely. */
    @Test
    public void steerWithoutTurnIdentityOmitsTurnFields() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("accepted", true);
        daemon.answer = answer;
        install(bridge, daemon);
        bridge.setSteerChannelIdResolver(() -> "channel-1");

        bridge.steerLive("steer-noturn", "Use B", null, "epoch-1", "session-1", null, "  ")
                .get(5, TimeUnit.SECONDS);

        assertFalse(daemon.params.get().has("threadId"));
        assertFalse(daemon.params.get().has("turnId"));
    }

    /** The capability probe echoes the daemon's active turn identity. */
    @Test
    public void capabilitiesCarryActiveTurnIdentity() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("steer", true);
        answer.addProperty("threadId", "thread-live");
        answer.addProperty("turnId", "turn-live");
        daemon.answer = answer;
        install(bridge, daemon);
        bridge.setSteerChannelIdResolver(() -> "channel-1");

        JsonObject result = bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS);

        assertTrue(result.get("steer").getAsBoolean());
        assertEquals("thread-live", result.get("threadId").getAsString());
        assertEquals("turn-live", result.get("turnId").getAsString());
    }

    /** A probe without a live turn still answers, with empty identities. */
    @Test
    public void capabilitiesWithoutTurnIdentityReportEmptyStrings() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("steer", false);
        daemon.answer = answer;
        install(bridge, daemon);
        bridge.setSteerChannelIdResolver(() -> "channel-1");

        JsonObject result = bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS);

        assertFalse(result.get("steer").getAsBoolean());
        assertEquals("", result.get("threadId").getAsString());
        assertEquals("", result.get("turnId").getAsString());
    }

    private static void install(CodexSDKBridge bridge, DaemonBridge daemon) throws Exception {
        Field coordinatorField = CodexSDKBridge.class.getDeclaredField("daemonCoordinator");
        coordinatorField.setAccessible(true);
        Object coordinator = coordinatorField.get(bridge);
        Field daemonField = coordinator.getClass().getDeclaredField("daemonBridge");
        daemonField.setAccessible(true);
        daemonField.set(coordinator, daemon);
    }

    private static void registerBridgeEpoch(CodexSDKBridge bridge, String channelId, String epoch) throws Exception {
        Field epochsField = CodexSDKBridge.class.getDeclaredField("runtimeSessionEpochs");
        epochsField.setAccessible(true);
        ((Map<String, String>) epochsField.get(bridge)).put(channelId, epoch);
    }

    private static final class RecordingDaemon extends DaemonBridge {
        volatile boolean alive = true;
        volatile JsonObject answer;
        final AtomicReference<String> method = new AtomicReference<>();
        final AtomicReference<String> noSpawnCall = new AtomicReference<>();
        final AtomicReference<JsonObject> params = new AtomicReference<>();

        RecordingDaemon() {
            super(null, null, null);
        }

        @Override
        public boolean isAlive() {
            return alive;
        }

        @Override
        public CompletableFuture<Boolean> sendCommand(
                String method, JsonObject params, DaemonOutputCallback callback) {
            return answer(method, params, callback);
        }

        @Override
        public CompletableFuture<Boolean> sendCommandToRunning(
                String method, JsonObject params, DaemonOutputCallback callback) {
            noSpawnCall.set(method);
            return answer(method, params, callback);
        }

        volatile long delayAnswerMs = 0;
        volatile DaemonEventListener syntheticListener;

        @Override
        public void dispatchSyntheticDaemonEvent(String event, JsonObject payload) {
            // Route to the bridge handler the test attached explicitly, since
            // the coordinator field is injected after construction.
            if (syntheticListener != null) {
                syntheticListener.onDaemonEvent(event, payload);
            }
        }

        private CompletableFuture<Boolean> answer(
                String method, JsonObject params, DaemonOutputCallback callback) {
            this.method.set(method);
            this.params.set(params);
            this.steerCallback = callback;
            if (delayAnswerMs > 0) {
                CompletableFuture<Boolean> pending = new CompletableFuture<>();
                new Thread(() -> {
                    try {
                        Thread.sleep(delayAnswerMs);
                        completeAnswer(callback);
                        pending.complete(true);
                    } catch (Exception e) {
                        pending.completeExceptionally(e);
                    }
                }, "steer-recording-daemon").start();
                return pending;
            }
            completeAnswer(callback);
            return CompletableFuture.completedFuture(true);
        }

        private void completeAnswer(DaemonOutputCallback callback) {
            JsonObject done = new JsonObject();
            done.addProperty("done", true);
            done.addProperty("success", true);
            done.add("result", answer != null ? answer : new JsonObject());
            callback.onResult(done);
            callback.onComplete(true);
        }

        volatile DaemonOutputCallback steerCallback;

        void replyLater() {
            // Deliver the stored answer on the next tick so the late callback
            // runs after the timeout future already completed.
            DaemonOutputCallback callback = steerCallback;
            new Thread(() -> {
                try {
                    Thread.sleep(20);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
                completeAnswer(callback);
            }, "steer-recording-late").start();
        }

    }
}
