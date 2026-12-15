package com.github.claudecodegui.ui;

import com.intellij.openapi.util.Key;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionExecutionState;
import com.intellij.openapi.wm.ToolWindow;
import com.intellij.ui.content.Content;
import com.intellij.util.SVGLoader;
import org.junit.Test;

import javax.swing.Icon;
import javax.swing.ImageIcon;
import javax.swing.JPanel;
import java.awt.image.BufferedImage;
import java.lang.reflect.Proxy;
import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.*;

public class ChatWindowDelegateUnreadTest {
    @Test
    public void waitingIndicatorOverridesOtherStatuses() {
        assertEquals(ChatWindowDelegate.TabIndicator.WAITING,
                ChatWindowDelegate.resolveTabIndicator(ChatWindowDelegate.TabAnswerStatus.ERROR, true, true, true));
        assertEquals(ChatWindowDelegate.TabIndicator.ANSWERING,
                ChatWindowDelegate.resolveTabIndicator(ChatWindowDelegate.TabAnswerStatus.ANSWERING, false, false, false));
    }
    private static final class Tab {
        final AtomicReference<Icon> icon = new AtomicReference<>();
        /** Like the platform tab label, setIcon repaints and reads SHOW_CONTENT_ICON only then. */
        final AtomicReference<Icon> painted = new AtomicReference<>();
        final AtomicReference<String> name = new AtomicReference<>("AI test");
        final AtomicReference<String> description = new AtomicReference<>("original");
        final Map<Key<?>, Object> data = new HashMap<>();
        final Content content = (Content) Proxy.newProxyInstance(Content.class.getClassLoader(),
                new Class<?>[]{Content.class}, (proxy, method, args) -> {
                    switch (method.getName()) {
                        case "getIcon": return icon.get();
                        case "setIcon":
                            icon.set((Icon) args[0]);
                            painted.set(Boolean.TRUE.equals(data.get(ToolWindow.SHOW_CONTENT_ICON))
                                    ? (Icon) args[0] : null);
                            return null;
                        case "getUserData": return data.get(args[0]);
                        case "putUserData": data.put((Key<?>) args[0], args[1]); return null;
                        case "getDisplayName": return name.get();
                        case "setDisplayName": name.set((String) args[0]); return null;
                        case "getDescription": return description.get();
                        case "setDescription": description.set((String) args[0]); return null;
                        default: return method.getReturnType() == boolean.class ? false : null;
                    }
                });
    }

    /** Real delegate and icon changes, with a controllable EDT queue and no native browser. */
    private static final class Fixture {
        final AtomicBoolean selected = new AtomicBoolean();
        final AtomicBoolean showing = new AtomicBoolean(true);
        final AtomicBoolean ready = new AtomicBoolean(true);
        final AtomicBoolean disposed = new AtomicBoolean();
        final AtomicBoolean customName = new AtomicBoolean();
        final AtomicInteger saves = new AtomicInteger();
        final AtomicReference<ClaudeSession> session = new AtomicReference<>(new ClaudeSession(null, null, null, null));
        final AtomicReference<Tab> tab = new AtomicReference<>(new Tab());
        final ArrayDeque<Runnable> queue = new ArrayDeque<>();
        final JPanel panel = new JPanel() {
            @Override public boolean isShowing() { return showing.get(); }
        };
        final ChatWindowDelegate.DelegateHost host = (ChatWindowDelegate.DelegateHost) Proxy.newProxyInstance(
                ChatWindowDelegate.DelegateHost.class.getClassLoader(),
                new Class<?>[]{ChatWindowDelegate.DelegateHost.class}, (proxy, method, args) -> {
                    switch (method.getName()) {
                        case "getParentContent": return tab.get().content;
                        case "hasCustomTabName": return customName.get();
                        case "getSession": return session.get();
                        case "getMainPanel": return panel;
                        case "getOriginalTabName": return "AI test";
                        case "isActiveContent": return selected.get();
                        case "isFrontendReady": return ready.get();
                        case "isDisposed": return disposed.get();
                        case "persistTabSessionState": saves.incrementAndGet(); return null;
                        default: return method.getReturnType() == boolean.class ? false : null;
                    }
                });
        final ChatWindowDelegate delegate = new ChatWindowDelegate(host, queue::add);
        void drain() { while (!queue.isEmpty()) queue.removeFirst().run(); }

        ClaudeSession open(String id) {
            ClaudeSession next = new ClaudeSession(null, null, null, null);
            next.getState().setSessionId(id);
            session.set(next);
            delegate.bindExecutionState();
            return next;
        }
    }

    @Test
    public void backgroundTabsKeepTheirOwnFirstQuestionAndIgnoreQueuedRetiredTitles() {
        Fixture left = new Fixture();
        Fixture right = new Fixture();
        ClaudeSession first = left.open(null);
        ClaudeSession second = right.open(null);
        first.getState().rememberFirstPrompt("first task");
        second.getState().rememberFirstPrompt("second task");
        right.selected.set(true);
        right.drain();
        left.drain();
        assertEquals("first task", left.tab.get().name.get());
        assertEquals("second tas", right.tab.get().name.get());
        first.getState().rememberFirstPrompt("follow-up");
        left.delegate.onAssistantActivity();
        left.drain();
        assertEquals("first task", left.tab.get().name.get());
        assertNotNull(left.tab.get().icon.get());

        left.open(null).getState().rememberFirstPrompt("retired");
        ClaudeSession current = left.open(null);
        left.drain();
        assertEquals("AI test", left.tab.get().name.get());
        current.getState().rememberFirstPrompt("replacement");
        left.drain();
        assertEquals("replacemen", left.tab.get().name.get());
        assertEquals("second tas", right.tab.get().name.get());
    }

    @Test
    public void manualRenameWinsEvenIfTheFirstQuestionIsQueued() {
        Fixture f = new Fixture();
        f.open(null).getState().rememberFirstPrompt("automatic title");
        f.tab.get().name.set("manual");
        f.customName.set(true);
        f.drain();
        assertEquals("manual", f.tab.get().name.get());
    }

    @Test
    public void queuedNotificationsCannotFollowAReusedSessionIdOrProviderSwitch() {
        for (boolean failure : new boolean[]{false, true}) {
            for (String change : new String[]{"replacement", "provider", "runtime", "history"}) {
                Fixture f = new Fixture();
                ClaudeSession original = f.open("shared");
                f.drain();
                if (failure) f.delegate.onTurnFailed();
                else f.delegate.onAssistantActivity();
                switch (change) {
                    case "replacement" -> f.open("shared");
                    case "provider" -> original.setProvider("codex");
                    case "runtime" -> original.getState().rotateRuntimeSessionEpoch();
                    case "history" -> original.getState().setRestoredSessionId("other");
                }
                f.drain();
                String context = change + (failure ? " failure" : " activity");
                assertFalse(context, f.delegate.hasUnread());
                assertNull(context, f.tab.get().icon.get());
                assertEquals(context, 0, f.saves.get());
                f.delegate.dispose();
            }
        }
    }

    @Test
    public void pendingActivityDoesNotSuppressTheNextBindingOrAnotherTab() {
        Fixture f = new Fixture();
        Fixture peer = new Fixture();
        f.open("shared");
        peer.open("shared");
        f.drain();
        peer.drain();
        f.delegate.onAssistantActivity();
        peer.delegate.onAssistantActivity();
        f.open("shared");
        for (int i = 0; i < 100; i++) f.delegate.onAssistantActivity();
        f.queue.removeFirst().run();
        assertFalse(f.delegate.hasUnread());
        f.drain();
        peer.drain();
        assertTrue(f.delegate.hasUnread());
        assertTrue(peer.delegate.hasUnread());
        assertEquals(1, f.saves.get());
        assertEquals(1, peer.saves.get());
        f.delegate.dispose();
        peer.delegate.dispose();
    }

    @Test
    public void queuedActivitySurvivesProviderIdDiscoveryDuringALiveTurn() {
        Fixture f = new Fixture();
        ClaudeSession session = f.open(null);
        session.getState().beginTurn();
        f.delegate.onAssistantActivity();
        session.getState().setSessionId("assigned");
        f.drain();
        assertTrue(f.delegate.hasUnread());
        assertEquals(1, f.saves.get());
        f.delegate.dispose();
    }

    @Test
    public void queuedReadDoesNotClearTheReplacementTabsRestoredUnreadBadge() {
        Fixture f = new Fixture();
        f.open("first");
        f.delegate.restoreUnread(true);
        f.drain();
        f.selected.set(true);
        f.delegate.markTabReadIfVisible();
        f.open("second");
        f.delegate.restoreUnread(true);
        f.drain();
        assertTrue(f.delegate.hasUnread());
        assertEquals(0, f.saves.get());
        f.delegate.dispose();
    }

    @Test
    public void delayedFailureCannotReplaceTheNextTurnsIndicator() {
        Fixture f = new Fixture();
        ClaudeSession session = f.open("same");
        session.getState().beginTurn();
        SessionExecutionState execution = session.getState().getExecutionState();
        assertTrue(execution.finish(execution.currentTurn(), SessionExecutionState.Outcome.FAILED));
        f.drain();
        f.delegate.onTurnFailed(session);
        session.getState().beginTurn();
        f.delegate.updateTabStatus(ChatWindowDelegate.TabAnswerStatus.ANSWERING);
        f.drain();
        assertEquals(0, f.saves.get());
        assertNotNull(f.tab.get().icon.get());
        f.delegate.updateTabStatus(ChatWindowDelegate.TabAnswerStatus.IDLE);
        f.drain();
        assertNull(f.tab.get().icon.get());
        f.delegate.dispose();
    }

    @Test
    public void waitingTracksCurrentSessionAcrossReplacementAndRestoresTooltip() {
        Fixture f = new Fixture();
        ClaudeSession first = new ClaudeSession(null, null, null, null);
        f.session.set(first);
        f.delegate.bindExecutionState();
        f.drain();
        first.getState().beginTurn();
        SessionExecutionState execution = first.getState().getExecutionState();
        SessionExecutionState.Interaction question = execution.beginInteraction(execution.currentTurn(),
                SessionExecutionState.WaitReason.QUESTION);
        SessionExecutionState.Interaction permission = execution.beginInteraction(execution.currentTurn(),
                SessionExecutionState.WaitReason.PERMISSION);
        f.drain();
        assertNotEquals("original", f.tab.get().description.get());
        String waitingTooltip = f.tab.get().description.get();
        Icon waitingIcon = f.tab.get().icon.get();
        f.delegate.updateTabStatus(ChatWindowDelegate.TabAnswerStatus.COMPLETED);
        f.drain();
        assertEquals(waitingTooltip, f.tab.get().description.get());
        assertSame(waitingIcon, f.tab.get().icon.get());
        execution.endInteraction(permission);
        f.drain();
        assertNotEquals("original", f.tab.get().description.get());
        f.selected.set(true);
        f.delegate.markTabReadIfVisible();
        f.drain();
        assertNotEquals("original", f.tab.get().description.get());
        ClaudeSession second = new ClaudeSession(null, null, null, null);
        f.session.set(second);
        f.delegate.bindExecutionState();
        execution.endInteraction(question);
        f.drain();
        assertEquals("original", f.tab.get().description.get());
        second.getState().beginTurn();
        SessionExecutionState next = second.getState().getExecutionState();
        next.beginInteraction(next.currentTurn(), SessionExecutionState.WaitReason.PERMISSION);
        f.drain();
        assertNotEquals("original", f.tab.get().description.get());
        f.delegate.dispose();
    }

    @Test
    public void bindingAfterDisposalDoesNotSubscribe() {
        Fixture f = new Fixture();
        ClaudeSession session = new ClaudeSession(null, null, null, null);
        f.session.set(session);
        f.disposed.set(true);
        f.delegate.dispose();
        f.delegate.bindExecutionState();
        f.disposed.set(false);
        session.getState().beginTurn();
        assertTrue(f.queue.isEmpty());
    }

    @Test
    public void backgroundRepliesSetOnePersistentBadgeWithoutPerTokenUpdates() {
        Fixture f = new Fixture();
        for (int i = 0; i < 100; i++) f.delegate.onAssistantActivity();
        assertEquals(1, f.queue.size());
        f.drain();
        assertTrue(f.delegate.hasUnread());
        assertNotNull(f.tab.get().icon.get());
        assertEquals(Boolean.TRUE, f.tab.get().data.get(ToolWindow.SHOW_CONTENT_ICON));
        for (int i = 0; i < 100; i++) f.delegate.onAssistantActivity();
        assertTrue(f.queue.isEmpty());
        assertEquals(1, f.saves.get());
    }

    @Test
    public void badgeIsPaintedWhenSetAndTheHiddenIconStaysHiddenWhenCleared() {
        Fixture f = new Fixture();
        f.tab.get().icon.set(new ImageIcon(new BufferedImage(16, 16, BufferedImage.TYPE_INT_ARGB)));
        f.delegate.onAssistantActivity(); f.drain();
        assertNotNull(f.tab.get().painted.get());
        f.selected.set(true);
        f.delegate.markTabReadIfVisible(); f.drain();
        assertNull(f.tab.get().painted.get());
    }

    @Test
    public void visibleRepliesStayReadAndPreserveExistingIcons() {
        Fixture f = new Fixture();
        Icon original = new ImageIcon(new BufferedImage(16, 16, BufferedImage.TYPE_INT_ARGB));
        f.tab.get().icon.set(original);
        f.selected.set(true);
        f.delegate.onAssistantActivity(); f.drain();
        assertFalse(f.delegate.hasUnread());
        assertSame(original, f.tab.get().icon.get());
        assertEquals(0, f.saves.get());
    }

    @Test
    public void onlyAVisibleReadySelectionClearsTheBadgeAndRestoresTheIcon() {
        Fixture f = new Fixture();
        Icon original = new ImageIcon(new BufferedImage(16, 16, BufferedImage.TYPE_INT_ARGB));
        f.tab.get().icon.set(original);
        f.delegate.onAssistantActivity(); f.drain();
        f.selected.set(true); f.showing.set(false);
        f.delegate.markTabReadIfVisible(); f.drain();
        assertTrue(f.delegate.hasUnread());
        f.showing.set(true); f.ready.set(false);
        f.delegate.markTabReadIfVisible(); f.drain();
        assertTrue(f.delegate.hasUnread());
        f.ready.set(true);
        f.delegate.markTabReadIfVisible(); f.drain();
        assertFalse(f.delegate.hasUnread());
        assertSame(original, f.tab.get().icon.get());
        assertNull(f.tab.get().data.get(ToolWindow.SHOW_CONTENT_ICON));
        assertEquals(2, f.saves.get());
    }

    @Test
    public void queuedActivityResamplesSelectionAndIgnoresClosedTabs() {
        Fixture f = new Fixture();
        f.delegate.onAssistantActivity(); f.selected.set(true); f.drain();
        assertFalse(f.delegate.hasUnread());
        f.selected.set(false); f.delegate.onAssistantActivity(); f.disposed.set(true); f.drain();
        assertFalse(f.delegate.hasUnread());
        assertEquals(0, f.saves.get());
    }

    @Test
    public void restoringUnreadDoesNotGenerateANewMessageOrClearItUntilRead() {
        Fixture f = new Fixture();
        f.delegate.restoreUnread(true); f.drain();
        assertTrue(f.delegate.hasUnread());
        assertEquals(0, f.saves.get());
        assertNotNull(f.tab.get().icon.get());
        f.selected.set(true); f.delegate.markTabReadIfVisible(); f.drain();
        assertFalse(f.delegate.hasUnread());
        assertEquals(1, f.saves.get());
    }

    @Test
    public void reattachingTransfersTheBadgeAndReleasesTheOldContent() {
        Fixture f = new Fixture();
        f.delegate.onAssistantActivity(); f.drain();
        Tab original = f.tab.get(); f.tab.set(new Tab());
        f.delegate.refreshTabIndicator(); f.drain();
        assertNull(original.icon.get());
        assertNotNull(f.tab.get().icon.get());
        assertTrue(f.delegate.hasUnread());
    }

    @Test
    public void answeringOutranksUnreadAndIdleRestoresTheCompletedDot() {
        Fixture f = new Fixture();
        f.delegate.onAssistantActivity(); f.drain();
        Icon unreadIcon = f.tab.get().icon.get();
        f.delegate.updateTabStatus(ChatWindowDelegate.TabAnswerStatus.ANSWERING); f.drain();
        assertNotSame(unreadIcon, f.tab.get().icon.get());
        f.delegate.updateTabStatus(ChatWindowDelegate.TabAnswerStatus.IDLE); f.drain();
        assertSame(unreadIcon, f.tab.get().icon.get());
        assertTrue(f.delegate.hasUnread());
        assertEquals("AI test", f.tab.get().name.get());
    }

    @Test
    public void statusPrecedenceIsAnsweringThenFailedThenCompleted() {
        assertSame(ChatWindowDelegate.TabIndicator.ANSWERING,
                ChatWindowDelegate.resolveTabIndicator(ChatWindowDelegate.TabAnswerStatus.ANSWERING, true, true));
        assertSame(ChatWindowDelegate.TabIndicator.ERROR,
                ChatWindowDelegate.resolveTabIndicator(ChatWindowDelegate.TabAnswerStatus.IDLE, false, true));
        assertSame(ChatWindowDelegate.TabIndicator.ERROR,
                ChatWindowDelegate.resolveTabIndicator(ChatWindowDelegate.TabAnswerStatus.ERROR, true, false));
        // A completion echo arriving after a failure must not repaint the turn green.
        assertSame(ChatWindowDelegate.TabIndicator.ERROR,
                ChatWindowDelegate.resolveTabIndicator(ChatWindowDelegate.TabAnswerStatus.COMPLETED, false, true));
        assertSame(ChatWindowDelegate.TabIndicator.COMPLETED,
                ChatWindowDelegate.resolveTabIndicator(ChatWindowDelegate.TabAnswerStatus.IDLE, true, false));
        assertSame(ChatWindowDelegate.TabIndicator.COMPLETED,
                ChatWindowDelegate.resolveTabIndicator(ChatWindowDelegate.TabAnswerStatus.COMPLETED, false, false));
        assertNull(ChatWindowDelegate.resolveTabIndicator(ChatWindowDelegate.TabAnswerStatus.IDLE, false, false));
    }

    @Test
    public void aFailedTurnStaysRedInABackgroundTabUntilTheTabIsRead() {
        Fixture f = new Fixture();
        f.showing.set(false);
        f.delegate.onTurnFailed(); f.drain();
        Icon red = f.tab.get().icon.get();
        assertNotNull(red);
        f.delegate.updateTabStatus(ChatWindowDelegate.TabAnswerStatus.COMPLETED); f.drain();
        assertSame(red, f.tab.get().icon.get());
        f.selected.set(true); f.showing.set(true);
        f.delegate.markTabReadIfVisible(); f.drain();
        assertNull(f.tab.get().icon.get());
    }

    @Test
    public void aNewTurnClearsTheFailureColor() {
        Fixture f = new Fixture();
        f.showing.set(false);
        f.delegate.onTurnFailed(); f.drain();
        Icon red = f.tab.get().icon.get();
        f.delegate.updateTabStatus(ChatWindowDelegate.TabAnswerStatus.ANSWERING); f.drain();
        assertNotSame(red, f.tab.get().icon.get());
        f.delegate.updateTabStatus(ChatWindowDelegate.TabAnswerStatus.IDLE); f.drain();
        assertNull(f.tab.get().icon.get());
    }

    @Test
    public void statusDotResourcesPaintBlueGreenAndRed() throws Exception {
        // A running turn is blue, a finished turn is green, a failed turn is red.
        assertDotColor("/icons/tab-status-streaming.svg", 0x2F80ED);
        assertDotColor("/icons/tab-status-completed.svg", 0x22C55E);
        assertDotColor("/icons/tab-status-error.svg", 0xEF4444);
    }

    private static void assertDotColor(String resource, int expectedRgb) throws Exception {
        // IconLoader stays inactive in a headless test JVM; use its SVG renderer directly.
        java.awt.Image rendered = SVGLoader.load(ChatWindowDelegate.class.getResource(resource), 1f);
        BufferedImage image = new BufferedImage(rendered.getWidth(null), rendered.getHeight(null), BufferedImage.TYPE_INT_ARGB);
        java.awt.Graphics2D graphics = image.createGraphics();
        try { graphics.drawImage(rendered, 0, 0, null); } finally { graphics.dispose(); }
        int pixel = image.getRGB(image.getWidth() / 2, image.getHeight() / 2);
        assertEquals(255, pixel >>> 24);
        for (int shift = 0; shift <= 16; shift += 8) {
            int expected = (expectedRgb >>> shift) & 0xFF;
            int actual = (pixel >>> shift) & 0xFF;
            assertTrue(resource + " channel " + shift + " was " + actual + ", expected " + expected,
                    Math.abs(expected - actual) <= 2);
        }
    }
}
