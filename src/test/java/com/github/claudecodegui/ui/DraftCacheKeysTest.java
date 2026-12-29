package com.github.claudecodegui.ui;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

/**
 * Tests the draft key scope and the open-window list that lets pages delete closed drafts.
 */
public class DraftCacheKeysTest {

    /** Verifies that keys share the loaded scope, which is read only once. */
    @Test
    public void keysShareOneLazilyLoadedScope() {
        AtomicInteger loads = new AtomicInteger();
        DraftCacheKeys keys = new DraftCacheKeys(() -> "scope-" + loads.incrementAndGet());

        var first = keys.register("hash", null, request -> false);
        var second = keys.register("hash", null, request -> false);

        assertEquals("scope-1:tab:hash:" + first.id(), first.key());
        assertEquals("scope-1:tab:hash:" + second.id(), second.key());
        assertNotEquals(first.id(), second.id());
        assertEquals(1, loads.get());
    }

    @Test
    public void projectShutdownRetainsDraftIdentityAndDoesNotAskOtherPagesToDeleteIt() {
        var keys = new DraftCacheKeys(() -> "host");
        List<String> delivered = new ArrayList<>();
        keys.register("other", null, delivered::add);
        var original = keys.register("project", null, request -> false);
        keys.unregister(original, false);
        assertTrue(delivered.isEmpty());
        var reopened = keys.register("project", original.id(), request -> false);
        assertEquals(original.key(), reopened.key());
        keys.unregister(original, true);
        assertTrue(delivered.isEmpty());
        assertTrue(keys.openWindowsJson().contains(reopened.key()));
        var restarted = new DraftCacheKeys(() -> "host");
        assertEquals(original.key(), restarted.register("project", original.id(), request -> false).key());
    }

    @Test
    public void malformedOrDuplicateBindingsDoNotShareALiveDraft() {
        var keys = new DraftCacheKeys(() -> "host");
        var tab = keys.register("a", "invalid", request -> false);
        assertNotEquals("invalid", tab.id());
        assertNotEquals(tab.key(), keys.register("a", tab.id(), request -> false).key());
        assertNotEquals(tab.key(), keys.register("b", tab.id(), request -> false).key());
        assertNotEquals(tab.key(), new DraftCacheKeys(() -> "other").register("a", tab.id(), request -> false).key());
    }

    /** Verifies that the list names the scope and only the windows still open. */
    @Test
    public void openWindowsListOmitsClosedWindows() {
        DraftCacheKeys keys = new DraftCacheKeys(() -> "scope");
        var open = keys.register("hash", null, request -> false);
        var closed = keys.register("hash", null, request -> false);

        keys.unregister(closed, true);

        JsonObject request = JsonParser.parseString(keys.openWindowsJson()).getAsJsonObject();
        assertEquals("scope:", request.get("scope").getAsString());
        assertEquals(1, request.getAsJsonArray("open").size());
        assertEquals(open.key(), request.getAsJsonArray("open").get(0).getAsString());
        assertEquals(closed.key(), request.getAsJsonArray("closed").get(0).getAsString());
        assertNotEquals(closed.key(), keys.register("hash", closed.id(), ignored -> false).key());
    }

    @Test
    public void windowListReportsWhenItWasCaptured() {
        DraftCacheKeys keys = new DraftCacheKeys(() -> "scope");
        long before = System.currentTimeMillis();
        JsonObject request = JsonParser.parseString(keys.openWindowsJson()).getAsJsonObject();
        long after = System.currentTimeMillis();

        long capturedAt = request.get("capturedAt").getAsLong();
        assertTrue(capturedAt >= before && capturedAt <= after);
    }

    /** Verifies that closing a window asks one ready page to delete its draft. */
    @Test
    public void closingAWindowAsksTheFirstReadyPageToPrune() {
        DraftCacheKeys keys = new DraftCacheKeys(() -> "scope");
        List<String> delivered = new ArrayList<>();
        AtomicInteger unreadyAttempts = new AtomicInteger();
        keys.register("hash", null, request -> {
            unreadyAttempts.incrementAndGet();
            return false;
        });
        keys.register("hash", null, delivered::add);
        keys.register("hash", null, delivered::add);
        var closed = keys.register("hash", null, delivered::add);

        keys.unregister(closed, true);
        keys.unregister(closed, true);
        keys.unregister(null, true);

        assertEquals(1, delivered.size());
        JsonObject request = JsonParser.parseString(delivered.get(0)).getAsJsonObject();
        assertEquals(closed.key(), request.getAsJsonArray("closed").get(0).getAsString());
        assertFalse(request.get("open").toString().contains(closed.key()));
        assertTrue(unreadyAttempts.get() <= 1);
    }
}
