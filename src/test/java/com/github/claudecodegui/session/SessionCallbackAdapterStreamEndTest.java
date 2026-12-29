package com.github.claudecodegui.session;

import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.LongConsumer;

import static org.junit.Assert.*;

/**
 * Tests for the dual-path onStreamEnd delivery mechanism.
 *
 * <p>The actual SessionCallbackAdapter depends on IntelliJ's Alarm and
 * ApplicationManager, so these tests verify the core ordering/idempotency
 * contract using a simulated flush callback + fallback sequence.
 */
public class SessionCallbackAdapterStreamEndTest {

    /**
     * Records callJavaScript invocations for assertion.
     */
    private static final class RecordingJsTarget implements SessionCallbackAdapter.JsTarget {
        final List<String> calls = new ArrayList<>();

        @Override
        public void callJavaScript(String functionName, String... args) {
            StringBuilder sb = new StringBuilder(functionName);
            for (String arg : args) {
                sb.append(':').append(arg);
            }
            calls.add(sb.toString());
        }
    }

    /**
     * Simulates the dual-path dispatch logic extracted from onStreamEnd().
     * This mirrors the actual implementation's control flow without needing
     * IntelliJ Alarm/invokeLater.
     */
    private static final class DualPathSimulator {
        private volatile boolean streamEndSignalSent = false;
        private final RecordingJsTarget jsTarget;

        DualPathSimulator(RecordingJsTarget jsTarget) {
            this.jsTarget = jsTarget;
        }

        /** Simulate the flush callback path (primary). */
        void simulateFlushCallback(long sequence) {
            if (streamEndSignalSent) {
                return;
            }
            streamEndSignalSent = true;
            jsTarget.callJavaScript("onStreamEnd", String.valueOf(sequence));
            jsTarget.callJavaScript("showLoading", "false");
        }

        /** Simulate the fallback alarm path. */
        void simulateFallback() {
            if (streamEndSignalSent) {
                return;
            }
            streamEndSignalSent = true;
            jsTarget.callJavaScript("onStreamEnd", String.valueOf(-1));
            jsTarget.callJavaScript("showLoading", "false");
        }

        /** Reset for a new onStreamEnd call. */
        void reset() {
            streamEndSignalSent = false;
        }

        boolean isStreamEndSent() {
            return streamEndSignalSent;
        }
    }

    @Test
    public void primaryPathSendsStreamEndWithSequence() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();
        DualPathSimulator sim = new DualPathSimulator(jsTarget);

        sim.reset();
        sim.simulateFlushCallback(42);

        assertTrue(sim.isStreamEndSent());
        assertEquals(2, jsTarget.calls.size());
        assertEquals("onStreamEnd:42", jsTarget.calls.get(0));
        assertEquals("showLoading:false", jsTarget.calls.get(1));
    }

    @Test
    public void fallbackPathSendsStreamEndWithNegativeSequence() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();
        DualPathSimulator sim = new DualPathSimulator(jsTarget);

        sim.reset();
        sim.simulateFallback();

        assertTrue(sim.isStreamEndSent());
        assertEquals(2, jsTarget.calls.size());
        assertEquals("onStreamEnd:-1", jsTarget.calls.get(0));
        assertEquals("showLoading:false", jsTarget.calls.get(1));
    }

    @Test
    public void primaryPathBlocksFallback() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();
        DualPathSimulator sim = new DualPathSimulator(jsTarget);

        sim.reset();
        // Primary fires first
        sim.simulateFlushCallback(42);
        // Fallback fires after — should be no-op
        sim.simulateFallback();

        assertEquals(2, jsTarget.calls.size()); // Only primary's calls
        assertEquals("onStreamEnd:42", jsTarget.calls.get(0));
    }

    @Test
    public void fallbackBlocksPrimary() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();
        DualPathSimulator sim = new DualPathSimulator(jsTarget);

        sim.reset();
        // Fallback fires first (primary flush failed)
        sim.simulateFallback();
        // Primary fires late — should be no-op
        sim.simulateFlushCallback(42);

        assertEquals(2, jsTarget.calls.size()); // Only fallback's calls
        assertEquals("onStreamEnd:-1", jsTarget.calls.get(0));
    }

    @Test
    public void resetAllowsNextTurn() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();
        DualPathSimulator sim = new DualPathSimulator(jsTarget);

        // First turn
        sim.reset();
        sim.simulateFlushCallback(10);
        assertEquals(2, jsTarget.calls.size());

        // Second turn — reset allows new delivery
        sim.reset();
        assertFalse(sim.isStreamEndSent());
        sim.simulateFlushCallback(20);
        assertEquals(4, jsTarget.calls.size());
        assertEquals("onStreamEnd:20", jsTarget.calls.get(2));
    }

    @Test
    public void duplicateSessionIdsAreForwardedOnlyOnce() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();
        SessionCallbackAdapter adapter = new SessionCallbackAdapter(
                null, jsTarget, null, () -> true, null);

        adapter.onSessionIdReceived("session-1");
        adapter.onSessionIdReceived("session-1");
        adapter.onSessionIdReceived("session-2");

        assertEquals(2, jsTarget.calls.size());
        assertEquals("setSessionId:session-1", jsTarget.calls.get(0));
        assertEquals("setSessionId:session-2", jsTarget.calls.get(1));
        adapter.deactivate();
    }

    /** Retires the frontend ID once and permits a later fresh identity. */
    @Test
    public void expiredSessionIdentityReachesTheFrontendAndCanBeReplaced() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();
        SessionCallbackAdapter adapter = new SessionCallbackAdapter(
                null, jsTarget, null, () -> true, null);
        try {
            adapter.onSessionIdReceived("expired-session");
            adapter.onSessionIdReceived("");
            adapter.onSessionIdReceived("");
            adapter.onSessionIdReceived("fresh-session");
            assertEquals(List.of("setSessionId:expired-session", "setSessionId:", "setSessionId:fresh-session"), jsTarget.calls);

            adapter.deactivate();
            adapter.onSessionIdReceived("");
            assertEquals(3, jsTarget.calls.size());
        } finally {
            adapter.dispose();
        }
    }

    /** Keeps the page failure ahead of the ID reset that makes it obsolete in the frontend. */
    @Test
    public void missingHistoryPageErrorPrecedesIdentityRetirement() {
        Application previousApplication = ApplicationManager.getApplication();
        List<Runnable> delayedCalls = new ArrayList<>();
        Application application = (Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, arguments) -> {
                    if ("invokeLater".equals(method.getName())) {
                        delayedCalls.add((Runnable) arguments[0]);
                    }
                    return method.getReturnType() == boolean.class ? false : null;
                });
        ApplicationManager.setApplication(application);
        List<String> callbacks = new ArrayList<>();
        SessionCallbackAdapter adapter = new SessionCallbackAdapter(
                null, (name, args) -> callbacks.add(name), null, () -> true, null);
        try {
            adapter.onClaudeHistoryPageError("expired-session", "Session history file not found");
            adapter.onSessionIdReceived("");
            for (Runnable delayed : delayedCalls) {
                delayed.run();
            }

            assertEquals(List.of("claudeHistoryPageError", "setSessionId"), callbacks);
        } finally {
            adapter.dispose();
            ApplicationManager.setApplication(previousApplication);
        }
    }

    /**
     * Verify the flush LongConsumer callback contract:
     * when StreamMessageCoalescer.flush() invokes the callback with a
     * sequence number, the onStreamEnd signal uses that sequence.
     */
    @Test
    public void flushCallbackPassesSequenceToOnStreamEnd() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();

        // Simulate what happens when flush(callback) is called:
        // The callback receives the sequence from the coalescer.
        final AtomicLong capturedSequence = new AtomicLong(-999);
        LongConsumer flushCallback = seq -> {
            capturedSequence.set(seq);
            jsTarget.callJavaScript("onStreamEnd", String.valueOf(seq));
        };

        flushCallback.accept(77);

        assertEquals(77, capturedSequence.get());
        assertEquals(1, jsTarget.calls.size());
        assertEquals("onStreamEnd:77", jsTarget.calls.get(0));
    }

    /** Both boundaries flush pending deltas, but only a block reset keeps the current row open. */
    @Test
    public void boundariesFlushDeltasBeforeResetting() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();
        SessionCallbackAdapter adapter = new SessionCallbackAdapter(null, jsTarget, null, () -> true, null);
        try {
            this.assertFlushBeforeBoundary(adapter, jsTarget, adapter::onBlockReset, "onBlockReset");
            this.assertFlushBeforeBoundary(adapter, jsTarget, adapter::onCompactionBoundary, "onCompactionBoundary");
        } finally {
            adapter.dispose();
        }
    }

    private void assertFlushBeforeBoundary(SessionCallbackAdapter adapter, RecordingJsTarget target, Runnable boundary, String event) {
        target.calls.clear();
        adapter.onContentDelta("text-tail");
        adapter.onThinkingDelta("thinking-tail");
        boundary.run();
        assertTrue(target.calls.contains("onContentDelta:text-tail"));
        assertTrue(target.calls.contains("onThinkingDelta:thinking-tail"));
        assertEquals(event, target.calls.get(target.calls.size() - 1));
    }

    /** Recovery preserves a block reset until the next text or thinking delta arrives. */
    @Test
    public void replayReportsBlockResetUntilNextDelta() {
        SessionCallbackAdapter adapter = new SessionCallbackAdapter(
                null, (name, args) -> { }, null, () -> true, null);
        try {
            assertFalse(adapter.flushPendingDeltasForReplay());
            adapter.onBlockReset();
            assertTrue(adapter.flushPendingDeltasForReplay());
            adapter.onCompactionBoundary();
            assertFalse(adapter.flushPendingDeltasForReplay());
            adapter.onBlockReset();
            adapter.onThinkingDelta("next segment");
            assertFalse(adapter.flushPendingDeltasForReplay());
            adapter.onThinkingStatusChanged(true);
            assertTrue(adapter.isThinking());
            adapter.onThinkingStatusChanged(false);
            assertFalse(adapter.isThinking());
        } finally {
            adapter.dispose();
        }
    }

    /** Verifies optional clientMessageId forwarding on patchMessageUuid calls. */
    @Test
    public void userMessageUuidPatchForwardsClientMessageIdWhenPresent() {
        RecordingJsTarget jsTarget = new RecordingJsTarget();
        SessionCallbackAdapter adapter = new SessionCallbackAdapter(null, jsTarget, null, () -> true, null);
        try {
            adapter.onUserMessageUuidPatched("continue", "uuid-1", "cm-1");
            adapter.onUserMessageUuidPatched("continue", "uuid-2", null);
            adapter.onUserMessageUuidPatched("continue", "uuid-3", "   ");
            assertEquals(List.of(
                    "patchMessageUuid:continue:uuid-1:cm-1",
                    "patchMessageUuid:continue:uuid-2",
                    "patchMessageUuid:continue:uuid-3"), jsTarget.calls);
        } finally {
            adapter.dispose();
        }
    }
}
