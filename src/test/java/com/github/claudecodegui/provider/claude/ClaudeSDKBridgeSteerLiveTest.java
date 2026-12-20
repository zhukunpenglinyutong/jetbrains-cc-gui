package com.github.claudecodegui.provider.claude;

import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SteerReceiptMapper;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/**
 * Pins the two live daemon probes: {@code claude.steer} (an accepted done line
 * is not a delivery confirmation) and {@code claude.getCapabilities} (the only
 * source of the steer capability).
 */
public class ClaudeSDKBridgeSteerLiveTest {

    /** No live daemon must not start one: the steer is refused locally. */
    @Test
    public void steerWithoutDaemonIsRejectedLocally() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        // No daemon installed: getCurrentDaemonBridge() returns null.

        JsonObject result = bridge.steerLive("steer-1", "hello", null, "session-1", "epoch-1")
                .get(5, TimeUnit.SECONDS);

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);
        assertEquals(SteerReceiptMapper.REJECTED, outcome.getStatus());
        assertEquals("no_active_turn", outcome.getReason());
        assertFalse(outcome.isUnconfirmed());
    }

    /** A dead daemon is treated exactly like an absent one. */
    @Test
    public void steerWithDeadDaemonIsRejectedLocally() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        daemon.alive = false;
        install(bridge, daemon);

        JsonObject result = bridge.steerLive("steer-2", "hello", null, "session-1", "epoch-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals("no_active_turn", SteerReceiptMapper.fromDaemonResult(result).getReason());
        assertNull("a dead daemon must never be sent a command", daemon.method.get());
    }

    /** The request carries the contract params and the steerId verbatim. */
    @Test
    public void steerSendsContractParamsWithSteerIdVerbatim() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        daemon.answer = accepted("steer.3:abc", "uuid-1");
        install(bridge, daemon);

        List<ClaudeSession.Attachment> attachments = new ArrayList<>();
        attachments.add(new ClaudeSession.Attachment("a.png", "image/png", "AAAA"));

        JsonObject result = bridge.steerLive("steer.3:abc", "use the other file", attachments,
                "session-1", "epoch-9").get(5, TimeUnit.SECONDS);

        assertEquals("claude.steer", daemon.method.get());
        assertEquals("a steer must not be able to spawn a daemon",
                "claude.steer", daemon.noSpawnCall.get());
        JsonObject params = daemon.params.get();
        assertEquals("steer.3:abc", params.get("steerId").getAsString());
        assertEquals("use the other file", params.get("message").getAsString());
        assertEquals("session-1", params.get("sessionId").getAsString());
        assertEquals("epoch-9", params.get("runtimeSessionEpoch").getAsString());
        JsonArray sent = params.getAsJsonArray("attachments");
        assertNotNull(sent);
        assertEquals(1, sent.size());
        assertEquals("a.png", sent.get(0).getAsJsonObject().get("fileName").getAsString());

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);
        assertEquals(SteerReceiptMapper.ACCEPTED, outcome.getStatus());
        assertFalse(outcome.isUnconfirmed());
    }

    /** An empty attachment list is omitted rather than sent as an empty array. */
    @Test
    public void steerOmitsEmptyAttachments() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        daemon.answer = accepted("steer-4", "uuid-2");
        install(bridge, daemon);

        bridge.steerLive("steer-4", "hello", new ArrayList<>(), "session-1", "epoch-1")
                .get(5, TimeUnit.SECONDS);

        assertFalse(daemon.params.get().has("attachments"));
    }

    /** A daemon refusal is forwarded as a confirmed reject with its reason. */
    @Test
    public void daemonRejectIsForwardedWithReason() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject reject = new JsonObject();
        reject.addProperty("accepted", false);
        reject.addProperty("steerId", "steer-5");
        reject.addProperty("reason", "session_mismatch");
        daemon.answer = reject;
        install(bridge, daemon);

        JsonObject result = bridge.steerLive("steer-5", "hello", null, "session-1", "epoch-1")
                .get(5, TimeUnit.SECONDS);

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);
        assertEquals(SteerReceiptMapper.REJECTED, outcome.getStatus());
        assertEquals("session_mismatch", outcome.getReason());
        assertFalse(outcome.isUnconfirmed());
    }

    /** A transport error is settled as a reject, never left hanging. */
    @Test
    public void steerTransportErrorIsRejected() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        daemon.error = "daemon died";
        install(bridge, daemon);

        JsonObject result = bridge.steerLive("steer-6", "hello", null, "session-1", "epoch-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals("runtime_closed", SteerReceiptMapper.fromDaemonResult(result).getReason());
    }

    /**
     * The timeout branch maps a null result to an unconfirmed accept, which is
     * what keeps the row in the steering state instead of re-queueing it. The
     * 10 s wait itself is not exercised here.
     */
    @Test
    public void timeoutSemanticsAreUnconfirmedAccept() {
        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(null);

        assertEquals(SteerReceiptMapper.ACCEPTED, outcome.getStatus());
        assertTrue(outcome.isUnconfirmed());
    }

    /**
     * R1: when the done line arrives after Java's reply timeout, an explicit
     * reject must still reach the webview as a process-level steer_result. The
     * original future was already settled as an unconfirmed accept; dropping
     * the late reply made the UI rely on an instruction Claude never received.
     */
    @Test
    public void lateRejectAfterTimeoutIsForwardedAsSteerResult() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        DeferredDaemon daemon = new DeferredDaemon();
        install(bridge, daemon);

        final java.util.concurrent.atomic.AtomicReference<JsonObject> synthetic =
                new java.util.concurrent.atomic.AtomicReference<>();
        daemon.onSynthetic = (event, payload) -> {
            if ("steer_result".equals(event)) synthetic.set(payload);
        };

        // 20 ms keeps the test fast while still forcing the timeout branch.
        JsonObject unconfirmed = bridge.steerLive("steer-late", "hello", null,
                        "session-1", "epoch-1", 20)
                .get(5, TimeUnit.SECONDS);
        assertNull("a timed-out reply is an unconfirmed accept, not a reject", unconfirmed);

        JsonObject reject = new JsonObject();
        reject.addProperty("accepted", false);
        reject.addProperty("reason", "no_active_turn");
        daemon.answerLate(reject);

        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (synthetic.get() == null && System.nanoTime() < deadline) {
            Thread.sleep(5);
        }
        JsonObject receipt = synthetic.get();
        assertNotNull("the late reject must be forwarded as a steer_result", receipt);
        assertEquals("steer-late", receipt.get("steerId").getAsString());
        assertEquals("session-1", receipt.get("sessionId").getAsString());
        assertEquals("rejected", receipt.get("status").getAsString());
        assertEquals("no_active_turn", receipt.get("reason").getAsString());
    }

    /**
     * R8 (round 2): if the timeout fires between the completion check and
     * {@code complete()}, the reply must still be forwarded instead of dropped.
     * Answering after the timeout exercises the losing-complete() path.
     */
    @Test
    public void replyArrivingAfterTimeoutIsNeverDropped() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        DeferredDaemon daemon = new DeferredDaemon();
        install(bridge, daemon);

        final java.util.concurrent.atomic.AtomicReference<JsonObject> synthetic =
                new java.util.concurrent.atomic.AtomicReference<>();
        daemon.onSynthetic = (event, payload) -> {
            if ("steer_result".equals(event)) synthetic.set(payload);
        };

        bridge.steerLive("steer-race", "hello", null, "session-1", "epoch-1", 20)
                .get(5, TimeUnit.SECONDS);

        JsonObject accept = new JsonObject();
        accept.addProperty("accepted", true);
        accept.addProperty("steerUuid", "uuid-race");
        daemon.answerLate(accept);

        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3);
        while (synthetic.get() == null && System.nanoTime() < deadline) {
            Thread.sleep(5);
        }
        JsonObject receipt = synthetic.get();
        assertNotNull("a reply that lost complete() must still be forwarded", receipt);
        assertEquals("steer-race", receipt.get("steerId").getAsString());
        assertEquals("accepted", receipt.get("status").getAsString());
    }

    /** No daemon means the capability gate stays closed. */
    @Test
    public void capabilitiesWithoutDaemonAreFalse() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();

        JsonObject result = bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS);

        assertFalse(result.get("steer").getAsBoolean());
    }

    /** The daemon's answer is the capability, and it is read from result.steer. */
    @Test
    public void capabilitiesReadDaemonAnswer() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("steer", true);
        daemon.answer = answer;
        install(bridge, daemon);

        JsonObject result = bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS);

        assertEquals("claude.getCapabilities", daemon.method.get());
        assertEquals("session-1", daemon.params.get().get("sessionId").getAsString());
        assertTrue(result.get("steer").getAsBoolean());
        assertEquals("a probe must not be able to spawn a daemon",
                "claude.getCapabilities", daemon.noSpawnCall.get());
    }

    /** A failing probe reports no capability instead of advertising one. */
    @Test
    public void capabilitiesErrorIsFalse() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        daemon.error = "boom";
        install(bridge, daemon);

        assertFalse(bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS)
                .get("steer").getAsBoolean());
    }

    /**
     * R3 (round 2): an explicit {@code steer:false} must reach the webview.
     * The old code called {@code getAsJsonPrimitive()} on the {@code {steer:...}}
     * object, which throws IllegalStateException inside handle(...) so
     * publishSteerCapabilities never ran and the button could not be hidden.
     */
    @Test
    public void capabilitiesProbeOnNonClaudeSessionPublishesFalseWithoutThrowing() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("steer", false);
        daemon.answer = answer;
        install(bridge, daemon);

        // A live bridge answering steer:false must not throw on the way out.
        JsonObject result = bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS);
        assertFalse(result.get("steer").getAsBoolean());
        assertEquals("claude.getCapabilities", daemon.method.get());
    }

    /** A malformed answer (missing steer) is not treated as steerable. */
    @Test
    public void capabilitiesMissingSteerFieldIsFalse() throws Exception {
        ClaudeSDKBridge bridge = new ClaudeSDKBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        daemon.answer = new JsonObject();
        install(bridge, daemon);

        assertFalse(bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS)
                .get("steer").getAsBoolean());
    }

    // ------------------------------------------------------------------ helpers

    private static JsonObject accepted(String steerId, String steerUuid) {
        JsonObject result = new JsonObject();
        result.addProperty("accepted", true);
        result.addProperty("steerId", steerId);
        result.addProperty("steerUuid", steerUuid);
        return result;
    }

    /** Install a daemon without starting one, mirroring how the coordinator holds it. */
    private static void install(ClaudeSDKBridge bridge, DaemonBridge daemon) throws Exception {
        Field coordinatorField = ClaudeSDKBridge.class.getDeclaredField("daemonCoordinator");
        coordinatorField.setAccessible(true);
        Object coordinator = coordinatorField.get(bridge);
        Field daemonField = coordinator.getClass().getDeclaredField("daemonBridge");
        daemonField.setAccessible(true);
        daemonField.set(coordinator, daemon);
    }

    /** A daemon that captures the callback so the done line can arrive late. */
    private static final class DeferredDaemon extends DaemonBridge {
        volatile boolean alive = true;
        volatile DaemonOutputCallback callback;
        volatile java.util.function.BiConsumer<String, JsonObject> onSynthetic;

        DeferredDaemon() {
            super(null, null, null);
        }

        @Override
        public boolean isAlive() {
            return alive;
        }

        @Override
        public CompletableFuture<Boolean> sendCommandToRunning(
                String method, JsonObject params, DaemonOutputCallback cb) {
            this.callback = cb;
            return new CompletableFuture<>(); // never completes: done line is late
        }

        @Override
        public void dispatchSyntheticDaemonEvent(String event, JsonObject payload) {
            if (onSynthetic != null) onSynthetic.accept(event, payload);
        }

        void answerLate(JsonObject result) {
            JsonObject done = new JsonObject();
            done.addProperty("done", true);
            done.addProperty("success", true);
            done.add("result", result);
            callback.onResult(done);
        }
    }

    /** Answers the done line synchronously with whatever {@link #answer} holds. */
    private static final class RecordingDaemon extends DaemonBridge {
        volatile boolean alive = true;
        volatile JsonObject answer;
        volatile String error;
        /** Records a call routed through the non-spawning entry point. */
        final AtomicReference<String> noSpawnCall = new AtomicReference<>();
        final AtomicReference<String> method = new AtomicReference<>();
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
                String method,
                JsonObject params,
                DaemonOutputCallback callback
        ) {
            return answer(method, params, callback);
        }

        /** The steer probes must never spawn a daemon, so they use this entry. */
        @Override
        public CompletableFuture<Boolean> sendCommandToRunning(
                String method,
                JsonObject params,
                DaemonOutputCallback callback
        ) {
            noSpawnCall.set(method);
            return answer(method, params, callback);
        }

        private CompletableFuture<Boolean> answer(
                String method,
                JsonObject params,
                DaemonOutputCallback callback
        ) {
            this.method.set(method);
            this.params.set(params);
            if (error != null) {
                callback.onError(error);
                return CompletableFuture.completedFuture(false);
            }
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
