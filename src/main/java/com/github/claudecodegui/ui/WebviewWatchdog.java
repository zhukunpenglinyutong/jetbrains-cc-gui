package com.github.claudecodegui.ui;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.ui.jcef.JBCefBrowser;
import com.intellij.util.concurrency.AppExecutorUtil;

import javax.swing.*;
import java.awt.Window;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongSupplier;

/**
 * Webview render watchdog for JCEF stall/black-screen recovery.
 * Monitors heartbeat signals from the webview and triggers reload or recreate
 * when the webview becomes unresponsive.
 */
public class WebviewWatchdog {

    private static final Logger LOG = Logger.getInstance(WebviewWatchdog.class);

    private static final long HEARTBEAT_TIMEOUT_MS = 45_000L;
    private static final long HEARTBEAT_RESUME_GAP_MS = 15_000L;
    /** A resume replays the whole transcript; repeated gaps share one replay per interval. */
    private static final long MIN_RESUME_INTERVAL_MS = 60_000L;
    private static final long WATCHDOG_INTERVAL_MS = 10_000L;
    private static final long RECOVERY_COOLDOWN_MS = 60_000L;
    private static final long STARTUP_READY_TIMEOUT_MS = 15_000L;
    private static final long STARTUP_RECOVERY_COOLDOWN_MS = 15_000L;
    private static final int MAX_STARTUP_RECOVERY_ATTEMPTS = 2;

    private volatile long lastHeartbeatAtMs;
    private volatile long lastReceivedHeartbeatAtMs;
    private volatile boolean resumePending;
    private volatile long lastResumeAtMs;
    private volatile long lastRafAtMs;
    private long lastClientRafAtMs = Long.MIN_VALUE;
    private volatile long rafTrustedSinceMs;
    private volatile String lastVisibility = null;
    /** Observed start of the current inactive-window stretch, or -1 while active; guarded by this. */
    private long windowInactiveSinceMs = -1L;
    // Only a fresh foreground frame can restore the grace spent on window activation.
    private boolean activationGraceUsed;
    private long lastWindowActivationAtMs = -1L;
    private record SnapshotTiming(long sequence, double ms) { }

    private volatile SnapshotTiming lastSnapshotTiming;
    private boolean delayReported;
    private volatile int stallCount = 0;
    private volatile long lastRecoveryAtMs = 0L;
    private volatile ScheduledFuture<?> watchdogFuture = null;
    // A renderer exit is definitive even during streaming. Check ownership on the EDT
    // because a manual reload or browser replacement may win before recovery runs.
    private final AtomicReference<BooleanSupplier> terminatedPage = new AtomicReference<>();
    private long lastRendererRecoveryAtMs = -RECOVERY_COOLDOWN_MS;
    private final AtomicBoolean recoveryPending = new AtomicBoolean();
    private final AtomicInteger startupRecoveryAttempts = new AtomicInteger();
    private final AtomicBoolean startupFailureReported = new AtomicBoolean();
    private volatile Runnable startupFailureHandler = () -> { };
    private volatile Consumer<FrameRecovery> frameRecoveryHandler;
    private final FrameProgress frames = new FrameProgress();

    /** Local Windows tabs can replace a frozen native surface independently of the session. */
    enum FrameRecovery { RELOAD, RECREATE, COMPATIBILITY }

    /** Readiness and timer heartbeats alone do not establish that the replacement can draw. */
    private static final class FrameProgress {
        private static final FrameRecovery[] STAGES = FrameRecovery.values();
        private int attempts;
        private long previousRaf;
        private int advances;

        synchronized void resetSamples() {
            previousRaf = 0;
            advances = 0;
        }

        synchronized void observe(long raf) {
            if (attempts == 0) {
                return;
            }
            // The client initializes raf to Date.now() even if a page never paints.
            // Require progress across two consecutive heartbeat intervals on this page.
            advances = previousRaf > 0 && raf > previousRaf ? advances + 1 : 0;
            previousRaf = raf;
            if (advances >= 2) {
                attempts = 0;
                resetSamples();
            }
        }

        synchronized FrameRecovery next() {
            return attempts < STAGES.length ? STAGES[attempts] : null;
        }

        synchronized boolean commit(FrameRecovery action) {
            if (next() != action) {
                return false;
            }
            attempts++;
            resetSamples();
            return true;
        }
    }

    private final JPanel mainPanel;
    private int windowId;
    private volatile int pageGeneration;
    private final BooleanSupplier browserAvailableCheck;
    private final Runnable onReloadWebview;
    private final Runnable onRecreateWebview;
    private final DisposedCheck disposedCheck;

    /**
     * Provides access to the current browser instance.
     */
    public interface BrowserProvider {
        JBCefBrowser getBrowser();
    }

    /**
     * Checks if the parent component has been disposed.
     */
    public interface DisposedCheck {
        boolean isDisposed();
    }

    /**
     * Checks if the backend is currently streaming.
     * During active streaming, JCEF IPC saturation is expected and reloading
     * the webview would destroy React state while the backend continues working.
     */
    public interface StreamActiveCheck {
        boolean isStreamActive();
    }

    public interface ReadyCheck {
        boolean isFrontendReady();
    }

    // Extended timeout during active streaming — IPC saturation is expected
    // when pushing large message payloads.  Reloading would destroy React state
    // and the backend would continue pushing to a blank page.
    private static final long STREAMING_HEARTBEAT_TIMEOUT_MS = 180_000L; // 3 minutes

    private final StreamActiveCheck streamActiveCheck;
    private final ReadyCheck readyCheck;
    private final LongSupplier currentTimeMillis;
    private final Consumer<Runnable> recoveryExecutor;
    private final BooleanSupplier recoveryAllowed;

    public WebviewWatchdog(
            JPanel mainPanel,
            BrowserProvider browserProvider,
            Runnable onReloadWebview,
            Runnable onRecreateWebview,
            DisposedCheck disposedCheck,
            StreamActiveCheck streamActiveCheck,
            ReadyCheck readyCheck
    ) {
        this(mainPanel, browserProvider, onReloadWebview, onRecreateWebview,
                disposedCheck, streamActiveCheck, readyCheck, () -> true);
    }

    public WebviewWatchdog(
            JPanel mainPanel,
            BrowserProvider browserProvider,
            Runnable onReloadWebview,
            Runnable onRecreateWebview,
            DisposedCheck disposedCheck,
            StreamActiveCheck streamActiveCheck,
            ReadyCheck readyCheck,
            BooleanSupplier recoveryAllowed
    ) {
        this(
                mainPanel,
                () -> browserProvider.getBrowser() != null,
                onReloadWebview,
                onRecreateWebview,
                disposedCheck,
                streamActiveCheck,
                readyCheck,
                System::currentTimeMillis,
                runnable -> ApplicationManager.getApplication().invokeLater(runnable),
                recoveryAllowed
        );
    }

    WebviewWatchdog(
            JPanel mainPanel,
            BooleanSupplier browserAvailableCheck,
            Runnable onReloadWebview,
            Runnable onRecreateWebview,
            DisposedCheck disposedCheck,
            StreamActiveCheck streamActiveCheck,
            ReadyCheck readyCheck,
            LongSupplier currentTimeMillis,
            Consumer<Runnable> recoveryExecutor
    ) {
        this(mainPanel, browserAvailableCheck, onReloadWebview, onRecreateWebview,
                disposedCheck, streamActiveCheck, readyCheck, currentTimeMillis, recoveryExecutor, () -> true);
    }

    WebviewWatchdog(
            JPanel mainPanel,
            BooleanSupplier browserAvailableCheck,
            Runnable onReloadWebview,
            Runnable onRecreateWebview,
            DisposedCheck disposedCheck,
            StreamActiveCheck streamActiveCheck,
            ReadyCheck readyCheck,
            LongSupplier currentTimeMillis,
            Consumer<Runnable> recoveryExecutor,
            BooleanSupplier recoveryAllowed
    ) {
        this.mainPanel = mainPanel;
        this.browserAvailableCheck = browserAvailableCheck;
        this.onReloadWebview = onReloadWebview;
        this.onRecreateWebview = onRecreateWebview;
        this.disposedCheck = disposedCheck;
        this.streamActiveCheck = streamActiveCheck;
        this.readyCheck = readyCheck;
        this.currentTimeMillis = currentTimeMillis;
        this.recoveryExecutor = recoveryExecutor;
        this.recoveryAllowed = recoveryAllowed;
        long now = currentTimeMillis.getAsLong();
        this.lastHeartbeatAtMs = now;
        this.lastReceivedHeartbeatAtMs = now;
        this.lastResumeAtMs = now - MIN_RESUME_INTERVAL_MS;
        this.lastRafAtMs = now;
    }

    /** Sets the non-destructive notice shown if the final startup recovery also times out. */
    public void setStartupFailureHandler(Runnable handler) {
        this.startupFailureHandler = java.util.Objects.requireNonNull(handler);
    }

    /** Match delayed frame reports to the same window's initialization and activation logs. */
    public void setWindowId(int windowId) {
        this.windowId = windowId;
    }

    /** Associates health diagnostics with the page currently owned by this window. */
    public void setPageGeneration(int pageGeneration) {
        this.pageGeneration = pageGeneration;
    }

    /** Enable bounded frame recovery only on hosts that own a local Windows browser. */
    void setFrameRecoveryHandler(Consumer<FrameRecovery> handler) {
        this.frameRecoveryHandler = handler;
    }

    /** Saving a draft is asynchronous. Recheck the live page before spending a recovery attempt. */
    boolean commitFrameRecovery(FrameRecovery action) {
        long now = currentTimeMillis.getAsLong();
        long timeout = heartbeatTimeoutMs(true, streamActiveCheck.isStreamActive());
        if (disposedCheck.isDisposed() || !readyCheck.isFrontendReady() || !mainPanel.isShowing()
                || !observeWindowActivation(now) || !"visible".equals(lastVisibility)
                || terminatedPage.get() != null || now - lastHeartbeatAtMs > timeout
                || now - Math.max(lastRafAtMs, rafTrustedSinceMs) <= timeout
                || !frames.commit(action)) {
            return false;
        }
        LOG.warn("[WebviewWatchdog] Recovering stalled surface. reason=frame_timeout, timeoutMs="
                + timeout + ", action=" + action + ", " + describeHealth());
        // Preserve the existing startup escalation if this reload never reaches frontend_ready.
        stallCount = action == FrameRecovery.RELOAD ? 1 : 0;
        lastRecoveryAtMs = now;
        resetTimestamps();
        return true;
    }

    /**
     * Start the watchdog scheduler.
     */
    public void start() {
        if (watchdogFuture != null) {
            return;
        }

        watchdogFuture = AppExecutorUtil.getAppScheduledExecutorService().scheduleWithFixedDelay(() -> {
            try {
                checkHealth();
            } catch (Exception e) {
                LOG.debug("[WebviewWatchdog] Unexpected error: " + e.getMessage(), e);
            }
        }, WATCHDOG_INTERVAL_MS, WATCHDOG_INTERVAL_MS, TimeUnit.MILLISECONDS);
    }

    /**
     * Stop the watchdog scheduler.
     */
    public void stop() {
        terminatedPage.set(null);
        if (watchdogFuture != null) {
            watchdogFuture.cancel(true);
            watchdogFuture = null;
        }
    }

    /**
     * Handle a heartbeat message from the webview.
     * @return whether the caller should reconcile a transport gap of at least three missing
     *         heartbeat intervals now; see {@link #takePendingResume(long)}
     */
    public synchronized boolean handleHeartbeat(String content) {
        terminatedPage.set(null);
        long now = currentTimeMillis.getAsLong();
        // Health resets on tab activation must not hide a transport gap from session recovery.
        if (now - lastReceivedHeartbeatAtMs >= HEARTBEAT_RESUME_GAP_MS) {
            resumePending = true;
        }
        lastReceivedHeartbeatAtMs = now;
        lastHeartbeatAtMs = now;

        if (content == null || content.isEmpty()) {
            lastRafAtMs = now;
            lastVisibility = null;
            return takePendingResume(now);
        }

        try {
            JsonObject json = new Gson().fromJson(content, JsonObject.class);
            if (json != null) {
                if (json.has("snapshotSequence") && json.has("snapshotMs")) {
                    this.lastSnapshotTiming = new SnapshotTiming(
                            json.get("snapshotSequence").getAsLong(),
                            json.get("snapshotMs").getAsDouble());
                }
                long reportedRafAtMs = now;
                boolean newFrame = false;
                if (json.has("raf") && json.has("ts")) {
                    long clientRafAtMs = json.get("raf").getAsLong();
                    // Both values come from the client; comparing its wall clock to the Host's
                    // makes healthy remote pages look frozen when the clocks differ.
                    long renderAgeMs = Math.max(0L, json.get("ts").getAsLong() - clientRafAtMs);
                    reportedRafAtMs = now - renderAgeMs;
                    newFrame = clientRafAtMs != this.lastClientRafAtMs;
                    this.lastClientRafAtMs = clientRafAtMs;
                }
                boolean wasHidden = lastVisibility != null && !"visible".equals(lastVisibility);
                if (json.has("visibility")) {
                    lastVisibility = json.get("visibility").getAsString();
                }
                boolean active = observeWindowActivation(now);
                lastRafAtMs = effectiveRafAtMs(reportedRafAtMs, wasHidden, now);
                if (newFrame && active && this.mainPanel.isShowing() && "visible".equals(this.lastVisibility)
                        && reportedRafAtMs > this.lastWindowActivationAtMs) {
                    this.activationGraceUsed = false;
                }
                if (frameRecoveryHandler != null) {
                    if (active && mainPanel.isShowing() && "visible".equals(lastVisibility)
                            && readyCheck.isFrontendReady() && json.has("raf") && json.has("ts")
                            && now - reportedRafAtMs < HEARTBEAT_RESUME_GAP_MS) {
                        frames.observe(json.get("raf").getAsLong());
                    } else {
                        frames.resetSamples();
                    }
                }
            }
        } catch (Exception ignored) {
            // Non-JSON heartbeat payload (backward compatibility)
            lastRafAtMs = now;
        }
        return takePendingResume(now);
    }

    boolean isContainingWindowActive() {
        Window window = SwingUtilities.getWindowAncestor(mainPanel);
        return window == null || window.isActive();
    }

    /**
     * An inactive window's compositor may stop producing frames, so render age is only charged
     * while the window is active: the clock pauses on deactivation and, on reactivation, resumes
     * with the stall already accrued while active, so window switching cannot hide a frozen page.
     */
    private synchronized boolean observeWindowActivation(long now) {
        boolean active = isContainingWindowActive();
        if (!active) {
            if (windowInactiveSinceMs < 0) {
                windowInactiveSinceMs = now;
            }
        } else if (windowInactiveSinceMs >= 0) {
            // An explicit activation may already have granted a newer render window.
            if (this.rafTrustedSinceMs <= this.windowInactiveSinceMs) {
                long activeStallMs = Math.max(0L,
                        this.windowInactiveSinceMs - Math.max(this.lastRafAtMs, this.rafTrustedSinceMs));
                this.rafTrustedSinceMs = now - activeStallMs;
            }
            windowInactiveSinceMs = -1L;
        }
        return active;
    }

    /**
     * A hidden page does not run requestAnimationFrame, so its render age says nothing about
     * health. Staleness only counts from the moment the page became visible: the first visible
     * heartbeat can be sent before the first frame, carrying a render time from before the hide.
     */
    private long effectiveRafAtMs(long reportedRafAtMs, boolean resumed, long now) {
        boolean visible = lastVisibility == null || "visible".equals(lastVisibility);
        if (!visible) {
            return now;
        }
        if (resumed) {
            rafTrustedSinceMs = now;
        }
        return Math.max(reportedRafAtMs, rafTrustedSinceMs);
    }

    /**
     * Chromium wakes a page hidden for minutes about once a minute, so a hidden page's gaps are
     * throttling rather than outages: the gap stays pending until a visible heartbeat. Gaps
     * during the interval after a resume are reconciled together when it ends.
     */
    private boolean takePendingResume(long now) {
        boolean visible = lastVisibility == null || "visible".equals(lastVisibility);
        if (!resumePending || !visible || now - lastResumeAtMs < MIN_RESUME_INTERVAL_MS) {
            return false;
        }
        resumePending = false;
        lastResumeAtMs = now;
        return true;
    }

    /**
     * Reset heartbeat timestamps (e.g., after a recovery action).
     */
    public synchronized void resetTimestamps() {
        frames.resetSamples();
        long now = currentTimeMillis.getAsLong();
        lastHeartbeatAtMs = now;
        lastRafAtMs = now;
        rafTrustedSinceMs = now;
        lastVisibility = null;
        this.activationGraceUsed = false;
        this.lastWindowActivationAtMs = -1L;
        this.lastClientRafAtMs = Long.MIN_VALUE;
        this.lastSnapshotTiming = null;
    }

    /** Resets health and recovery tracking for a page that completed its frontend handshake. */
    public void markFrontendReady() {
        terminatedPage.set(null);
        resetTimestamps();
        lastReceivedHeartbeatAtMs = currentTimeMillis.getAsLong();
        // frontend_ready replays the whole session into the new page.
        resumePending = false;
        resetRecoveryState();
    }

    /** Give an activated tab one heartbeat window before evaluating stale metadata. */
    public void markTabActivated() {
        resetTimestamps();
        resetRecoveryState();
        if (terminatedPage.get() != null) {
            scheduleRecoveryCheck();
        }
    }

    /** Gives a ready window one health interval to resume without refilling its recovery budget. */
    public synchronized void markWindowActivated() {
        if (!this.readyCheck.isFrontendReady() || !this.mainPanel.isShowing() || !this.isContainingWindowActive()) {
            return;
        }
        long now = this.currentTimeMillis.getAsLong();
        if (!this.activationGraceUsed) {
            this.lastHeartbeatAtMs = now;
            this.rafTrustedSinceMs = now;
            this.activationGraceUsed = true;
        }
        this.lastWindowActivationAtMs = now;
    }

    /** A timer heartbeat alone cannot confirm a frame since the last activation. */
    public boolean hasVisibleFrameSinceActivation() {
        return "visible".equals(lastVisibility) && lastRafAtMs > rafTrustedSinceMs;
    }

    void rendererTerminated(BooleanSupplier stillCurrent) {
        // Unready pages already have a short, bounded startup recovery policy.
        if (disposedCheck.isDisposed() || !readyCheck.isFrontendReady()) { return; }
        terminatedPage.set(stillCurrent);
        scheduleRecoveryCheck();
    }

    String describeHealth() {
        long now = currentTimeMillis.getAsLong();
        String visibility = lastVisibility;
        SnapshotTiming timing = this.lastSnapshotTiming;
        return "frontendReady=" + readyCheck.isFrontendReady()
                + ", streaming=" + streamActiveCheck.isStreamActive()
                + ", visibility=" + (visibility == null ? "unknown" : "visible".equals(visibility) ? "visible" : "hidden")
                + ", heartbeatAgeMs=" + (now - lastReceivedHeartbeatAtMs)
                + ", rafAgeMs=" + (now - Math.max(lastRafAtMs, rafTrustedSinceMs))
                + ", windowId=" + this.windowId
                + ", pageGeneration=" + this.pageGeneration
                + ", windowActive=" + this.isContainingWindowActive()
                + (timing != null ? ", snapshotSequence=" + timing.sequence()
                        + ", snapshotMs=" + timing.ms() : "");
    }

    void checkHealth() {
        if (disposedCheck.isDisposed()) { return; }
        if (terminatedPage.get() != null) {
            if (mainPanel.isShowing()) {
                scheduleRecoveryCheck();
            }
            return;
        }
        boolean frontendReady = readyCheck.isFrontendReady();

        long now = currentTimeMillis.getAsLong();
        long heartbeatAgeMs = now - lastHeartbeatAtMs;

        boolean visible = lastVisibility == null || "visible".equals(lastVisibility);
        boolean windowActive = observeWindowActivation(now);
        long rafAgeMs = now - Math.max(lastRafAtMs, rafTrustedSinceMs);
        if (!shouldMonitor(frontendReady, mainPanel.isShowing(), visible)) {
            return;
        }

        long recoveryCooldownMs = recoveryCooldownMs(frontendReady);
        if (now - lastRecoveryAtMs < recoveryCooldownMs) {
            return;
        }

        // During active streaming, JCEF IPC saturation is expected with large payloads.
        // Use a much longer timeout to avoid destroying React state unnecessarily.
        // Reloading during streaming causes "fake death": backend continues working
        // but the webview shows empty content because streaming state is lost.
        boolean streaming = streamActiveCheck.isStreamActive();
        long effectiveTimeoutMs = heartbeatTimeoutMs(frontendReady, streaming);

        boolean stalled = heartbeatAgeMs > effectiveTimeoutMs || (windowActive && rafAgeMs > effectiveTimeoutMs);
        if (!stalled) {
            // Record a visible stall even when the page recovers before the streaming timeout.
            boolean delayed = frontendReady && windowActive
                    && Math.max(heartbeatAgeMs, rafAgeMs) >= HEARTBEAT_RESUME_GAP_MS;
            if (delayed && !delayReported) {
                LOG.info("[WebviewWatchdog] delayed, timeoutMs=" + effectiveTimeoutMs + ", " + describeHealth());
            }
            delayReported = delayed;
            if (frontendReady) {
                this.stallCount = 0;
            }
            return;
        }

        if (frameRecoveryHandler != null && frontendReady && heartbeatAgeMs <= effectiveTimeoutMs
                && frames.next() == null) {
            return;
        }
        scheduleRecoveryCheck();
    }

    boolean tryAcquireRecoveryPermit(boolean frontendReady) {
        if (frontendReady) {
            return true;
        }

        while (true) {
            int attempts = startupRecoveryAttempts.get();
            if (attempts >= MAX_STARTUP_RECOVERY_ATTEMPTS) {
                return false;
            }
            if (startupRecoveryAttempts.compareAndSet(attempts, attempts + 1)) {
                return true;
            }
        }
    }

    /** Charges a reload that never started to the ordinary bounded startup recovery state. */
    boolean tryStartReloadRecreation() {
        if (this.disposedCheck.isDisposed() || this.readyCheck.isFrontendReady()
                || !this.recoveryAllowed.getAsBoolean() || !this.tryAcquireRecoveryPermit(false)) {
            return false;
        }
        long now = this.currentTimeMillis.getAsLong();
        this.lastRecoveryAtMs = now;
        this.lastHeartbeatAtMs = now;
        this.lastRafAtMs = now;
        this.stallCount = 0;
        return true;
    }

    private void resetRecoveryState() {
        stallCount = 0;
        lastRecoveryAtMs = 0L;
        startupRecoveryAttempts.set(0);
        this.startupFailureReported.set(false);
    }

    static long heartbeatTimeoutMs(boolean frontendReady, boolean streaming) {
        if (!frontendReady) {
            return STARTUP_READY_TIMEOUT_MS;
        }
        return streaming ? STREAMING_HEARTBEAT_TIMEOUT_MS : HEARTBEAT_TIMEOUT_MS;
    }

    static long recoveryCooldownMs(boolean frontendReady) {
        return frontendReady ? RECOVERY_COOLDOWN_MS : STARTUP_RECOVERY_COOLDOWN_MS;
    }

    static boolean shouldMonitor(boolean frontendReady,
                                 boolean panelShowing,
                                 boolean pageVisible) {
        // A hidden JCEF page cannot advance requestAnimationFrame or complete
        // frontend startup reliably. Treat visibility as a lifecycle gate for
        // both startup and runtime health checks; tab activation resets the
        // timestamps before monitoring resumes.
        // Window activity only pauses the render-age test; heartbeats are checked regardless.
        return panelShowing && pageVisible;
    }

    private void scheduleRecoveryCheck() {
        if (!recoveryPending.compareAndSet(false, true)) {
            return;
        }
        try {
            recoveryExecutor.accept(() -> {
                try {
                    executeRecoveryIfStillRequired();
                } finally {
                    recoveryPending.set(false);
                }
            });
        } catch (RuntimeException e) {
            recoveryPending.set(false);
            throw e;
        }
    }

    private void executeRecoveryIfStillRequired() {
        if (disposedCheck.isDisposed()) { return; }
        boolean frontendReady = readyCheck.isFrontendReady();
        BooleanSupplier exit = terminatedPage.get();
        if (exit != null && (!frontendReady || !exit.getAsBoolean())) {
            terminatedPage.compareAndSet(exit, null);
            return;
        }
        // A dead renderer cannot send another visibility update. Swing still gates hidden tabs.
        boolean visible = exit != null || lastVisibility == null || "visible".equals(lastVisibility);
        long now = currentTimeMillis.getAsLong();
        boolean windowActive = observeWindowActivation(now);
        if (!shouldMonitor(frontendReady, mainPanel.isShowing(), visible)) {
            return;
        }

        if (exit == null && now - lastRecoveryAtMs < recoveryCooldownMs(frontendReady)) {
            return;
        }
        long heartbeatAgeMs = now - lastHeartbeatAtMs;
        long rafAgeMs = now - Math.max(lastRafAtMs, rafTrustedSinceMs);
        long effectiveTimeoutMs = heartbeatTimeoutMs(
                frontendReady, streamActiveCheck.isStreamActive());
        if (exit == null && heartbeatAgeMs <= effectiveTimeoutMs && (!windowActive || rafAgeMs <= effectiveTimeoutMs)) {
            // A heartbeat before readiness must not turn a failed reload into another reload.
            if (frontendReady) {
                this.stallCount = 0;
            }
            return;
        }
        // Preparing or quarantined browsers cannot be recreated. A skipped request must
        // leave the startup budget, escalation stage and cooldown untouched.
        if (!recoveryAllowed.getAsBoolean()) { return; }
        if (exit != null) {
            // Unlike normal startup bookkeeping, this limit survives readiness and tab switches.
            if (now - lastRendererRecoveryAtMs < RECOVERY_COOLDOWN_MS
                    || !terminatedPage.compareAndSet(exit, null)) { return; }
            lastRendererRecoveryAtMs = now;
        }
        if (!tryAcquireRecoveryPermit(frontendReady)) {
            // Give the last replacement its own startup window before reporting failure. The
            // browser and fallback bridge retries stay alive so late readiness can still win.
            if (!frontendReady && this.startupFailureReported.compareAndSet(false, true)) {
                this.startupFailureHandler.run();
            }
            return;
        }

        Consumer<FrameRecovery> frameHandler = frameRecoveryHandler;
        if (frameHandler != null && exit == null && frontendReady && heartbeatAgeMs <= effectiveTimeoutMs
                && browserAvailableCheck.getAsBoolean()) {
            FrameRecovery frameAction = frames.next();
            if (frameAction != null) {
                frameHandler.accept(frameAction);
            }
            return;
        }
        stallCount += 1;
        String reason = exit != null ? "renderer_terminated"
                : heartbeatAgeMs > effectiveTimeoutMs ? "heartbeat_timeout" : "frame_timeout";
        LOG.warn("[WebviewWatchdog] Webview appears stalled (" + stallCount
                + "), attempting recovery. reason=" + reason + ", timeoutMs=" + effectiveTimeoutMs
                + ", " + describeHealth());

        lastRecoveryAtMs = now;
        lastHeartbeatAtMs = now;
        lastRafAtMs = now;

        if (stallCount <= 1 && browserAvailableCheck.getAsBoolean()) {
            onReloadWebview.run();
        } else {
            onRecreateWebview.run();
            stallCount = 0;
        }

        if (!frontendReady && startupRecoveryAttempts.get() == MAX_STARTUP_RECOVERY_ATTEMPTS) {
            LOG.warn("[WebviewWatchdog] Startup recovery limit reached; "
                    + "waiting for frontend readiness or tab activation before retrying");
        }
    }
}
