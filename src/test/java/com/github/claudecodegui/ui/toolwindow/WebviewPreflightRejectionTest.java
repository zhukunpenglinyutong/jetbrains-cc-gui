package com.github.claudecodegui.ui.toolwindow;

import org.junit.After;
import org.junit.Test;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class WebviewPreflightRejectionTest {
    private final Object browser = new Object();
    private final ArrayDeque<Runnable> scheduled = new ArrayDeque<>();
    private final List<String> scripts = new ArrayList<>();
    private final WebviewEventQueue<Object> queue = new WebviewEventQueue<>(
            () -> browser, () -> false, () -> 1, scheduled::add,
            (ignoredBrowser, generation, script) -> scripts.add(script), () -> true);

    @After
    public void dispose() {
        queue.dispose();
    }

    @Test
    public void acceptsTaggedRejectionAtTheSoftLimit() {
        fillLifecycle(256);
        assertTrue(queue.enqueue("addErrorMessage", "Node missing", "send-1"));
        assertDeliveredOnce();
    }

    @Test
    public void acceptsTaggedRejectionAtTheRecoveryCeiling() {
        for (int i = 0; i < 512; i++) assertTrue(queue.enqueue("onStreamEnd"));
        assertFalse(queue.enqueue("onStreamEnd"));
        assertTrue(queue.enqueue("addErrorMessage", "Node missing", "send-1"));
        assertDeliveredOnce();
    }

    @Test
    public void preservesBothHandoffResultsAtTheRecoveryCeiling() {
        for (int i = 0; i < 512; i++) assertTrue(queue.enqueue("onStreamEnd"));
        assertTrue(queue.enqueue("onSendPreflightResult", "send-1", "cancelled"));
        assertTrue(queue.enqueue("onSendPreflightResult", "send-2", "accepted"));
        while (!scheduled.isEmpty()) scheduled.remove().run();
        String all = String.join("", scripts);
        assertTrue(all.contains("window.onSendPreflightResult('send-1', 'cancelled')"));
        assertTrue(all.contains("window.onSendPreflightResult('send-2', 'accepted')"));
    }

    @Test
    public void newerLifecycleEventEvictsOnlyTheOrdinaryToast() {
        assertTrue(queue.enqueue("addErrorMessage", "Node missing", "send-1"));
        assertTrue(queue.enqueue("addErrorMessage", "ordinary toast"));
        fillLifecycle(254);
        assertTrue(queue.enqueue("onStreamEnd"));
        assertDeliveredOnce();
        assertFalse(String.join("", scripts).contains("ordinary toast"));
    }

    @Test
    public void onlyTwoArgumentsWithANonblankSubmissionIdBypassBackpressure() {
        fillLifecycle(256);
        assertFalse(queue.enqueue("addErrorMessage", "ordinary toast"));
        assertFalse(queue.enqueue("addErrorMessage", "ordinary toast", ""));
        assertFalse(queue.enqueue("addErrorMessage", "ordinary toast", "  "));
        assertFalse(queue.enqueue("addErrorMessage", "ordinary toast", null));
        assertFalse(queue.enqueue("addErrorMessage", "ordinary toast", "send-1", "extra"));
    }

    private void fillLifecycle(int count) {
        for (int i = 0; i < count; i++) assertTrue(queue.enqueue("onTaskEvent", "{}"));
    }

    private void assertDeliveredOnce() {
        while (!scheduled.isEmpty()) scheduled.remove().run();
        String all = String.join("", scripts);
        String rejection = "window.addErrorMessage('Node missing', 'send-1')";
        assertTrue(all.contains(rejection));
        assertEquals(all.indexOf(rejection), all.lastIndexOf(rejection));
    }
}
