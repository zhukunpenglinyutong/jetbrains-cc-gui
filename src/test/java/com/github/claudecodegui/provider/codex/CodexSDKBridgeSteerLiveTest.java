package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.provider.common.DaemonBridge;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.lang.reflect.Field;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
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

        private CompletableFuture<Boolean> answer(
                String method, JsonObject params, DaemonOutputCallback callback) {
            this.method.set(method);
            this.params.set(params);
            JsonObject done = new JsonObject();
            done.addProperty("done", true);
            done.addProperty("success", true);
            done.add("result", answer != null ? answer : new JsonObject());
            callback.onResult(done);
            callback.onComplete(true);
            return CompletableFuture.completedFuture(true);
        }
    }
}
