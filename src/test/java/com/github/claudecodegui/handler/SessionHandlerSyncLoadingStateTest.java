package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

/**
 * Verifies that loading replies and interrupt cleanup reflect the current turn.
 */
public class SessionHandlerSyncLoadingStateTest {

    /** An idle session answers false so the webview can release a stuck queue. */
    @Test
    public void reportsIdleSession() {
        RecordingJsCallback js = new RecordingJsCallback();
        HandlerContext context = new HandlerContext(null, null, null, null, js);
        context.setSession(new ClaudeSession(null, null, null, null));

        assertTrue(new SessionHandler(context).handle("sync_loading_state", ""));
        assertEquals(List.of("showLoading:false"), js.calls);
    }

    /** A turn that is still running keeps the webview loading. */
    @Test
    public void reportsRunningTurn() {
        RecordingJsCallback js = new RecordingJsCallback();
        HandlerContext context = new HandlerContext(null, null, null, null, js);
        ClaudeSession session = new ClaudeSession(null, null, null, null);
        session.getState().beginTurn();
        context.setSession(session);

        assertTrue(new SessionHandler(context).handle("sync_loading_state", ""));
        assertEquals(List.of("showLoading:true"), js.calls);
    }

    @Test
    public void neverReportsIdleDuringHandoffFromPendingSendToLiveTurn() throws Exception {
        RecordingJsCallback js = new RecordingJsCallback();
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            @Override public String getCachedNodeVersion() { return "v22.24.0"; }
        };
        HandlerContext context = new HandlerContext(null, bridge, null, null, js);
        SessionSendPreflight preflight = new SessionSendPreflight(context);
        CompletableFuture<Void> release = new CompletableFuture<>();
        AtomicReference<CompletableFuture<Void>> worker = new AtomicReference<>();
        ClaudeSession session = new ClaudeSession(null, null, null, null) {
            @Override
            public boolean isLoading() {
                // A session-first read would see the old idle state, then let
                // the real worker start its turn and drop the pending count.
                boolean sampled = super.isLoading();
                release.complete(null);
                worker.get().orTimeout(5, TimeUnit.SECONDS).join();
                return sampled;
            }
        };
        context.setSession(session);
        worker.set(preflight.run(preflight.capture(), "handoff", () -> "/project", cwd -> {
            release.join();
            session.getState().beginTurn();
        }));
        try {
            preflight.syncLoadingState();
            assertEquals(List.of("showLoading:true"), js.calls);
        } finally {
            release.complete(null);
            worker.get().get(5, TimeUnit.SECONDS);
        }

        SessionHandler handler = new SessionHandler(context);
        assertTrue(handler.handle("sync_loading_state", ""));
        session.getState().setLoading(false);
        assertTrue(handler.handle("sync_loading_state", ""));
        assertEquals(List.of("showLoading:true", "onSendPreflightResult:handoff,accepted", "showLoading:true", "showLoading:false"), js.calls);
    }

    /** Without a session there is no state to report. */
    @Test
    public void staysSilentWithoutSession() {
        RecordingJsCallback js = new RecordingJsCallback();
        HandlerContext context = new HandlerContext(null, null, null, null, js);

        assertTrue(new SessionHandler(context).handle("sync_loading_state", ""));
        assertEquals(List.of(), js.calls);
    }

    /** A late interrupt reply cannot finish the turn that followed a background reply. */
    @Test
    public void lateInterruptCleanupDoesNotEndTheNextTurn() {
        Application previous = ApplicationManager.getApplication();
        List<Runnable> pending = new ArrayList<>();
        ApplicationManager.setApplication((Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeLater".equals(method.getName()) && args[0] instanceof Runnable task) {
                        pending.add(task);
                    }
                    return method.getReturnType() == boolean.class ? false : null;
                }));
        try {
            RecordingJsCallback js = new RecordingJsCallback();
            HandlerContext context = new HandlerContext(null, null, null, null, js);
            ClaudeSession session = new ClaudeSession(null, null, null, null) {
                /** Resolves immediately while the UI delivery is still pending. */
                @Override
                public CompletableFuture<Void> interrupt() {
                    return CompletableFuture.completedFuture(null);
                }
            };
            context.setSession(session);

            assertTrue(new SessionHandler(context).handle("interrupt_session", ""));
            assertEquals(1, pending.size());
            session.getState().beginTurn();
            pending.get(0).run();

            assertEquals(List.of(), js.calls);
        } finally {
            ApplicationManager.setApplication(previous);
        }
    }

    /** agy has already cancelled the request, so Stop must close its dialog. */
    @Test
    public void geminiStopClosesCancelledPermissionDialogs() {
        assertEquals(1, permissionDialogClearsOnStop("gemini"));
    }

    /** Other providers keep their dialogs on Stop. */
    @Test
    public void claudeStopKeepsPermissionDialogs() {
        assertEquals(0, permissionDialogClearsOnStop("claude"));
    }

    private static int permissionDialogClearsOnStop(String provider) {
        Application previous = ApplicationManager.getApplication();
        ApplicationManager.setApplication((Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeLater".equals(method.getName()) && args[0] instanceof Runnable task) {
                        task.run();
                    }
                    return method.getReturnType() == boolean.class ? false : null;
                }));
        try {
            HandlerContext context = new HandlerContext(null, null, null, null, new RecordingJsCallback());
            ClaudeSession session = new ClaudeSession(null, null, null, null) {
                @Override
                public CompletableFuture<Void> interrupt() {
                    return CompletableFuture.completedFuture(null);
                }
            };
            session.setProvider(provider);
            context.setSession(session);
            AtomicInteger clears = new AtomicInteger();

            assertTrue(new SessionHandler(context, clears::incrementAndGet).handle("interrupt_session", ""));
            return clears.get();
        } finally {
            ApplicationManager.setApplication(previous);
        }
    }

    /** Records JavaScript calls as "function:arg1,arg2". */
    private static final class RecordingJsCallback implements HandlerContext.JsCallback {
        private final List<String> calls = new ArrayList<>();

        @Override
        public void callJavaScript(String functionName, String... args) {
            calls.add(functionName + ":" + String.join(",", args));
        }

        @Override
        public String escapeJs(String str) {
            return str;
        }
    }
}
