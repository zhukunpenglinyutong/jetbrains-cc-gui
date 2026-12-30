package com.github.claudecodegui.provider.pi;

import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.lang.reflect.Field;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/** Pins the PI steer capability probe and daemon bypass contract. */
public class PiCliBridgeSteerLiveTest {

    @Test
    public void steerWithoutDaemonIsRejectedLocally() throws Exception {
        PiCliBridge bridge = new PiCliBridge();
        bridge.setSteerChannelIdResolver(() -> "channel-1");
        bridge.setSteerEpochResolver(() -> "epoch-1");
        bridge.setSteerSessionIdResolver(() -> "session-1");

        JsonObject result = bridge.steerLive(
                "steer-1", "Use B", null, "epoch-1", "session-1", "turn-1"
        ).get(5, TimeUnit.SECONDS);

        assertFalse(result.get("accepted").getAsBoolean());
        assertEquals("no_active_turn", result.get("reason").getAsString());
    }

    @Test
    public void steerSendsContractParamsThroughNonSpawningPath() throws Exception {
        PiCliBridge bridge = new PiCliBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("accepted", true);
        answer.addProperty("steerId", "steer-2");
        answer.addProperty("disposition", "queued");
        daemon.answer = answer;
        install(bridge, daemon);
        setResolvers(bridge);

        JsonObject result = bridge.steerLive(
                "steer-2", "Use B", List.of(), "epoch-1", "session-1", "turn-1"
        ).get(5, TimeUnit.SECONDS);

        assertEquals("pi.steer", daemon.method.get());
        assertEquals("pi.steer", daemon.noSpawnCall.get());
        assertEquals("turn-1", daemon.params.get().get("turnId").getAsString());
        assertEquals("Use B", daemon.params.get().get("message").getAsString());
        assertEquals("epoch-1", daemon.params.get().get("runtimeSessionEpoch").getAsString());
        assertEquals("channel-1", daemon.params.get().get("channelId").getAsString());
        assertEquals("session-1", daemon.params.get().get("sessionId").getAsString());
        assertTrue(result.get("accepted").getAsBoolean());
        assertEquals("queued", result.get("disposition").getAsString());
    }

    @Test
    public void steerRejectsAnExpiredEpochInsteadOfSubstitutingTheCurrentOne() throws Exception {
        PiCliBridge bridge = new PiCliBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        install(bridge, daemon);
        setResolvers(bridge);

        JsonObject result = bridge.steerLive(
                "steer-3", "Use B", null, "stale-epoch", "session-1", "turn-1"
        ).get(5, TimeUnit.SECONDS);

        assertFalse(result.get("accepted").getAsBoolean());
        assertEquals("no_active_turn", result.get("reason").getAsString());
        assertNull(daemon.method.get());
    }

    @Test
    public void capabilitiesWithoutDaemonAreFalse() throws Exception {
        PiCliBridge bridge = new PiCliBridge();
        assertFalse(bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS)
                .get("steer").getAsBoolean());
    }

    @Test
    public void capabilitiesReadDaemonAnswer() throws Exception {
        PiCliBridge bridge = new PiCliBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("steer", true);
        answer.addProperty("runtimeSessionEpoch", "epoch-1");
        answer.addProperty("sessionId", "session-1");
        answer.addProperty("turnId", "turn-1");
        daemon.answer = answer;
        install(bridge, daemon);
        setResolvers(bridge);

        JsonObject result = bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS);

        assertEquals("pi.getCapabilities", daemon.method.get());
        assertEquals("pi.getCapabilities", daemon.noSpawnCall.get());
        assertEquals("channel-1", daemon.params.get().get("channelId").getAsString());
        assertEquals("epoch-1", daemon.params.get().get("runtimeSessionEpoch").getAsString());
        assertTrue(result.get("steer").getAsBoolean());
        assertEquals("epoch-1", result.get("runtimeSessionEpoch").getAsString());
        assertEquals("turn-1", result.get("turnId").getAsString());
    }

    @Test
    public void capabilitiesRejectMismatchedSessionOrEpoch() throws Exception {
        PiCliBridge bridge = new PiCliBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        JsonObject answer = new JsonObject();
        answer.addProperty("steer", true);
        answer.addProperty("runtimeSessionEpoch", "epoch-1");
        answer.addProperty("sessionId", "other-session");
        daemon.answer = answer;
        install(bridge, daemon);
        setResolvers(bridge);

        JsonObject result = bridge.getCapabilities("session-1").get(5, TimeUnit.SECONDS);

        assertFalse(result.get("steer").getAsBoolean());
    }

    @Test
    public void timeoutPublishesUnconfirmedAcceptAndForwardsLateReject() throws Exception {
        PiCliBridge bridge = new PiCliBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        install(bridge, daemon);
        setResolvers(bridge);
        AtomicReference<JsonObject> lateEvent = new AtomicReference<>();
        bridge.addSteerEventListener((event, data) -> lateEvent.set(data));

        daemon.delayAnswerMs = 500;
        JsonObject result = bridge.steerLive(
                "steer-timeout", "Use B", null, "epoch-1", "session-1", "turn-1", 100
        ).get(5, TimeUnit.SECONDS);

        assertNull("a timeout is not a reject", result);
        assertEquals("pi.steer", daemon.method.get());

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

    @Test
    public void steerResultEventsAreFilteredBySession() {
        PiCliBridge bridge = new PiCliBridge();
        bridge.setSteerChannelIdResolver(() -> "channel-1");
        bridge.setSteerSessionIdResolver(() -> "session-1");
        AtomicReference<JsonObject> received = new AtomicReference<>();
        bridge.addSteerEventListener((event, data) -> received.set(data));

        JsonObject payload = new JsonObject();
        payload.addProperty("steerId", "steer-9");
        payload.addProperty("channelId", "other-channel");
        payload.addProperty("sessionId", "other-session");
        payload.addProperty("status", "folded");
        bridge.handlePiDaemonEvent("steer_result", payload);
        assertNull(received.get());

        payload.addProperty("channelId", "channel-1");
        payload.addProperty("sessionId", "session-1");
        bridge.handlePiDaemonEvent("steer_result", payload);
        assertNotNull(received.get());
        assertEquals("steer-9", received.get().get("steerId").getAsString());
    }

    @Test
    public void stopReportsTheNativeResult() throws Exception {
        RecordingDaemon daemon = new RecordingDaemon();
        daemon.answer = new JsonObject();
        PiDaemonRequestExecutor executor = new PiDaemonRequestExecutor(
                com.intellij.openapi.diagnostic.Logger.getInstance(PiCliBridge.class), new PiCliBridge());
        for (boolean stopped : new boolean[]{false, true}) {
            daemon.answer.addProperty("stopped", stopped);
            assertEquals(stopped, executor.abort(daemon, new JsonObject()).get(5, TimeUnit.SECONDS));
        }
    }

    @Test
    public void stopBetweenRegistrationAndClaimNeverDispatchesThePrompt() throws Exception {
        PiCliBridge bridge = new PiCliBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        install(bridge, daemon);
        CountDownLatch claimEntered = new CountDownLatch(1);
        CountDownLatch releaseClaim = new CountDownLatch(1);
        AtomicReference<SDKResult> completed = new AtomicReference<>();
        AtomicReference<String> callbackError = new AtomicReference<>();
        AtomicReference<CompletableFuture<SDKResult>> sendFuture = new AtomicReference<>();
        MessageCallback callback = new MessageCallback() {
            @Override
            public void onMessage(String type, String content) { }

            @Override
            public void onError(String error) {
                callbackError.set(error);
            }

            @Override
            public void onComplete(SDKResult result) {
                completed.set(result);
            }
        };
        Thread sender = new Thread(() -> sendFuture.set(bridge.sendMessage(
                "channel-1",
                "must not dispatch",
                "session-1",
                ".",
                "",
                "",
                List.of(),
                "default",
                false,
                "epoch-1",
                callback,
                () -> {
                    claimEntered.countDown();
                    try {
                        assertTrue(releaseClaim.await(5, TimeUnit.SECONDS));
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        return false;
                    }
                    return true;
                }
        )));
        sender.start();
        assertTrue(claimEntered.await(5, TimeUnit.SECONDS));

        bridge.interruptChannel("channel-1");
        releaseClaim.countDown();
        sender.join(5_000);

        SDKResult result = sendFuture.get().get(5, TimeUnit.SECONDS);
        assertTrue(result.cancelled);
        assertFalse(result.success);
        assertEquals("User interrupted", result.error);
        assertTrue(completed.get() == result);
        assertNull(callbackError.get());
        assertNull("Stop before dispatch must not enqueue a daemon send", daemon.method.get());
    }

    @Test
    public void stopFailureStillReachesOriginalTurnAfterSuccessorTakesOverChannel() throws Exception {
        PiCliBridge bridge = new PiCliBridge();
        RecordingDaemon daemon = new RecordingDaemon();
        daemon.holdSends = true;
        daemon.holdAbort = true;
        install(bridge, daemon);
        CountDownLatch failed = new CountDownLatch(1);
        AtomicReference<String> callbackError = new AtomicReference<>();
        MessageCallback firstCallback = new MessageCallback() {
            @Override
            public void onMessage(String type, String content) { }

            @Override
            public void onError(String error) {
                callbackError.set(error);
                failed.countDown();
            }

            @Override
            public void onComplete(SDKResult result) { }
        };
        MessageCallback successorCallback = new MessageCallback() {
            @Override
            public void onMessage(String type, String content) { }

            @Override
            public void onError(String error) { }

            @Override
            public void onComplete(SDKResult result) { }
        };

        bridge.sendMessage(
                "channel-1", "first", "session-1", ".", "", "", List.of(),
                "default", false, "epoch-1", firstCallback
        );
        bridge.interruptChannel("channel-1");
        bridge.sendMessage(
                "channel-1", "successor", "session-1", ".", "", "", List.of(),
                "default", false, "epoch-1", successorCallback
        );

        daemon.completeAbort(false);

        assertTrue("the original turn must receive the Stop failure", failed.await(5, TimeUnit.SECONDS));
        assertEquals("PI could not stop the active turn", callbackError.get());
    }

    private static void setResolvers(PiCliBridge bridge) {
        bridge.setSteerChannelIdResolver(() -> "channel-1");
        bridge.setSteerEpochResolver(() -> "epoch-1");
        bridge.setSteerSessionIdResolver(() -> "session-1");
    }

    private static void install(PiCliBridge bridge, DaemonBridge daemon) throws Exception {
        Field coordinatorField = PiCliBridge.class.getDeclaredField("daemonCoordinator");
        coordinatorField.setAccessible(true);
        Object coordinator = coordinatorField.get(bridge);
        Field daemonField = coordinator.getClass().getDeclaredField("daemonBridge");
        daemonField.setAccessible(true);
        daemonField.set(coordinator, daemon);
    }

    private static final class RecordingDaemon extends DaemonBridge {
        volatile boolean alive = true;
        volatile boolean holdSends;
        volatile boolean holdAbort;
        volatile JsonObject answer;
        volatile long delayAnswerMs;
        final AtomicReference<String> method = new AtomicReference<>();
        final AtomicReference<String> noSpawnCall = new AtomicReference<>();
        final AtomicReference<JsonObject> params = new AtomicReference<>();
        volatile DaemonOutputCallback steerCallback;
        volatile DaemonOutputCallback abortCallback;
        volatile CompletableFuture<Boolean> abortFuture;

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
            if (holdSends && "pi.send".equals(method)) {
                return new CompletableFuture<>();
            }
            return answer(method, params, callback);
        }

        @Override
        public CompletableFuture<Boolean> sendCommandToRunning(
                String method, JsonObject params, DaemonOutputCallback callback) {
            noSpawnCall.set(method);
            if (holdAbort && "pi.abortTurn".equals(method)) {
                abortCallback = callback;
                abortFuture = new CompletableFuture<>();
                return abortFuture;
            }
            return answer(method, params, callback);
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
                }, "pi-steer-recording-daemon").start();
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

        void replyLater() {
            DaemonOutputCallback callback = steerCallback;
            new Thread(() -> {
                try {
                    Thread.sleep(20);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
                completeAnswer(callback);
            }, "pi-steer-recording-late").start();
        }

        void completeAbort(boolean stopped) {
            JsonObject response = new JsonObject();
            response.addProperty("done", true);
            response.addProperty("success", true);
            JsonObject result = new JsonObject();
            result.addProperty("stopped", stopped);
            response.add("result", result);
            abortCallback.onResult(response);
            abortFuture.complete(true);
        }
    }
}
