package com.github.claudecodegui.ui;

import org.junit.Test;

import javax.swing.JPanel;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * Unit tests for startup/runtime watchdog timing, visibility gating, and recovery budgets.
 */
public class WebviewWatchdogTest {

    @Test
    public void readyWithoutFramesEscalatesAcrossTabSwitchesAndStopsAfterCompatibilityMode() {
        AtomicLong now = new AtomicLong(1_000_000L);
        List<WebviewWatchdog.FrameRecovery> actions = new ArrayList<>();
        WebviewWatchdog watchdog = frameWatchdog(now, actions, false);
        for (int page = 0; page < 6; page++) {
            watchdog.markFrontendReady();
            watchdog.markTabActivated();
            frozenHeartbeats(watchdog, now, 10);
        }
        assertEquals(List.of(WebviewWatchdog.FrameRecovery.RELOAD, WebviewWatchdog.FrameRecovery.RECREATE,
                WebviewWatchdog.FrameRecovery.COMPATIBILITY), actions);
    }

    @Test
    public void onlyAdvancingVisibleFramesOnTheSamePageRearmTheRecoveryBudget() {
        AtomicLong now = new AtomicLong(1_000_000L);
        List<WebviewWatchdog.FrameRecovery> actions = new ArrayList<>();
        WebviewWatchdog watchdog = frameWatchdog(now, actions, false);
        frozenHeartbeats(watchdog, now, 10);
        watchdog.markFrontendReady();
        for (int i = 0; i < 3; i++) {
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(5000), now.get(), "hidden"));
        }
        watchdog.handleHeartbeat(heartbeat(now.addAndGet(5000), now.get(), "visible"));
        watchdog.markFrontendReady();
        frozenHeartbeats(watchdog, now, 10);
        watchdog.markFrontendReady();
        for (int i = 0; i < 3; i++) {
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(5000), now.get(), "visible"));
        }
        frozenHeartbeats(watchdog, now, 10);
        assertEquals(List.of(WebviewWatchdog.FrameRecovery.RELOAD, WebviewWatchdog.FrameRecovery.RECREATE,
                WebviewWatchdog.FrameRecovery.RELOAD), actions);
    }

    @Test
    public void streamingStillGetsTheFullTimeoutAtEveryFrameRecoveryStage() {
        AtomicLong now = new AtomicLong(1_000_000L);
        List<WebviewWatchdog.FrameRecovery> actions = new ArrayList<>();
        WebviewWatchdog watchdog = frameWatchdog(now, actions, true);
        for (int stage = 0; stage < 3; stage++) {
            watchdog.markFrontendReady();
            frozenHeartbeats(watchdog, now, 36);
            assertEquals(stage, actions.size());
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(10_000), now.get() - 190_000, "visible"));
            watchdog.checkHealth();
            assertEquals(stage + 1, actions.size());
        }
    }

    @Test
    public void heartbeatTimeoutAndRendererExitDoNotSelectCompatibilityMode() {
        AtomicLong now = new AtomicLong(1_000_000L);
        List<WebviewWatchdog.FrameRecovery> actions = new ArrayList<>();
        AtomicInteger reloads = new AtomicInteger();
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, new AtomicBoolean(true));
        watchdog.setFrameRecoveryHandler(action -> {
            assertTrue(watchdog.commitFrameRecovery(action));
            actions.add(action);
        });
        for (int page = 0; page < 4; page++) {
            watchdog.markFrontendReady();
            now.addAndGet(60_000);
            watchdog.checkHealth();
        }
        watchdog.markFrontendReady();
        watchdog.rendererTerminated(() -> true);
        assertEquals(5, reloads.get());
        assertTrue(actions.isEmpty());
        watchdog.markFrontendReady();
        frozenHeartbeats(watchdog, now, 10);
        assertEquals(List.of(WebviewWatchdog.FrameRecovery.RELOAD), actions);
    }

    @Test
    public void draftHandoffCannotReloadARecoveredHiddenOrNewlyBusyTab() {
        AtomicLong now = new AtomicLong(1_000_000L);
        ShowingPanel panel = new ShowingPanel(true);
        AtomicBoolean streaming = new AtomicBoolean();
        WebviewWatchdog watchdog = new WebviewWatchdog(panel, () -> true, () -> { }, () -> { },
                () -> false, streaming::get, () -> true, now::get, Runnable::run);
        AtomicReference<WebviewWatchdog.FrameRecovery> pending = new AtomicReference<>();
        watchdog.setFrameRecoveryHandler(pending::set);
        frozenHeartbeats(watchdog, now, 10);
        WebviewWatchdog.FrameRecovery action = pending.getAndSet(null);
        assertEquals(WebviewWatchdog.FrameRecovery.RELOAD, action);
        streaming.set(true);
        assertFalse(watchdog.commitFrameRecovery(action));
        streaming.set(false);
        panel.setShowing(false);
        assertFalse(watchdog.commitFrameRecovery(action));
        panel.setShowing(true);
        watchdog.handleHeartbeat(heartbeat(now.get(), now.get(), "visible"));
        assertFalse(watchdog.commitFrameRecovery(action));
        frozenHeartbeats(watchdog, now, 10);
        assertEquals(action, pending.get());
        assertTrue(watchdog.commitFrameRecovery(action));
        assertFalse(watchdog.commitFrameRecovery(action));
    }

    private static WebviewWatchdog frameWatchdog(AtomicLong now, List<WebviewWatchdog.FrameRecovery> actions,
                                                 boolean streaming) {
        WebviewWatchdog watchdog = new WebviewWatchdog(new ShowingPanel(true), () -> true,
                () -> { throw new AssertionError("Unexpected generic reload"); },
                () -> { throw new AssertionError("Unexpected generic recreate"); },
                () -> false, () -> streaming, () -> true, now::get, Runnable::run);
        watchdog.setFrameRecoveryHandler(action -> {
            assertTrue(watchdog.commitFrameRecovery(action));
            actions.add(action);
        });
        return watchdog;
    }

    private static void frozenHeartbeats(WebviewWatchdog watchdog, AtomicLong now, int beats) {
        long initial = now.get();
        for (int beat = 1; beat <= beats; beat++) {
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000), initial, "visible"));
            if (beat % 2 == 0) {
                watchdog.checkHealth();
            }
        }
    }

    @Test
    public void confirmedRendererExitRecoversStreamingTabWithoutWaitingForHeartbeatTimeout() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicReference<Runnable> queued = new AtomicReference<>();
        WebviewWatchdog watchdog = new WebviewWatchdog(
                new ShowingPanel(true), () -> true, reloads::incrementAndGet, () -> { },
                () -> false, () -> true, () -> true, now::get, queued::set);

        watchdog.rendererTerminated(() -> true);
        Runnable first = queued.get();
        watchdog.rendererTerminated(() -> true);
        assertTrue(first == queued.get());
        assertEquals(0, reloads.get());
        first.run();
        assertEquals(1, reloads.get());

        // A replacement that immediately crashes again must not start a reload loop.
        watchdog.markFrontendReady();
        watchdog.rendererTerminated(() -> true);
        queued.get().run();
        watchdog.markTabActivated();
        queued.get().run();
        assertEquals(1, reloads.get());
        now.addAndGet(61_000L);
        watchdog.checkHealth();
        queued.get().run();
        assertEquals(2, reloads.get());
    }

    @Test
    public void hiddenTerminatedTabWaitsForActivationAndKeepsTheSignal() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        ShowingPanel panel = new ShowingPanel(false);
        WebviewWatchdog watchdog = new WebviewWatchdog(
                panel, () -> true, reloads::incrementAndGet, () -> { },
                () -> false, () -> true, () -> true, now::get, Runnable::run);
        watchdog.handleHeartbeat(heartbeat(now.get(), now.get(), "hidden"));
        watchdog.rendererTerminated(() -> true);
        watchdog.checkHealth();
        assertEquals(0, reloads.get());

        panel.setShowing(true);
        watchdog.markTabActivated();
        assertEquals(1, reloads.get());
    }

    @Test
    public void staleOrRecoveredPageCannotTriggerQueuedRendererRecovery() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicReference<Runnable> queued = new AtomicReference<>();
        AtomicBoolean current = new AtomicBoolean(true);
        AtomicBoolean allowed = new AtomicBoolean(false);
        WebviewWatchdog watchdog = new WebviewWatchdog(
                new ShowingPanel(true), () -> true, reloads::incrementAndGet, () -> { },
                () -> false, () -> false, () -> true, now::get, queued::set, allowed::get);
        watchdog.rendererTerminated(current::get);
        queued.get().run();
        assertEquals(0, reloads.get());
        allowed.set(true);
        watchdog.checkHealth();
        current.set(false);
        queued.get().run();
        watchdog.rendererTerminated(() -> true);
        watchdog.handleHeartbeat(heartbeat(now.get(), now.get(), "visible"));
        queued.get().run();
        watchdog.rendererTerminated(() -> true);
        watchdog.markFrontendReady();
        queued.get().run();
        assertEquals(0, reloads.get());
    }

    @Test
    public void startupRendererFailureStillUsesTheBoundedStartupPolicy() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        WebviewWatchdog watchdog = createWatchdog(
                new ShowingPanel(true), now, reloads, new AtomicInteger(), Runnable::run);
        watchdog.rendererTerminated(() -> true);
        assertEquals(0, reloads.get());
        now.addAndGet(20_000L);
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertFalse(watchdog.tryAcquireRecoveryPermit(false));
    }

    /** Tab activation resets health timers but must still reconcile a disconnected transport. */
    @Test
    public void reportsOneResumePerHeartbeatGapEvenAfterActivation() {
        AtomicLong now = new AtomicLong(1_000L);
        WebviewWatchdog watchdog = createWatchdog(
                new ShowingPanel(true), now, new AtomicInteger(), new AtomicInteger(), Runnable::run);
        assertFalse(watchdog.handleHeartbeat(null));
        now.addAndGet(20_000L);
        watchdog.markTabActivated();

        assertTrue(watchdog.handleHeartbeat(null));
        assertFalse(watchdog.handleHeartbeat(null));
        now.addAndGet(20_000L);
        watchdog.markFrontendReady();
        assertFalse(watchdog.handleHeartbeat(null));
    }

    /** A hidden page's throttled timers must not replay the transcript on every heartbeat. */
    @Test
    public void defersHiddenPageResumeUntilVisible() {
        AtomicLong now = new AtomicLong(1_000L);
        WebviewWatchdog watchdog = createWatchdog(
                new ShowingPanel(true), now, new AtomicInteger(), new AtomicInteger(), Runnable::run);
        for (int minute = 0; minute < 3; minute++) {
            now.addAndGet(60_000L);
            assertFalse(watchdog.handleHeartbeat("{\"visibility\":\"hidden\"}"));
        }

        now.addAndGet(5_000L);
        assertTrue(watchdog.handleHeartbeat("{\"visibility\":\"visible\"}"));
        now.addAndGet(5_000L);
        assertFalse(watchdog.handleHeartbeat("{\"visibility\":\"visible\"}"));
    }

    /** Gaps on a congested transport share one replay per interval, and the last is not lost. */
    @Test
    public void reconcilesRepeatedGapsAtMostOncePerInterval() {
        AtomicLong now = new AtomicLong(1_000L);
        WebviewWatchdog watchdog = createWatchdog(
                new ShowingPanel(true), now, new AtomicInteger(), new AtomicInteger(), Runnable::run);
        now.set(21_000L);
        assertTrue(watchdog.handleHeartbeat(null));
        now.set(41_000L);
        assertFalse(watchdog.handleHeartbeat(null));
        for (long time = 46_000L; time < 81_000L; time += 5_000L) {
            now.set(time);
            assertFalse(watchdog.handleHeartbeat(null));
        }

        now.set(81_000L);
        assertTrue(watchdog.handleHeartbeat(null));
        now.set(86_000L);
        assertFalse(watchdog.handleHeartbeat(null));
    }

    /** Client clocks must not make a healthy remote renderer look stalled. */
    @Test
    public void measuresRenderAgeOnTheClientClock() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        WebviewWatchdog watchdog = createWatchdog(
                new ShowingPanel(true), now, reloads, new AtomicInteger(), Runnable::run);
        watchdog.handleHeartbeat("{\"ts\":100000,\"raf\":100000,\"visibility\":\"visible\"}");
        now.addAndGet(5_000L);

        watchdog.checkHealth();

        assertEquals(0, reloads.get());
    }

    /** A client clock ahead of the Host must not hide a genuinely frozen renderer. */
    @Test
    public void detectsStalledRenderEvenWhenClientClockIsAhead() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        WebviewWatchdog watchdog = createWatchdog(
                new ShowingPanel(true), now, reloads, new AtomicInteger(), Runnable::run);
        watchdog.handleHeartbeat("{\"ts\":2000000,\"raf\":1900000,\"visibility\":\"visible\"}");

        watchdog.checkHealth();

        assertEquals(1, reloads.get());
    }

    @Test
    public void doesNotReloadWhenReturningToAWebviewThatWasHiddenForLong() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicInteger recreates = new AtomicInteger();
        WebviewWatchdog watchdog = createWatchdog(
                new ShowingPanel(true), now, reloads, recreates, Runnable::run);
        watchdog.handleHeartbeat(heartbeat(now.get(), 900_000L, "hidden"));
        now.addAndGet(180_000L);
        watchdog.handleHeartbeat(heartbeat(now.get(), 900_000L, "hidden"));
        now.addAndGet(5_000L);
        watchdog.handleHeartbeat(heartbeat(now.get(), 900_000L, "visible"));
        now.addAndGet(5_000L);

        watchdog.checkHealth();

        assertEquals(0, reloads.get());
        assertEquals(0, recreates.get());
    }

    @Test
    public void doesNotReloadWhenReturningToAHiddenWebviewAfterTabActivation() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        WebviewWatchdog watchdog = createWatchdog(
                new ShowingPanel(true), now, reloads, new AtomicInteger(), Runnable::run);
        watchdog.handleHeartbeat(heartbeat(now.get(), 900_000L, "hidden"));
        now.addAndGet(180_000L);
        watchdog.markTabActivated();
        now.addAndGet(1_000L);
        watchdog.handleHeartbeat(heartbeat(now.get(), 900_000L, "visible"));
        now.addAndGet(5_000L);

        watchdog.checkHealth();

        assertEquals(0, reloads.get());
    }

    @Test
    public void onlyAFreshVisibleFrameCanSkipTheTabRepaintRetry() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, new AtomicBoolean(true));
        watchdog.handleHeartbeat(heartbeat(now.get(), now.get(), "visible"));
        watchdog.markTabActivated();
        assertFalse(watchdog.hasVisibleFrameSinceActivation());
        long frozen = now.get() - 60_000;
        watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000), frozen, "visible"));
        assertFalse(watchdog.hasVisibleFrameSinceActivation());
        watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000), now.get(), "hidden"));
        assertFalse(watchdog.hasVisibleFrameSinceActivation());
        watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000), frozen, "visible"));
        assertFalse(watchdog.hasVisibleFrameSinceActivation());
        watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000), now.get(), "visible"));
        assertTrue(watchdog.hasVisibleFrameSinceActivation());
        watchdog.markTabActivated();
        assertFalse(watchdog.hasVisibleFrameSinceActivation());
        assertEquals(0, reloads.get());
    }

    @Test
    public void stillReloadsWhenRenderStaysFrozenAfterTheWebviewBecameVisible() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        WebviewWatchdog watchdog = createWatchdog(
                new ShowingPanel(true), now, reloads, new AtomicInteger(), Runnable::run);
        watchdog.handleHeartbeat(heartbeat(now.get(), 900_000L, "hidden"));
        now.addAndGet(180_000L);
        for (int beat = 0; beat <= 4; beat++) {
            watchdog.handleHeartbeat(heartbeat(now.get(), 900_000L, "visible"));
            now.addAndGet(5_000L);
        }

        watchdog.checkHealth();

        assertEquals(1, reloads.get());
    }

    /** Verifies that an unready frontend uses the bounded startup timeout. */
    @Test
    public void usesShortTimeoutBeforeFrontendReady() {
        long startupTimeout = WebviewWatchdog.heartbeatTimeoutMs(false, false);

        assertEquals(startupTimeout, WebviewWatchdog.heartbeatTimeoutMs(false, true));
        assertTrue(startupTimeout < WebviewWatchdog.heartbeatTimeoutMs(true, false));
    }

    /** Verifies that active streaming only extends the timeout after frontend readiness. */
    @Test
    public void extendsHeartbeatTimeoutOnlyForReadyStreamingWebview() {
        assertTrue(WebviewWatchdog.heartbeatTimeoutMs(true, true)
                > WebviewWatchdog.heartbeatTimeoutMs(true, false));
    }

    /** Verifies that startup recovery uses a shorter cooldown than runtime recovery. */
    @Test
    public void retriesStartupRecoverySoonerThanRuntimeRecovery() {
        assertTrue(WebviewWatchdog.recoveryCooldownMs(false)
                < WebviewWatchdog.recoveryCooldownMs(true));
    }

    /** Verifies that hidden unready tabs stay idle until their panel becomes visible. */
    @Test
    public void pausesStartupMonitoringWhilePanelIsHidden() {
        assertFalse(WebviewWatchdog.shouldMonitor(false, false, false));
        assertTrue(WebviewWatchdog.shouldMonitor(false, true, true));
    }

    /** Verifies through checkHealth that hidden startup pages do not invoke recovery callbacks. */
    @Test
    public void hiddenHealthCheckDefersRecoveryUntilPanelIsVisible() {
        AtomicLong now = new AtomicLong(1_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicInteger recreates = new AtomicInteger();
        ShowingPanel panel = new ShowingPanel(false);
        WebviewWatchdog watchdog = createWatchdog(
                panel, now, reloads, recreates, Runnable::run);
        now.addAndGet(1_000_000L);

        watchdog.checkHealth();
        assertEquals(0, reloads.get());
        assertEquals(0, recreates.get());

        panel.setShowing(true);
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
        assertEquals(0, recreates.get());
    }

    /** Verifies that a cancelled recovery neither consumes budget nor advances reload to recreate. */
    @Test
    public void cancelledRecoveryLeavesFirstVisibleAttemptAsReload() {
        AtomicLong now = new AtomicLong(1_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicInteger recreates = new AtomicInteger();
        AtomicInteger queuedCount = new AtomicInteger();
        AtomicReference<Runnable> queuedRecovery = new AtomicReference<>();
        ShowingPanel panel = new ShowingPanel(true);
        WebviewWatchdog watchdog = createWatchdog(
                panel, now, reloads, recreates, recovery -> {
                    queuedCount.incrementAndGet();
                    queuedRecovery.set(recovery);
                });
        now.addAndGet(1_000_000L);

        watchdog.checkHealth();
        watchdog.checkHealth();
        assertEquals(1, queuedCount.get());
        assertTrue(queuedRecovery.get() != null);
        panel.setShowing(false);
        queuedRecovery.get().run();

        assertEquals(0, reloads.get());
        assertEquals(0, recreates.get());

        panel.setShowing(true);
        watchdog.checkHealth();
        assertEquals(2, queuedCount.get());
        queuedRecovery.get().run();

        assertEquals(1, reloads.get());
        assertEquals(0, recreates.get());
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertFalse(watchdog.tryAcquireRecoveryPermit(false));
    }

    /** Verifies that runtime monitoring follows render visibility rather than editor focus. */
    @Test
    public void pausesRuntimeMonitoringWhenWebviewCannotRenderVisibly() {
        assertTrue(WebviewWatchdog.shouldMonitor(true, true, true));
        assertFalse(WebviewWatchdog.shouldMonitor(true, false, true));
        assertFalse(WebviewWatchdog.shouldMonitor(true, true, false));
    }

    /** Verifies that repeated startup recovery cannot loop indefinitely. */
    @Test
    public void capsBackgroundStartupRecovery() {
        WebviewWatchdog watchdog = createWatchdog();

        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertFalse(watchdog.tryAcquireRecoveryPermit(false));
    }

    /** Verifies that frontend readiness restores a previously exhausted startup budget. */
    @Test
    public void frontendReadinessRestoresStartupRecoveryBudget() {
        WebviewWatchdog watchdog = exhaustedWatchdog();

        watchdog.markFrontendReady();

        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertFalse(watchdog.tryAcquireRecoveryPermit(false));
    }

    /** Verifies that an ordinary timestamp reset does not bypass the startup retry cap. */
    @Test
    public void timestampResetDoesNotRestoreStartupRecoveryBudget() {
        WebviewWatchdog watchdog = exhaustedWatchdog();

        watchdog.resetTimestamps();

        assertFalse(watchdog.tryAcquireRecoveryPermit(false));
    }

    /** Verifies that explicit tab activation grants a fresh bounded startup retry budget. */
    @Test
    public void tabActivationRestoresStartupRecoveryBudget() {
        WebviewWatchdog watchdog = exhaustedWatchdog();

        watchdog.markTabActivated();

        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertFalse(watchdog.tryAcquireRecoveryPermit(false));
    }

    /** Verifies that ready runtime pages are not constrained by the startup retry budget. */
    @Test
    public void runtimeRecoveryIsNotCappedByStartupBudget() {
        WebviewWatchdog watchdog = createWatchdog();

        for (int attempt = 0; attempt < 10; attempt++) {
            assertTrue(watchdog.tryAcquireRecoveryPermit(true));
        }
    }

    private static WebviewWatchdog exhaustedWatchdog() {
        WebviewWatchdog watchdog = createWatchdog();
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertFalse(watchdog.tryAcquireRecoveryPermit(false));
        return watchdog;
    }

    @Test
    public void pendingPreparationDoesNotSpendStartupBudgetOrAdvanceRecoveryStage() {
        AtomicLong now = new AtomicLong(1_000L);
        AtomicBoolean preparationFinished = new AtomicBoolean();
        AtomicInteger reloads = new AtomicInteger();
        AtomicInteger recreates = new AtomicInteger();
        WebviewWatchdog watchdog = new WebviewWatchdog(
                new ShowingPanel(true), () -> true, reloads::incrementAndGet, recreates::incrementAndGet,
                () -> false, () -> false, () -> false, now::get, Runnable::run, preparationFinished::get);

        for (int i = 0; i < 5; i++) {
            now.addAndGet(1_000_000L);
            watchdog.checkHealth();
        }
        assertEquals(0, reloads.get());
        assertEquals(0, recreates.get());

        preparationFinished.set(true);
        // No additional cooldown is required after a skipped recovery.
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
        assertEquals(0, recreates.get());
        now.addAndGet(1_000_000L);
        watchdog.checkHealth();
        assertEquals(1, recreates.get());
        now.addAndGet(1_000_000L);
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
        assertEquals(1, recreates.get());
    }

    @Test
    public void preparationBeginningAfterHealthCheckCancelsQueuedRecoveryWithoutSpendingBudget() {
        AtomicLong now = new AtomicLong(1_000L);
        AtomicBoolean recoveryAllowed = new AtomicBoolean(true);
        AtomicReference<Runnable> queued = new AtomicReference<>();
        AtomicInteger recoveries = new AtomicInteger();
        WebviewWatchdog watchdog = new WebviewWatchdog(
                new ShowingPanel(true), () -> false, recoveries::incrementAndGet, recoveries::incrementAndGet,
                () -> false, () -> false, () -> false, now::get, queued::set, recoveryAllowed::get);
        now.addAndGet(1_000_000L);
        watchdog.checkHealth();
        recoveryAllowed.set(false);

        queued.getAndSet(null).run();

        assertEquals(0, recoveries.get());
        recoveryAllowed.set(true);
        watchdog.checkHealth();
        queued.getAndSet(null).run();
        assertEquals(1, recoveries.get());
        now.addAndGet(1_000_000L);
        watchdog.checkHealth();
        queued.getAndSet(null).run();
        assertEquals(2, recoveries.get());
    }

    /** The final replacement gets a full startup window before a single retry notice is shown. */
    @Test
    public void reportsExhaustedStartupOnlyAfterLastReplacementTimesOut() {
        AtomicLong now = new AtomicLong(1_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicInteger recreates = new AtomicInteger();
        AtomicInteger failures = new AtomicInteger();
        WebviewWatchdog watchdog = createWatchdog(new ShowingPanel(true), now, reloads, recreates, Runnable::run);
        watchdog.setStartupFailureHandler(failures::incrementAndGet);
        now.addAndGet(20_001L);
        watchdog.checkHealth();
        now.addAndGet(20_001L);
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
        assertEquals(1, recreates.get());
        assertEquals(0, failures.get());

        now.addAndGet(1_000L);
        watchdog.checkHealth();
        assertEquals(0, failures.get());
        for (int i = 0; i < 3; i++) {
            now.addAndGet(20_001L);
            watchdog.checkHealth();
        }
        assertEquals(1, failures.get());
        assertEquals(1, reloads.get());
        assertEquals(1, recreates.get());

        watchdog.markTabActivated();
        for (int i = 0; i < 3; i++) {
            now.addAndGet(20_001L);
            watchdog.checkHealth();
        }
        assertEquals(2, failures.get());
    }

    /** Readiness arriving before a queued failure check wins without disturbing the recovered page. */
    @Test
    public void lateReadinessCancelsQueuedStartupFailure() {
        AtomicLong now = new AtomicLong(1_000L);
        AtomicBoolean ready = new AtomicBoolean();
        AtomicReference<Runnable> queued = new AtomicReference<>();
        AtomicInteger failures = new AtomicInteger();
        WebviewWatchdog watchdog = new WebviewWatchdog(
                new ShowingPanel(true), () -> true, () -> { }, () -> { },
                () -> false, () -> false, ready::get, now::get, queued::set);
        watchdog.setStartupFailureHandler(failures::incrementAndGet);
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        now.addAndGet(20_001L);
        watchdog.checkHealth();
        ready.set(true);
        watchdog.markFrontendReady();
        queued.getAndSet(null).run();
        assertEquals(0, failures.get());
    }

    /** Pending preparation and hidden tabs must not report failure just because a budget is spent. */
    @Test
    public void unavailableAndHiddenBrowsersDeferStartupFailureNotice() {
        AtomicLong now = new AtomicLong(1_000L);
        AtomicBoolean allowed = new AtomicBoolean(false);
        ShowingPanel panel = new ShowingPanel(true);
        AtomicInteger failures = new AtomicInteger();
        WebviewWatchdog watchdog = new WebviewWatchdog(
                panel, () -> true, () -> { }, () -> { }, () -> false, () -> false, () -> false,
                now::get, Runnable::run, allowed::get);
        watchdog.setStartupFailureHandler(failures::incrementAndGet);
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        assertTrue(watchdog.tryAcquireRecoveryPermit(false));
        now.addAndGet(20_001L);
        watchdog.checkHealth();
        assertEquals(0, failures.get());
        allowed.set(true);
        panel.setShowing(false);
        watchdog.checkHealth();
        assertEquals(0, failures.get());
        panel.setShowing(true);
        watchdog.checkHealth();
        assertEquals(1, failures.get());
    }

    @Test
    public void doesNotReloadABackgroundUnfocusedWebviewWhoseCompositorIdles() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicBoolean windowActive = new AtomicBoolean(false);
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, windowActive);
        long frozen = now.get();
        for (int beat = 0; beat < 36; beat++) {
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000L), frozen, "visible"));
        }
        watchdog.checkHealth();
        assertEquals(0, reloads.get());
    }

    @Test
    public void reloadsAFrozenWebviewOnceTheUserReturns() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicBoolean windowActive = new AtomicBoolean(false);
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, windowActive);
        long frozen = now.get();
        for (int beat = 0; beat < 36; beat++) {
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000L), frozen, "visible"));
        }
        windowActive.set(true);
        watchdog.handleHeartbeat(heartbeat(now.get(), frozen, "visible"));
        watchdog.checkHealth();
        assertEquals(0, reloads.get());
        for (int beat = 0; beat < 10; beat++) {
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000L), frozen, "visible"));
        }
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
    }

    @Test
    public void doesNotReloadAHealthyWebviewWhenFocusReturns() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicBoolean windowActive = new AtomicBoolean(false);
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, windowActive);
        long frozen = now.get();
        for (int beat = 0; beat < 36; beat++) {
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000L), frozen, "visible"));
        }
        windowActive.set(true);
        watchdog.handleHeartbeat(heartbeat(now.get(), now.get(), "visible"));
        watchdog.checkHealth();
        assertEquals(0, reloads.get());
    }

    /** Each return to the window must not restart the stall clock of a page that never painted. */
    @Test
    public void reloadsAFrozenWebviewWhileTheUserKeepsSwitchingWindows() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicBoolean windowActive = new AtomicBoolean(true);
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, windowActive);
        long frozen = now.get();
        for (int beat = 0; beat < 60 && reloads.get() == 0; beat++) {
            windowActive.set(beat % 4 < 2); // 10 s in the window, 10 s away
            if (beat % 4 == 0) {
                watchdog.markWindowActivated();
            }
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000L), frozen, "visible"));
            watchdog.checkHealth();
        }
        assertEquals(1, reloads.get());
    }

    @Test
    public void stillRecoversABackgroundWebviewWhenHeartbeatsDie() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicBoolean windowActive = new AtomicBoolean(false);
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, windowActive);
        long frozen = now.get();
        for (int beat = 0; beat < 36; beat++) {
            watchdog.handleHeartbeat(heartbeat(now.addAndGet(5_000L), frozen, "visible"));
        }
        now.addAndGet(50_000L);
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
    }

    /** Window activation grants a bounded grace without hiding the transport gap used for replay. */
    @Test
    public void windowActivationGrantsOneGraceAndPreservesPendingReplay() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicBoolean active = new AtomicBoolean(false);
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, active);
        long frozen = now.get();
        watchdog.handleHeartbeat(heartbeat(now.get(), frozen, "visible"));
        now.addAndGet(60_000L);
        active.set(true);
        watchdog.markWindowActivated();
        assertTrue(watchdog.handleHeartbeat(heartbeat(now.get(), frozen, "visible")));
        now.addAndGet(45_000L);
        watchdog.checkHealth();
        assertEquals(0, reloads.get());
        watchdog.markWindowActivated();
        watchdog.handleHeartbeat(heartbeat(now.addAndGet(1L), frozen, "visible"));
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
    }

    /** A new frame rendered after activation restores grace for a later activation. */
    @Test
    public void newForegroundFrameRestoresWindowActivationGrace() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, new AtomicBoolean(true));
        watchdog.markWindowActivated();
        now.addAndGet(5_000L);
        watchdog.handleHeartbeat(heartbeat(now.get(), now.get(), "visible"));
        now.addAndGet(50_000L);
        watchdog.markWindowActivated();
        watchdog.checkHealth();
        assertEquals(0, reloads.get());
    }

    /** A reload with no main-frame progress spends one startup attempt and keeps normal recovery. */
    @Test
    public void reloadRecreationUsesStartupRecoveryState() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicBoolean ready = new AtomicBoolean(false);
        AtomicInteger reloads = new AtomicInteger();
        AtomicInteger recreates = new AtomicInteger();
        WebviewWatchdog watchdog = new WebviewWatchdog(
                new ShowingPanel(true), () -> true, reloads::incrementAndGet, recreates::incrementAndGet,
                () -> false, () -> false, ready::get, now::get, Runnable::run);
        assertTrue(watchdog.tryStartReloadRecreation());
        now.addAndGet(15_001L);
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
        assertEquals(0, recreates.get());
    }

    /** A heartbeat without frontend readiness cannot erase the pending startup escalation. */
    @Test
    public void startupHeartbeatDoesNotCancelEscalationAfterReload() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        AtomicInteger recreates = new AtomicInteger();
        WebviewWatchdog watchdog = createWatchdog(new ShowingPanel(true), now, reloads, recreates, Runnable::run);
        now.addAndGet(20_000L);
        watchdog.checkHealth();
        now.addAndGet(10_000L);
        watchdog.handleHeartbeat(null);
        now.addAndGet(10_000L);
        watchdog.checkHealth();
        now.addAndGet(10_000L);
        watchdog.checkHealth();
        assertEquals(1, reloads.get());
        assertEquals(1, recreates.get());
    }

    /** Numeric snapshot timings aid diagnosis without carrying message content or changing health. */
    @Test
    public void snapshotTimingDiagnosticsAreOptionalAndClearOnReset() {
        AtomicLong now = new AtomicLong(1_000_000L);
        AtomicInteger reloads = new AtomicInteger();
        WebviewWatchdog watchdog = windowAwareWatchdog(now, reloads, new AtomicBoolean(true));
        watchdog.setWindowId(7);
        watchdog.setPageGeneration(11);
        assertFalse(watchdog.describeHealth().contains("snapshotMs="));
        watchdog.handleHeartbeat("{\"ts\":1000000,\"raf\":1000000,\"visibility\":\"visible\",\"snapshotSequence\":9,\"snapshotMs\":123.5}");
        String health = watchdog.describeHealth();
        assertTrue(health.contains("snapshotSequence=9"));
        assertTrue(health.contains("snapshotMs=123.5"));
        assertTrue(health.contains("windowId=7"));
        assertTrue(health.contains("pageGeneration=11"));
        assertTrue(health.contains("windowActive=true"));
        watchdog.checkHealth();
        assertEquals(0, reloads.get());
        watchdog.resetTimestamps();
        assertFalse(watchdog.describeHealth().contains("snapshotMs="));
    }

    private static WebviewWatchdog windowAwareWatchdog(
            AtomicLong now, AtomicInteger reloads, AtomicBoolean windowActive) {
        return new WebviewWatchdog(
                new ShowingPanel(true), () -> true, reloads::incrementAndGet, () -> { },
                () -> false, () -> false, () -> true, now::get, Runnable::run) {
            @Override
            boolean isContainingWindowActive() {
                return windowActive.get();
            }
        };
    }

    private static String heartbeat(long ts, long raf, String visibility) {
        return "{\"ts\":" + ts + ",\"raf\":" + raf + ",\"visibility\":\"" + visibility + "\"}";
    }

    private static WebviewWatchdog createWatchdog() {
        return new WebviewWatchdog(
                new javax.swing.JPanel(),
                () -> null,
                () -> { },
                () -> { },
                () -> false,
                () -> false,
                () -> false
        );
    }

    private static WebviewWatchdog createWatchdog(
            JPanel panel,
            AtomicLong now,
            AtomicInteger reloads,
            AtomicInteger recreates,
            Consumer<Runnable> recoveryExecutor
    ) {
        return new WebviewWatchdog(
                panel,
                () -> true,
                reloads::incrementAndGet,
                recreates::incrementAndGet,
                () -> false,
                () -> false,
                () -> false,
                now::get,
                recoveryExecutor
        );
    }

    private static final class ShowingPanel extends JPanel {
        private boolean showing;

        private ShowingPanel(boolean showing) {
            this.showing = showing;
        }

        private void setShowing(boolean showing) {
            this.showing = showing;
        }

        @Override
        public boolean isShowing() {
            return showing;
        }
    }
}
