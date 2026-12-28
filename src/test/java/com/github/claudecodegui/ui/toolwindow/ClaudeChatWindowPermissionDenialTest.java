package com.github.claudecodegui.ui.toolwindow;

import com.github.claudecodegui.session.ClaudeSession;
import org.junit.Test;

import java.util.ArrayDeque;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

public class ClaudeChatWindowPermissionDenialTest {
    private static final class Fixture extends ClaudeSession {
        final CompletableFuture<Void> stopped = new CompletableFuture<>();
        final ArrayDeque<Runnable> edt = new ArrayDeque<>();
        int notifications;
        boolean publishedUnderLock;
        final AtomicBoolean current = new AtomicBoolean(true);

        Fixture() {
            super(null, null, null, Map.of());
            getState().beginTurn();
            ClaudeChatWindow.interruptDeniedTurn(this, current::get, edt::add, () -> {
                publishedUnderLock = Thread.holdsLock(getState().getMessageStateLock());
                notifications++;
            });
        }

        @Override public CompletableFuture<Void> interrupt() {
            return stopped;
        }
    }

    @Test
    public void finishesTheDeniedTurnAfterTheControlReply() {
        Fixture f = new Fixture();
        assertEquals(0, f.notifications);
        f.stopped.complete(null);
        assertEquals(0, f.notifications);
        f.edt.remove().run();
        assertEquals(1, f.notifications);
        assertTrue(f.publishedUnderLock);
    }

    @Test
    public void queuedPermissionCleanupCannotFinishASuccessorInTheSameSession() {
        Fixture f = new Fixture();
        f.stopped.complete(null);
        f.getState().beginTurn();
        f.edt.remove().run();
        assertEquals(0, f.notifications);
    }

    @Test
    public void oldSessionCannotPublishItsDeniedTurnIntoTheReplacement() {
        Fixture f = new Fixture();
        f.current.set(false);
        f.stopped.complete(null);
        f.edt.remove().run();
        assertEquals(0, f.notifications);
    }
}
