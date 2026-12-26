package com.github.claudecodegui.ui;

import com.github.claudecodegui.bridge.EnvironmentConfigurator;
import com.github.claudecodegui.handler.PermissionHandler;
import com.github.claudecodegui.handler.SettingsHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.ClaudeContextWindowOverrideProvider;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.common.BaseSDKBridge;
import com.github.claudecodegui.provider.grok.GrokSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.session.SessionLifecycleManager;
import com.github.claudecodegui.session.StreamMessageCoalescer;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import javax.swing.JPanel;
import java.io.IOException;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

/**
 * Unit tests for WebView recovery state serialization, context-limit compatibility,
 * and frontend-ready state ownership in {@link ChatWindowDelegate}.
 */
public class ChatWindowDelegateTest {

    /** Unsupported provider locking must not abort the tool-window startup repair. */
    @Test
    public void startupContinuesWhenProviderRepairCannotLockTheFilesystem() {
        java.util.concurrent.atomic.AtomicBoolean attempted = new java.util.concurrent.atomic.AtomicBoolean();
        CodemossSettingsService settings = new CodemossSettingsService() {
            @Override
            public boolean repairActiveProviderToClaudeSettings() throws IOException {
                attempted.set(true);
                throw new IOException("The filesystem provider does not support file locking; no changes were written",
                        new kotlin.NotImplementedError("Not yet implemented"));
            }
        };
        ChatWindowDelegate.DelegateHost host = (ChatWindowDelegate.DelegateHost) Proxy.newProxyInstance(
                ChatWindowDelegate.DelegateHost.class.getClassLoader(),
                new Class<?>[]{ChatWindowDelegate.DelegateHost.class},
                (proxy, method, args) -> {
                    if ("getSettingsService".equals(method.getName())) {
                        return settings;
                    }
                    throw new AssertionError("Unexpected startup interaction: " + method.getName());
                });
        new ChatWindowDelegate(host).syncActiveProvider();
        assertTrue("Startup must attempt repair and handle the lock failure", attempted.get());
    }

    /** Reconnect must repair a missed terminal without replacing the user's input document. */
    @Test
    public void remoteResumeReplaysStateAndFinishesAnAlreadyCompletedTurn() {
        List<String> calls = new ArrayList<>();
        ChatWindowDelegate delegate = createFrontendReadyDelegate(false, true, calls);

        delegate.handleRemoteTransportResumed();

        assertBackendTabStateAppliedOnceBeforeReplay(calls);
        assertTrue(calls.contains("onStreamEnd"));
        assertTrue(calls.indexOf("onStreamEnd") < calls.indexOf("showLoading:false"));
        assertTrue(calls.contains("window.onTabActivated"));
        assertFalse(calls.contains("setFrontendReady"));
    }

    /** Reconciliation must preserve a turn that is still streaming on the backend. */
    @Test
    public void remoteResumeRestoresAnActiveStreamWithoutEndingIt() {
        List<String> calls = new ArrayList<>();
        ChatWindowDelegate delegate = createFrontendReadyDelegate(false, true, calls, true, true);

        delegate.handleRemoteTransportResumed();

        assertTrue(calls.contains("onStreamStart"));
        assertTrue(calls.contains("showThinkingStatus:true"));
        assertFalse(calls.contains("onStreamEnd"));
    }

    /** The replay boundary follows the flushed deltas and carries the new snapshot sequence. */
    @Test
    public void replayFlushesPendingStreamingDeltasBeforeStreamStart() {
        List<String> calls = new ArrayList<>();
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            @Override
            public void replayFollowUpActivity(String sessionId, String runtimeSessionEpoch, Consumer<Boolean> enqueue) {
                // Follow-up activity is independent of the transcript replay boundary.
            }
        };
        ChatWindowDelegate delegate = createFrontendReadyDelegate(true, false, calls, true, true, bridge);

        delegate.handleFrontendReady();

        int flushIndex = calls.indexOf("flushPendingStreamingDeltasForReplay");
        int streamStartIndex = calls.indexOf("onStreamStart");
        assertTrue(flushIndex >= 0);
        assertTrue(streamStartIndex > flushIndex);
    }

    /** Each replacement must reattach the original session and stream without ending the turn. */
    @Test
    public void repeatedSurfaceRecoveriesReplayTheSameLiveTurn() {
        List<String> calls = new ArrayList<>();
        List<String> epochs = new ArrayList<>();
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            @Override
            public void replayFollowUpActivity(String sessionId, String runtimeSessionEpoch, Consumer<Boolean> enqueue) {
                assertEquals("running-follow-up", sessionId);
                epochs.add(runtimeSessionEpoch);
            }
        };
        ChatWindowDelegate delegate = createFrontendReadyDelegate(true, false, calls, true, true, bridge);
        for (int attempt = 0; attempt < 3; attempt++) {
            calls.clear();
            // The host checks the replay marker, original stream ID and text on each stream start.
            delegate.handleFrontendReady();
            assertEquals(1, Collections.frequency(calls, "setSessionId"));
            assertEquals(1, Collections.frequency(calls, "onStreamStart"));
            assertTrue(calls.contains("showLoading:true"));
            assertFalse(calls.contains("onStreamEnd"));
            assertFalse(calls.contains("showLoading:false"));
        }
        assertEquals(3, epochs.size());
        assertEquals(1, epochs.stream().distinct().count());
    }

    /** A reloaded page keeps the stop control even when the turn's loading flag already cleared. */
    @Test
    public void replayKeepsLoadingAssertedWhileAStreamIsStillActive() {
        List<String> calls = new ArrayList<>();
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            @Override
            public void replayFollowUpActivity(String sessionId, String runtimeSessionEpoch, Consumer<Boolean> enqueue) {
                // Follow-up activity is independent of the transcript replay boundary.
            }
        };
        // streaming=true with loading=false reproduces a turn whose loading was cleared early.
        ChatWindowDelegate delegate = createFrontendReadyDelegate(true, false, calls, true, false, bridge);

        delegate.handleFrontendReady();

        List<String> loadingCalls = calls.stream()
                .filter(call -> call.startsWith("showLoading:"))
                .toList();
        assertFalse(loadingCalls.isEmpty());
        assertEquals("showLoading:true", loadingCalls.get(loadingCalls.size() - 1));
    }

    /** A replay without an active stream publishes the authoritative loading state. */
    @Test
    public void replayResetsLoadingWhenTheTurnIsSettled() {
        List<String> calls = new ArrayList<>();
        ChatWindowDelegate delegate = createFrontendReadyDelegate(true, false, calls, false, false);

        delegate.handleFrontendReady();

        assertTrue(calls.contains("showThinkingStatus:false"));
        assertTrue(calls.contains("showLoading:false"));
        assertTrue(calls.indexOf("showThinkingStatus:false") < calls.indexOf("showLoading:false"));
    }

    /** A pending SDK start is loading even before the first streaming event arrives. */
    @Test
    public void remoteResumeDoesNotEndATurnWaitingForItsFirstToken() {
        List<String> calls = new ArrayList<>();
        createFrontendReadyDelegate(false, true, calls, false, true).handleRemoteTransportResumed();
        assertFalse(calls.contains("onStreamEnd"));
    }

    /** An unready page is restored by frontend_ready, not by an old transport heartbeat. */
    @Test
    public void remoteResumeDoesNotPublishIntoAnUnreadyPage() {
        List<String> calls = new ArrayList<>();
        createFrontendReadyDelegate(false, false, calls).handleRemoteTransportResumed();
        assertTrue(calls.isEmpty());
    }

    /** Recovery replays native activity after publishing the owning session's ID. */
    @Test
    public void recoveredPageReplaysFollowUpForTheBoundClaudeSession() {
        List<String> calls = new ArrayList<>();
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            /** Supplies the same active state a still-running daemon would return. */
            @Override
            public void replayFollowUpActivity(String sessionId, String runtimeSessionEpoch, Consumer<Boolean> enqueue) {
                assertEquals("running-follow-up", sessionId);
                assertFalse(runtimeSessionEpoch.isBlank());
                enqueue.accept(true);
            }
        };

        createFrontendReadyDelegate(true, false, calls, false, false, bridge).handleFrontendReady();

        assertTrue(calls.contains("setSessionId"));
        assertTrue(calls.indexOf("onClaudeFollowUpActivity:true") > calls.indexOf("setSessionId"));
    }

    /** Verifies that recovery serializes the complete authoritative Session selection state. */
    @Test
    public void recoverySnapshotPreservesNativeWorkflowEnableAndDisable() {
        for (boolean enabled : new boolean[]{true, false}) {
            JsonObject state = JsonParser.parseString(ChatWindowDelegate.buildBackendTabStateJson(
                    "claude", "claude-sonnet-5", "default", "high", null, enabled, null)).getAsJsonObject();
            assertEquals(enabled, state.get("claudeUltracode").getAsBoolean());
            assertEquals("high", state.get("reasoningEffort").getAsString());
        }
    }

    @Test
    public void recoverySnapshotPreservesGeminiSandboxEnableAndDisable() {
        for (boolean enabled : new boolean[]{true, false}) {
            JsonObject state = JsonParser.parseString(ChatWindowDelegate.buildBackendTabStateJson(
                    "gemini", "auto", "plan", null, null, false, enabled)).getAsJsonObject();
            assertEquals(enabled, state.get("geminiSandbox").getAsBoolean());
        }
    }

    @Test
    public void buildsAuthoritativeBackendTabState() {
        String json = ChatWindowDelegate.buildBackendTabStateJson(
                "codex",
                "gpt-5.6-sol",
                "bypassPermissions",
                "high",
                "fast"
        );

        JsonObject state = JsonParser.parseString(json).getAsJsonObject();
        assertEquals("codex", state.get("provider").getAsString());
        assertEquals("gpt-5.6-sol", state.get("model").getAsString());
        assertEquals("bypassPermissions", state.get("permissionMode").getAsString());
        assertEquals("high", state.get("reasoningEffort").getAsString());
        assertEquals("fast", state.get("codexFastMode").getAsString());
        assertFalse(state.has("geminiSandbox"));
    }

    /** Recovery uses the same provider resolvers as a live turn, e.g. the window OMP declared. */
    @Test
    public void resolvesOmpRecoveryLimitFromTheDeclaredModelWindow() {
        com.github.claudecodegui.provider.omp.OmpContextWindows.update(JsonParser.parseString(
                "{\"success\":true,\"models\":[{\"id\":\"vendor/recovery-model\",\"contextWindow\":123456}]}")
                .getAsJsonObject());
        assertEquals(123_456, ChatWindowDelegate.resolveModelContextLimitForRecovery(
                "omp", "vendor/recovery-model", null, null, null));
    }

    /** Verifies that recovery preserves v0.5's provider-aware Codex context-window lookup. */
    @Test
    public void resolvesCodexRecoveryLimitThroughExistingProviderConfiguration() {
        int limit = ChatWindowDelegate.resolveModelContextLimitForRecovery(
                "codex",
                "gpt-5.6-sol",
                null,
                null,
                null
        );

        assertEquals(SettingsHandler.getModelContextLimit("codex", "gpt-5.6-sol"), limit);
    }

    /**
     * CLAUDE_CODE_MAX_CONTEXT_TOKENS is a Claude-only override. Recovery for other
     * providers (here Grok) must keep the static model table.
     */
    @Test
    public void nonClaudeRecoveryLimitIgnoresClaudeContextOverride() throws Exception {
        Path settings = Files.createTempFile("claude-settings", ".json");
        Files.writeString(settings, """
                {
                  "env": {
                    "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "128000"
                  }
                }
                """);
        ClaudeContextWindowOverrideProvider.setInstanceForTests(
                ClaudeContextWindowOverrideProvider.createForTests(settings)
        );

        try {
            int limit = ChatWindowDelegate.resolveModelContextLimitForRecovery(
                    "grok",
                    "grok-build",
                    null,
                    null,
                    null
            );

            assertEquals(500_000, limit);
        } finally {
            ClaudeContextWindowOverrideProvider.setInstanceForTests(null);
        }
    }

    /**
     * Gemini recovery must use the provider-scoped resolver. The model-only lookup
     * no longer treats a {@code gemini-*} id as 1M.
     */
    @Test
    public void geminiRecoveryLimitKeepsPrefixOnlyForGeminiProvider() throws Exception {
        Path settings = Files.createTempFile("claude-recovery", ".json");
        Files.writeString(settings, "{\"env\":{\"CLAUDE_CODE_MAX_CONTEXT_TOKENS\":\"\"}}");
        ClaudeContextWindowOverrideProvider.setInstanceForTests(ClaudeContextWindowOverrideProvider.createForTests(settings));
        try {
            assertEquals(1_000_000, ChatWindowDelegate.resolveModelContextLimitForRecovery(
                    "gemini", "gemini-2.5-pro", null, null, null));
            assertEquals(200_000, ChatWindowDelegate.resolveModelContextLimitForRecovery(
                    "claude", "gemini-2.5-pro", null, null, null));
        } finally {
            ClaudeContextWindowOverrideProvider.setInstanceForTests(null);
            Files.deleteIfExists(settings);
        }
    }

    /**
     * Verifies that initial load and pre-ready startup retry keep frontend ownership and do not
     * receive the Java-authoritative runtime recovery snapshot.
     */
    @Test
    public void frontendReadyDoesNotApplyBackendTabStateOutsideRuntimeRecovery() {
        List<String> javaScriptCalls = new ArrayList<>();
        ChatWindowDelegate delegate = createFrontendReadyDelegate(false, false, javaScriptCalls);

        delegate.handleFrontendReady();

        assertFalse(javaScriptCalls.contains("window.applyBackendTabState"));
        assertTrue(javaScriptCalls.contains("showLoading:false"));
    }

    /**
     * Verifies that runtime recovery applies exactly one Java-authoritative tab snapshot before
     * replaying the current transcript state to the reconstructed frontend.
     */
    @Test
    public void frontendReadyAppliesBackendTabStateOnlyDuringRuntimeRecovery() {
        List<String> javaScriptCalls = new ArrayList<>();
        ChatWindowDelegate delegate = createFrontendReadyDelegate(true, false, javaScriptCalls);

        delegate.handleFrontendReady();

        assertBackendTabStateAppliedOnceBeforeReplay(javaScriptCalls);
    }

    /**
     * Verifies that a frontend_ready arriving while Java still holds the ready flag is treated as
     * runtime recovery. The webview sends the signal once per document, so a repeat means remote
     * JCEF replaced the page without a load Java observed, and the replacement booted from the
     * tab's original HTML snapshot rather than the current Session selection.
     */
    @Test
    public void frontendReadyFromReplacedPageAppliesBackendTabState() {
        List<String> javaScriptCalls = new ArrayList<>();
        ChatWindowDelegate delegate = createFrontendReadyDelegate(false, true, javaScriptCalls);

        delegate.handleFrontendReady();

        assertBackendTabStateAppliedOnceBeforeReplay(javaScriptCalls);
    }

    private static void assertBackendTabStateAppliedOnceBeforeReplay(List<String> javaScriptCalls) {
        int snapshotIndex = javaScriptCalls.indexOf("window.applyBackendTabState");
        int replayIndex = javaScriptCalls.indexOf("showLoading:false");
        assertEquals(1, Collections.frequency(javaScriptCalls, "window.applyBackendTabState"));
        assertTrue(snapshotIndex >= 0);
        assertTrue(replayIndex >= 0);
        assertTrue(snapshotIndex < replayIndex);
    }

    /**
     * Grok's daemon copies CLAUDE_SESSION_ID once, at launch, from this bridge.
     * PermissionService only watches ask-user-question files under the same key.
     */
    @Test
    public void applySessionIdPublishesRoutingKeyIntoGrokPermissionEnv() throws Exception {
        GrokSDKBridge aligned = new GrokSDKBridge();
        GrokSDKBridge untouched = new GrokSDKBridge();
        ChatWindowDelegate delegate = new ChatWindowDelegate(grokHost(aligned));
        String routingKey = "4059a713-e5b9-4c83-858e-aadacc8cd6ca";

        invokeApplySessionId(delegate, routingKey);

        Map<String, String> alignedEnv = permissionEnv(aligned);
        Map<String, String> untouchedEnv = permissionEnv(untouched);
        assertEquals(routingKey, aligned.getSessionId());
        assertEquals(routingKey, alignedEnv.get("CLAUDE_SESSION_ID"));
        assertNotEquals(routingKey, untouchedEnv.get("CLAUDE_SESSION_ID"));
    }

    /** A window that has not created a Grok bridge must still accept the routing key. */
    @Test
    public void applySessionIdSkipsAMissingGrokBridge() throws Exception {
        ChatWindowDelegate delegate = new ChatWindowDelegate(grokHost(null));
        invokeApplySessionId(delegate, "4059a713-e5b9-4c83-858e-aadacc8cd6ca");
    }

    /**
     * Creates a behavior-level delegate with minimal safe lifecycle collaborators and records
     * every Java-to-frontend function invocation in call order.
     */
    private static ChatWindowDelegate createFrontendReadyDelegate(
            boolean runtimeRecovery,
            boolean frontendAlreadyReady,
            List<String> javaScriptCalls
    ) {
        return createFrontendReadyDelegate(runtimeRecovery, frontendAlreadyReady, javaScriptCalls, false, false);
    }

    private static ChatWindowDelegate createFrontendReadyDelegate(
            boolean runtimeRecovery,
            boolean frontendAlreadyReady,
            List<String> javaScriptCalls,
            boolean streaming,
            boolean loading
    ) {
        return createFrontendReadyDelegate(runtimeRecovery, frontendAlreadyReady, javaScriptCalls, streaming, loading, null);
    }

    private static ChatWindowDelegate createFrontendReadyDelegate(
            boolean runtimeRecovery,
            boolean frontendAlreadyReady,
            List<String> javaScriptCalls,
            boolean streaming,
            boolean loading,
            ClaudeSDKBridge claudeBridge
    ) {
        ClaudeSession session = new ClaudeSession(null, null, null, null);
        if (claudeBridge == null) {
            session.setProvider("codex");
            session.setModel("gpt-5.6-sol");
        } else {
            session.setProvider("claude");
            session.getState().setSessionId("running-follow-up");
        }
        session.getState().setLoading(loading);
        if (streaming) {
            session.getState().addMessage(new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "A🧩"));
        }

        WebviewWatchdog watchdog = new WebviewWatchdog(
                new JPanel(),
                () -> null,
                () -> { },
                () -> { },
                () -> false,
                () -> false,
                () -> true
        );
        SessionLifecycleManager lifecycleManager = new SessionLifecycleManager(null) {
            @Override
            public void sendCurrentPermissionMode() {
                // Permission-mode delivery is independent of the recovery snapshot gate.
            }

            @Override
            public void sendCurrentOmpApprovalMode() {
                // Delivered like the permission mode, outside the recovery snapshot gate.
            }
        };
        StreamMessageCoalescer.JsCallbackTarget coalescerTarget =
                (StreamMessageCoalescer.JsCallbackTarget) Proxy.newProxyInstance(
                        StreamMessageCoalescer.JsCallbackTarget.class.getClassLoader(),
                        new Class<?>[]{StreamMessageCoalescer.JsCallbackTarget.class},
                        (proxy, method, args) -> {
                            if ("callJavaScript".equals(method.getName())
                                    || "isAvailable".equals(method.getName())) {
                                return true;
                            }
                            return defaultValue(method.getReturnType());
                        }
                );
        StreamMessageCoalescer coalescer = new StreamMessageCoalescer(coalescerTarget);
        long streamId = streaming ? coalescer.onStreamStart() : 0;
        // handleFrontendReady replays pending dialogs through the host's permission
        // handler, so the double needs a real (empty) one rather than a null.
        PermissionHandler permissionHandler = new PermissionHandler(new HandlerContext(
                null,
                null,
                null,
                null,
                (HandlerContext.JsCallback) Proxy.newProxyInstance(
                        HandlerContext.JsCallback.class.getClassLoader(),
                        new Class<?>[]{HandlerContext.JsCallback.class},
                        (proxy, method, args) -> defaultValue(method.getReturnType())
                )
        ));

        ChatWindowDelegate.DelegateHost host =
                (ChatWindowDelegate.DelegateHost) Proxy.newProxyInstance(
                        ChatWindowDelegate.DelegateHost.class.getClassLoader(),
                        new Class<?>[]{ChatWindowDelegate.DelegateHost.class},
                        (proxy, method, args) -> {
                            switch (method.getName()) {
                                case "getSession":
                                    return session;
                                case "getClaudeSDKBridge":
                                    return claudeBridge;
                                case "getWebviewWatchdog":
                                    return watchdog;
                                case "getSessionLifecycleManager":
                                    return lifecycleManager;
                                case "getStreamCoalescer":
                                    return coalescer;
                                case "getPermissionHandler":
                                    return permissionHandler;
                                case "isRuntimeRecoveryPage":
                                    return runtimeRecovery;
                                case "isFrontendReady":
                                    return frontendAlreadyReady;
                                case "setFrontendReady":
                                    javaScriptCalls.add("setFrontendReady");
                                    return null;
                                case "callJavaScript":
                                    String function = (String) args[0];
                                    String[] jsArgs = (String[]) args[1];
                                    if ("onStreamStart".equals(function)) {
                                        assertEquals("replay", jsArgs[0]);
                                        assertTrue(Long.parseLong(jsArgs[2]) > 0);
                                        assertEquals(String.valueOf(streamId), jsArgs[3]);
                                        if ("claude".equals(session.getProvider())) {
                                            assertTrue(jsArgs[1].contains("boundaries"));
                                            assertTrue(jsArgs[1].contains("A🧩"));
                                        } else {
                                            assertEquals("", jsArgs[1]);
                                        }
                                    }
                                    javaScriptCalls.add("onClaudeFollowUpActivity".equals(function)
                                            ? function + ":" + jsArgs[1]
                                            : ("showLoading".equals(function) || "showThinkingStatus".equals(function))
                                                    ? function + ":" + jsArgs[0] : function);
                                    return null;
                                case "flushPendingStreamingDeltasForReplay":
                                    javaScriptCalls.add("flushPendingStreamingDeltasForReplay");
                                    return false;
                                case "isStreamingThinking":
                                    return streaming;
                                default:
                                    return defaultValue(method.getReturnType());
                            }
                        }
                );
        return new ChatWindowDelegate(host);
    }

    private static ChatWindowDelegate.DelegateHost grokHost(GrokSDKBridge grokSDKBridge) {
        return (ChatWindowDelegate.DelegateHost) Proxy.newProxyInstance(
                ChatWindowDelegate.DelegateHost.class.getClassLoader(),
                new Class<?>[]{ChatWindowDelegate.DelegateHost.class},
                (proxy, method, args) -> {
                    if ("getGrokSDKBridge".equals(method.getName())) {
                        return grokSDKBridge;
                    }
                    if ("getCliBridges".equals(method.getName())) {
                        return Map.of();
                    }
                    return defaultValue(method.getReturnType());
                }
        );
    }

    private static void invokeApplySessionId(ChatWindowDelegate delegate, String routingKey) throws Exception {
        Method apply = ChatWindowDelegate.class.getDeclaredMethod("applySessionIdToBridges", String.class);
        apply.setAccessible(true);
        apply.invoke(delegate, routingKey);
    }

    /** Permission block written into the daemon environment before process start. */
    private static Map<String, String> permissionEnv(GrokSDKBridge bridge) throws Exception {
        Field field = BaseSDKBridge.class.getDeclaredField("envConfigurator");
        field.setAccessible(true);
        EnvironmentConfigurator configurator = (EnvironmentConfigurator) field.get(bridge);
        Map<String, String> env = new HashMap<>();
        configurator.configurePermissionEnv(env);
        return env;
    }

    /** Returns the JVM default value for an unneeded method on a dynamic test collaborator. */
    private static Object defaultValue(Class<?> returnType) {
        if (!returnType.isPrimitive()) {
            return null;
        }
        if (returnType == boolean.class) {
            return false;
        }
        if (returnType == char.class) {
            return '\0';
        }
        if (returnType == byte.class) {
            return (byte) 0;
        }
        if (returnType == short.class) {
            return (short) 0;
        }
        if (returnType == int.class) {
            return 0;
        }
        if (returnType == long.class) {
            return 0L;
        }
        if (returnType == float.class) {
            return 0F;
        }
        if (returnType == double.class) {
            return 0D;
        }
        return null;
    }
}
