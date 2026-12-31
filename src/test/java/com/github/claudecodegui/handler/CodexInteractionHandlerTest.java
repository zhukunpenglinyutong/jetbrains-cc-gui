package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionExecutionState;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/** Checks that controls share the frontend's rule of waiting behind live sends. */
public class CodexInteractionHandlerTest {
    @Test
    public void echoesTheSubmittedTokenEvenWhenAnInteractionThrows() throws Exception {
        RecordingJs callbacks = new RecordingJs();
        CodexSDKBridge bridge = new CodexSDKBridge() {
            @Override
            public JsonObject respondCodexInteraction(String channelId, String cwd, String key,
                    String token, JsonObject result) {
                if ("failed".equals(token)) {
                    throw new IllegalStateException("offline");
                }
                return new JsonObject();
            }
        };
        CodexInteractionHandler handler = new CodexInteractionHandler(
                new HandlerContext(null, null, bridge, null, callbacks));
        for (String token : new String[]{"ok", "failed"}) {
            JsonObject message = new JsonObject();
            message.addProperty("interactionKey", "pending");
            message.addProperty("dialogToken", token);
            handler.handle("codex_interaction_response", message.toString());
            JsonObject result = callbacks.results.poll(5, TimeUnit.SECONDS);
            assertNotNull(result);
            assertEquals("pending", result.get("interactionKey").getAsString());
            assertEquals(token, result.get("dialogToken").getAsString());
            assertEquals("failed".equals(token), result.has("error"));
        }
    }

    @Test
    public void recoveryOnlyReplaysThePendingPlanIdentityToItsOwnThread() throws Exception {
        CompletableFuture<JsonObject> terminal = new CompletableFuture<>();
        AtomicInteger starts = new AtomicInteger();
        CodexSDKBridge bridge = new CodexSDKBridge() {
            @Override
            public CompletableFuture<JsonObject> executeCodexPlan(String channelId, String cwd, String threadId,
                    String planItemId, String planText, String mode,
                    java.util.function.BooleanSupplier valid) {
                starts.incrementAndGet();
                return terminal;
            }
        };
        RecordingJs callbacks = new RecordingJs();
        HandlerContext context = new HandlerContext(null, null, bridge, null, callbacks);
        ClaudeSession session = new ClaudeSession(null, null, bridge, null);
        session.setProvider("codex");
        session.setSessionInfo("root", "/fixture");
        context.setSession(session);
        CodexInteractionHandler handler = new CodexInteractionHandler(context);
        handler.handle("execute_codex_plan",
                "{\"requestId\":\"req\",\"threadId\":\"root\",\"planItemId\":\"item\",\"planText\":\"Do it\"}");
        handler.replayPendingPlan();
        JsonObject replay = callbacks.results.remove();
        assertEquals("codex_plan_in_progress", replay.get("requestType").getAsString());
        assertEquals("req", replay.get("requestId").getAsString());
        assertEquals("root", replay.get("threadId").getAsString());
        assertFalse(replay.has("planText"));
        session.setSessionInfo("other", "/fixture");
        handler.replayPendingPlan();
        assertTrue(callbacks.results.isEmpty());
        terminal.complete(new JsonObject());
        JsonObject completed = callbacks.results.poll(5, TimeUnit.SECONDS);
        assertNotNull(completed);
        assertEquals("execute_codex_plan", completed.get("requestType").getAsString());
        handler.replayPendingPlan();
        assertTrue(callbacks.results.isEmpty());
        assertEquals(1, starts.get());
    }

    @Test
    public void invalidNativeChoicesReturnOnlyTheValidationError() {
        RecordingJs callbacks = new RecordingJs();
        CodexInteractionHandler handler = new CodexInteractionHandler(
                new HandlerContext(null, null, null, null, callbacks));
        String[][] cases = {
                {"set_codex_collaboration_mode", "invalid", "Unsupported collaboration mode"},
                {"set_codex_approval_preset", "always", "Unsupported approval preset"},
                {"set_codex_sandbox_selection", "{\"selection\":\"missing\"}", "Unsupported sandbox selection"}
        };

        for (String[] example : cases) {
            assertTrue(handler.handle(example[0], example[1]));
            assertEquals(1, callbacks.results.size());
            JsonObject response = callbacks.results.remove();
            assertEquals(example[2], response.get("error").getAsString());
            assertEquals(1, response.size());
        }
    }

    @Test
    public void missingSandboxSelectionsReturnOneValidationError() {
        assertInvalidSandboxSelections(null, "", "  ", "{", "null", "{}", "{\"selection\":null}",
                "{\"source\":\"user\"}", "{\"selection\":\"\"}", "{\"selection\":\" read-only \"}");
    }

    @Test
    public void sandboxSelectionMustBeAStringEvenForSingleElementArrays() {
        assertInvalidSandboxSelections("{\"selection\":[\"danger-full-access\"]}", "{\"selection\":[]}",
                "{\"selection\":{}}", "{\"selection\":true}", "{\"selection\":1}");
    }

    private void assertInvalidSandboxSelections(String... inputs) {
        AtomicInteger updates = new AtomicInteger();
        CodexSDKBridge bridge = new CodexSDKBridge() {
            @Override
            public JsonObject updateCodexSettings(String channel, String cwd, JsonObject settings) {
                updates.incrementAndGet();
                return new JsonObject();
            }
        };
        JsonObject expected = new JsonObject();
        expected.addProperty("error", "Unsupported sandbox selection");
        for (CodexSDKBridge target : new CodexSDKBridge[]{null, bridge}) {
            RecordingJs callbacks = new RecordingJs();
            CodexInteractionHandler handler = new CodexInteractionHandler(
                    new HandlerContext(null, null, target, null, callbacks));
            for (String input : inputs) {
                assertTrue(input, handler.handle("set_codex_sandbox_selection", input));
                assertEquals(input, expected, callbacks.results.poll());
                assertTrue(input, callbacks.results.isEmpty());
            }
        }
        assertEquals(0, updates.get());
    }

    @Test
    public void missingBridgeAcknowledgesEachValidNativePreferenceOnce() {
        assertUnavailable("set_codex_collaboration_mode", null, "{\"collaborationMode\":\"default\"}");
        assertUnavailable("set_codex_collaboration_mode", " plan ", "{\"collaborationMode\":\"plan\"}");
        assertUnavailable("set_codex_approval_preset", null, "{\"approvalPreset\":\"request\"}");
        for (String preset : new String[]{"request", "auto", "sandboxed-auto", "full-access"}) {
            assertUnavailable("set_codex_approval_preset", " " + preset + " ",
                    "{\"approvalPreset\":\"" + preset + "\"}");
        }
        for (String selection : new String[]{"read-only", "workspace-write", "danger-full-access"}) {
            assertUnavailable("set_codex_sandbox_selection",
                    "{\"selection\":\"" + selection + "\",\"source\":\"user\"}",
                    "{\"sandboxSelection\":\"" + selection + "\",\"sandboxSource\":\"user\"}");
        }
    }

    @Test
    public void batchAcknowledgementEchoesOnlyTheRequestedSettings() {
        RecordingJs callbacks = new RecordingJs();
        CodexInteractionHandler handler = new CodexInteractionHandler(
                new HandlerContext(null, null, null, null, callbacks));
        assertTrue(handler.handle("codex_update_settings", "{"));
        assertTrue(callbacks.results.isEmpty());

        assertTrue(handler.handle("codex_update_settings",
                "{\"requestId\":\"r1\",\"permissionMode\":\"plan\",\"settings\":{\"approvalPreset\":\"request\"}}"));
        assertEquals(1, callbacks.results.size());
        JsonObject response = callbacks.results.remove();
        assertEquals("r1", response.get("requestId").getAsString());
        assertEquals("Codex bridge is unavailable", response.get("error").getAsString());
        assertEquals("codex_update_settings", response.get("requestType").getAsString());
        assertEquals(JsonParser.parseString("{\"approvalPreset\":\"request\"}"), response.get("requestedSettings"));
    }

    private void assertUnavailable(String type, String content, String expected) {
        RecordingJs callbacks = new RecordingJs();
        CodexInteractionHandler handler = new CodexInteractionHandler(
                new HandlerContext(null, null, null, null, callbacks));
        assertTrue(handler.handle(type, content));
        assertEquals(1, callbacks.results.size());
        JsonObject response = callbacks.results.remove();
        assertEquals("Codex bridge is unavailable", response.get("error").getAsString());
        assertEquals("codex_update_settings", response.get("requestType").getAsString());
        assertEquals(JsonParser.parseString(expected), response.get("requestedSettings"));
        assertFalse(response.has("requestId"));
    }

    @Test
    public void settingsFailuresAlwaysReachThePageForBothSettingsEntryPoints() throws Exception {
        for (String type : new String[]{"codex_update_settings", "set_codex_approval_preset"}) {
            CodexSDKBridge bridge = new CodexSDKBridge() {
                @Override
                public JsonObject updateCodexSettings(String channel, String cwd, JsonObject settings) {
                    throw new IllegalStateException("fixture configuration failure");
                }
            };
            RecordingJs callbacks = new RecordingJs();
            HandlerContext context = new HandlerContext(null, null, bridge, null, callbacks);
            new CodexInteractionHandler(context).handle(type, "codex_update_settings".equals(type) ? "{\"requestId\":\"settings-1\",\"settings\":{\"approvalPreset\":\"request\"}}" : "request");
            JsonObject response = callbacks.results.poll(5, TimeUnit.SECONDS);
            assertNotNull(type, response);
            assertTrue(type, response.has("error"));
            assertEquals("codex_update_settings", response.get("requestType").getAsString());
            assertTrue(response.get("requestedSettings").isJsonObject());
            if ("codex_update_settings".equals(type)) {
                assertEquals("settings-1", response.get("requestId").getAsString());
                assertFalse(response.getAsJsonObject("requestedSettings").has("requestId"));
            }
        }
    }

    /** A request from the previous chat must not claim the restored chat's wait. */
    @Test
    public void rejectsControlsForAThreadThatIsNoLongerSelected() throws Exception {
        for (String type : new String[]{"codex_compact", "codex_review"}) {
            RecordingBridge bridge = new RecordingBridge();
            RecordingJs callbacks = new RecordingJs();
            ClaudeSession session = new ClaudeSession(null, null, bridge, null);
            session.setProvider("codex");
            session.setSessionInfo("restored-thread", "/workspace");
            session.getState().setError("restored-state");
            HandlerContext context = new HandlerContext(null, null, bridge, null, callbacks);
            context.setSession(session);

            new CodexInteractionHandler(context).handle(type,
                    "{\"requestId\":\"control\",\"threadId\":\"old-thread\"}");

            JsonObject response = callbacks.results.poll(5, TimeUnit.SECONDS);
            assertNotNull(response);
            assertTrue(response.has("error"));
            assertEquals(type, response.get("requestType").getAsString());
            assertEquals("control", response.get("requestId").getAsString());
            assertEquals("old-thread", response.get("threadId").getAsString());
            assertEquals(0, bridge.operations.get());
            assertFalse(session.isBusy());
            assertFalse(session.isLoading());
            assertEquals("restored-state", session.getError());
        }
    }

    /** Both long controls must report rejection without releasing a live send. */
    @Test
    public void keepsAnActiveSendInChargeOfItsWait() throws Exception {
        for (String type : new String[]{"codex_compact", "codex_review"}) {
            RecordingBridge bridge = new RecordingBridge();
            RecordingJs callbacks = new RecordingJs();
            ClaudeSession session = new ClaudeSession(null, null, bridge, null);
            session.setProvider("codex");
            session.setSessionInfo("root", "/workspace");
            session.getState().beginTurn();
            HandlerContext context = new HandlerContext(null, null, bridge, null, callbacks);
            context.setSession(session);

            new CodexInteractionHandler(context).handle(type, "{\"requestId\":\"control\"}");

            JsonObject response = callbacks.results.poll(5, TimeUnit.SECONDS);
            assertNotNull(response);
            assertTrue(response.has("error"));
            assertEquals(type, response.get("requestType").getAsString());
            assertEquals("control", response.get("requestId").getAsString());
            assertEquals("root", response.get("threadId").getAsString());
            assertEquals(0, bridge.operations.get());
            assertTrue(session.isBusy());
            assertTrue(session.isLoading());
        }
    }

    /** Restored chats can still run either control before their first send. */
    @Test
    public void waitsForTheNativeTerminalOnAnIdleSession() throws Exception {
        for (String type : new String[]{"codex_compact", "codex_review"}) {
            RecordingBridge bridge = new RecordingBridge(true);
            RecordingJs callbacks = new RecordingJs();
            ClaudeSession session = new ClaudeSession(null, null, bridge, null);
            session.setProvider("codex");
            session.setSessionInfo("root", "/workspace");
            session.setModel("selected-model");
            session.getState().setSupplierId("codex", "selected-supplier");
            HandlerContext context = new HandlerContext(null, null, bridge, null, callbacks);
            context.setSession(session);

            new CodexInteractionHandler(context).handle(type, "{\"requestId\":\"control\"}");

            assertTrue(bridge.started.await(5, TimeUnit.SECONDS));
            assertEquals("selected-model", bridge.route.model());
            assertEquals("selected-supplier", bridge.route.supplierId());
            assertTrue(session.isBusy());
            assertTrue(session.isLoading());
            bridge.finish();
            assertNotNull(callbacks.results.poll(5, TimeUnit.SECONDS));
            assertFalse(session.isBusy());
            assertFalse(session.isLoading());
        }
    }

    @Test
    public void stoppedControlsAreCancelledButRouteChangesStillReportErrors() throws Exception {
        for (String type : new String[]{"codex_compact", "codex_review"}) {
            for (String change : new String[]{"stop", "model", "supplier", "thread"}) {
                RecordingBridge bridge = new RecordingBridge(true);
                RecordingJs callbacks = new RecordingJs();
                ClaudeSession session = new ClaudeSession(null, null, bridge, null);
                session.setProvider("codex");
                session.setSessionInfo("root", "/workspace");
                session.getState().setChannelId(null);
                HandlerContext context = new HandlerContext(null, null, bridge, null, callbacks);
                context.setSession(session);
                new CodexInteractionHandler(context).handle(type, "{\"requestId\":\"control\"}");
                assertTrue(bridge.started.await(5, TimeUnit.SECONDS));
                switch (change) {
                    case "stop" -> session.interrupt().get(5, TimeUnit.SECONDS);
                    case "thread" -> session.setSessionInfo("different", "/workspace");
                    case "model" -> session.setModel("another-model");
                    case "supplier" -> session.getState().setSupplierId("codex", "other-supplier");
                }
                assertFalse(change, bridge.valid.getAsBoolean());
                bridge.terminal.complete(CodexInteractionPayload.errorResult("Cancelled before dispatch"));
                var response = callbacks.results.poll(5, TimeUnit.SECONDS);
                assertNotNull(response);
                if ("stop".equals(change) || "thread".equals(change)) {
                    assertEquals("interrupted", response.get("outcome").getAsString());
                } else {
                    assertFalse(response.has("outcome"));
                    assertTrue(response.has("error"));
                }
                if ("stop".equals(change)) {
                    assertEquals(SessionExecutionState.Outcome.CANCELLED, session.getState().getExecutionSnapshot().outcome());
                }
                assertFalse(session.isBusy());
            }
        }
    }

    /** A delayed compact terminal cannot unlock a later submission. */
    @Test
    public void leavesANewerSendAloneWhenTheControlFinishes() throws Exception {
        RecordingBridge bridge = new RecordingBridge(true);
        RecordingJs callbacks = new RecordingJs();
        ClaudeSession session = new ClaudeSession(null, null, bridge, null);
        session.setProvider("codex");
        session.setSessionInfo("root", "/workspace");
        HandlerContext context = new HandlerContext(null, null, bridge, null, callbacks);
        context.setSession(session);

        new CodexInteractionHandler(context).handle("codex_compact", "{\"requestId\":\"control\"}");
        assertTrue(bridge.started.await(5, TimeUnit.SECONDS));
        session.getState().beginTurn();
        session.getState().setError("next-send-state");
        bridge.finish();

        assertNotNull(callbacks.results.poll(5, TimeUnit.SECONDS));
        assertTrue(session.isBusy());
        assertTrue(session.isLoading());
        assertEquals("next-send-state", session.getError());
    }

    /** Carries active permission mode through settings updates, native restores and plan execution. */
    @Test
    public void forwardsActivePermissionModeOnSettingsUpdatesAndPlanExecution() throws Exception {
        LinkedBlockingQueue<JsonObject> settingsCalls = new LinkedBlockingQueue<>();
        LinkedBlockingQueue<String> planModes = new LinkedBlockingQueue<>();
        CodexSDKBridge bridge = new CodexSDKBridge() {
            @Override
            public JsonObject updateCodexSettings(String channel, String cwd, JsonObject settings) {
                settingsCalls.add(settings.deepCopy());
                JsonObject ack = new JsonObject();
                ack.addProperty("revision", 1);
                ack.addProperty("applied", false);
                return ack;
            }

            @Override
            public CompletableFuture<JsonObject> executeCodexPlan(
                    String channelId,
                    String cwd,
                    String threadId,
                    String planItemId,
                    String planText,
                    String permissionMode,
                    java.util.function.BooleanSupplier valid) {
                planModes.add(permissionMode == null ? "" : permissionMode);
                JsonObject result = new JsonObject();
                result.addProperty("success", true);
                return CompletableFuture.completedFuture(result);
            }
        };
        RecordingJs callbacks = new RecordingJs();
        ClaudeSession session = new ClaudeSession(null, null, bridge, null);
        session.setProvider("codex");
        session.setSessionInfo("root", "/workspace");
        session.setPermissionMode("default");
        HandlerContext context = new HandlerContext(null, null, bridge, null, callbacks);
        context.setSession(session);
        CodexInteractionHandler handler = new CodexInteractionHandler(context);

        handler.handle("codex_update_settings",
                "{\"requestId\":\"req-1\",\"settings\":{\"collaborationMode\":\"default\",\"approvalPreset\":\"request\",\"sandboxSelection\":\"workspace-write\"}}");
        JsonObject updatedWithoutExplicitMode = settingsCalls.poll(5, TimeUnit.SECONDS);
        assertNotNull(updatedWithoutExplicitMode);
        assertEquals("default", updatedWithoutExplicitMode.get("permissionMode").getAsString());
        assertNotNull(callbacks.results.poll(5, TimeUnit.SECONDS));

        handler.handle("codex_update_settings",
                "{\"requestId\":\"req-2\",\"settings\":{\"collaborationMode\":\"plan\",\"permissionMode\":\"plan\"}}");
        JsonObject updatedWithExplicitMode = settingsCalls.poll(5, TimeUnit.SECONDS);
        assertNotNull(updatedWithExplicitMode);
        assertEquals("plan", updatedWithExplicitMode.get("permissionMode").getAsString());
        assertNotNull(callbacks.results.poll(5, TimeUnit.SECONDS));

        handler.handle("set_codex_sandbox_selection", "{\"selection\":\"workspace-write\",\"source\":\"user\"}");
        JsonObject partialNativeUpdate = settingsCalls.poll(5, TimeUnit.SECONDS);
        assertNotNull(partialNativeUpdate);
        assertEquals("default", partialNativeUpdate.get("permissionMode").getAsString());
        assertEquals("workspace-write", partialNativeUpdate.get("sandboxSelection").getAsString());
        assertEquals("user", partialNativeUpdate.get("sandboxSource").getAsString());
        JsonObject nativeReply = callbacks.results.poll(5, TimeUnit.SECONDS);
        assertNotNull(nativeReply);
        assertEquals("codex_update_settings", nativeReply.get("requestType").getAsString());
        assertFalse(nativeReply.has("requestId"));
        assertEquals(JsonParser.parseString("{\"sandboxSelection\":\"workspace-write\",\"sandboxSource\":\"user\"}"),
                nativeReply.get("requestedSettings"));

        handler.handle("execute_codex_plan",
                "{\"requestId\":\"plan-1\",\"threadId\":\"root\",\"planItemId\":\"plan-item\",\"planText\":\"Create a.txt\"}");
        assertEquals("default", planModes.poll(5, TimeUnit.SECONDS));
        assertNotNull(callbacks.results.poll(5, TimeUnit.SECONDS));

        handler.handle("execute_codex_plan",
                "{\"requestId\":\"plan-2\",\"threadId\":\"root\",\"planItemId\":\"plan-item\",\"planText\":\"Create a.txt\",\"permissionMode\":\"plan\"}");
        assertEquals("plan", planModes.poll(5, TimeUnit.SECONDS));
        assertNotNull(callbacks.results.poll(5, TimeUnit.SECONDS));
    }

    private static final class RecordingBridge extends CodexSDKBridge {
        private final AtomicInteger operations = new AtomicInteger();
        private final CountDownLatch started = new CountDownLatch(1);
        private final CompletableFuture<JsonObject> terminal = new CompletableFuture<>();
        private final boolean deferred;
        private volatile MessageCallback callback;
        private volatile ControlRoute route;
        private volatile java.util.function.BooleanSupplier valid;

        private RecordingBridge() {
            this(false);
        }

        private RecordingBridge(boolean deferred) {
            this.deferred = deferred;
        }

        /** Completes a fixture operation without starting a daemon. */
        @Override
        public CompletableFuture<JsonObject> compactCodex(String channelId, String cwd, String threadId,
                                                          MessageCallback callback, ControlRoute route,
                    java.util.function.BooleanSupplier valid) {
            this.route = route;
            this.valid = valid;
            this.operations.incrementAndGet();
            this.callback = callback;
            this.started.countDown();
            if (!this.deferred) {
                this.finish();
            }
            return this.terminal;
        }

        /** Uses the same terminal for either long control. */
        @Override
        public CompletableFuture<JsonObject> reviewCodex(String channelId, String cwd, String threadId,
                                                         MessageCallback callback, ControlRoute route,
                    java.util.function.BooleanSupplier valid) {
            return this.compactCodex(channelId, cwd, threadId, callback, route, valid);
        }

        private void finish() {
            this.callback.onComplete(new SDKResult());
            JsonObject result = new JsonObject();
            result.addProperty("success", true);
            this.terminal.complete(result);
        }
    }

    private static final class RecordingJs implements HandlerContext.JsCallback {
        private final LinkedBlockingQueue<JsonObject> results = new LinkedBlockingQueue<>();

        /** Captures the page's operation result. */
        @Override
        public void callJavaScript(String functionName, String... args) {
            if ("onCodexInteractionResponse".equals(functionName)) {
                this.results.add(JsonParser.parseString(args[0]).getAsJsonObject());
            }
        }

        /** Keeps fixture payloads readable without a browser. */
        @Override
        public String escapeJs(String value) {
            return value;
        }
    }
}
