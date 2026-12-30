package com.github.claudecodegui.provider.common;

import com.github.claudecodegui.bridge.BridgeDirectoryResolver;
import com.github.claudecodegui.bridge.EnvironmentConfigurator;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.ClaudeCliPathHandler;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.diagnostic.Logger;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;

/**
 * Manages a long-running Node.js daemon process for AI SDK communication.
 *
 * Instead of spawning a new Node.js process per request (which adds ~5-10s of
 * overhead due to SDK loading), this class maintains a single daemon process
 * that pre-loads the SDK once and handles multiple requests via NDJSON over stdin/stdout.
 *
 * Protocol:
 * - Java writes JSON requests to daemon's stdin (one per line)
 * - Daemon writes JSON responses to stdout (one per line, tagged with request ID)
 * - Daemon lifecycle events have type="daemon"
 * - Command output lines have an "id" field matching the request
 * - Command completion is signaled by {"id":"X","done":true}
 */
public class DaemonBridge {

    private static final Logger LOG = Logger.getInstance(DaemonBridge.class);
    private static final String DAEMON_SCRIPT = "daemon.js";
    private static final String CLAUDE_FOLLOW_UP_ACTIVITY = "claude_follow_up_activity";
    private static final long DAEMON_START_TIMEOUT_MS = 30_000;
    private static final long HEARTBEAT_INTERVAL_MS = 15_000;
    private static final long HEARTBEAT_TIMEOUT_MS = 45_000; // 3 missed heartbeats = dead
    private static final long ACTIVE_REQUEST_HEARTBEAT_TIMEOUT_MS = 180_000;
    private static final long HEARTBEAT_PROBE_TIMEOUT_MS = HEARTBEAT_INTERVAL_MS * 2;
    private static final long HEARTBEAT_SCHEDULER_GAP_MS = HEARTBEAT_INTERVAL_MS + 5_000;
    private static final int MAX_RESTART_ATTEMPTS = 3;
    private static final long RESTART_WINDOW_MS = 30_000; // Reset restart counter after this period of stability
    private static final int STDERR_RING_CAPACITY = 40;

    private final NodeDetector nodeDetector;
    private final BridgeDirectoryResolver directoryResolver;
    private final EnvironmentConfigurator envConfigurator;
    private final TimeSource timeSource;
    private final DaemonProcessLauncher processLauncher;
    private final DaemonLifecycleHooks lifecycleHooks;
    private final long heartbeatIntervalMs;
    private final Consumer<Map<String, String>> customEnvConfigurator;
    // Daemon process state. Every asynchronous callback is scoped to one context.
    private volatile DaemonGenerationContext daemonContext;
    private final AtomicLong daemonGenerationCounter = new AtomicLong(0);
    // Guarded by startLock. Explicit stop intent always outranks auto-restart.
    private boolean restartInProgress;
    private boolean desiredRunning;
    private long stopEpoch;
    private volatile boolean idleRetired;
    private final AtomicLong startAttemptCounter = new AtomicLong(0);
    private StartAttempt activeStartAttempt;
    private final AtomicLong requestIdCounter = new AtomicLong(0);
    private final AtomicInteger restartAttempts = new AtomicInteger(0);
    private final Object startLock = new Object();

    // Lifecycle listener
    private volatile DaemonLifecycleListener lifecycleListener;
    private volatile String launchedNodePath;

    // Event listeners for custom daemon events. CopyOnWriteArrayList allows safe
    // iteration during dispatch while listeners may be added/removed concurrently.
    private final List<DaemonEventListener> eventListeners = new CopyOnWriteArrayList<>();

    public DaemonBridge(
            NodeDetector nodeDetector,
            BridgeDirectoryResolver directoryResolver,
            EnvironmentConfigurator envConfigurator
    ) {
        this(nodeDetector, directoryResolver, envConfigurator, (Consumer<Map<String, String>>) null);
    }

    public DaemonBridge(
            NodeDetector nodeDetector,
            BridgeDirectoryResolver directoryResolver,
            EnvironmentConfigurator envConfigurator,
            Consumer<Map<String, String>> customEnvConfigurator
    ) {
        this(nodeDetector, directoryResolver, envConfigurator, TimeSource.system(), null, null, HEARTBEAT_INTERVAL_MS, customEnvConfigurator);
    }

    DaemonBridge(
            NodeDetector nodeDetector,
            BridgeDirectoryResolver directoryResolver,
            EnvironmentConfigurator envConfigurator,
            TimeSource timeSource
    ) {
        this(nodeDetector, directoryResolver, envConfigurator, timeSource, null, null);
    }

    DaemonBridge(
            NodeDetector nodeDetector,
            BridgeDirectoryResolver directoryResolver,
            EnvironmentConfigurator envConfigurator,
            TimeSource timeSource,
            DaemonProcessLauncher processLauncher,
            DaemonLifecycleHooks lifecycleHooks
    ) {
        this(
                nodeDetector,
                directoryResolver,
                envConfigurator,
                timeSource,
                processLauncher,
                lifecycleHooks,
                HEARTBEAT_INTERVAL_MS,
                null);
    }

    DaemonBridge(
            NodeDetector nodeDetector,
            BridgeDirectoryResolver directoryResolver,
            EnvironmentConfigurator envConfigurator,
            TimeSource timeSource,
            DaemonProcessLauncher processLauncher,
            DaemonLifecycleHooks lifecycleHooks,
            long heartbeatIntervalMs,
            Consumer<Map<String, String>> customEnvConfigurator
    ) {
        this.nodeDetector = nodeDetector;
        this.directoryResolver = directoryResolver;
        this.envConfigurator = envConfigurator;
        this.timeSource = timeSource;
        this.processLauncher = processLauncher != null
                ? processLauncher : this::launchConfiguredDaemon;
        this.lifecycleHooks = lifecycleHooks != null
                ? lifecycleHooks : DaemonLifecycleHooks.NO_OP;
        this.heartbeatIntervalMs = heartbeatIntervalMs;
        this.customEnvConfigurator = customEnvConfigurator;
    }

    // =========================================================================
    // Lifecycle
    // =========================================================================

    /**
     * Start the daemon process. Blocks until the daemon signals "ready"
     * or the timeout expires.
     *
     * @return true if daemon started successfully
     */
    public boolean start() {
        StartAttempt attempt;
        boolean ownsAttempt;
        synchronized (startLock) {
            if (activeStartAttempt != null) {
                attempt = activeStartAttempt;
                ownsAttempt = false;
            } else {
                DaemonGenerationContext existingContext = daemonContext;
                if (existingContext != null && existingContext.isActive()) {
                    if (existingContext.isStartupPublished()
                            && existingContext.process.isAlive()) {
                        LOG.info("[DaemonBridge] Daemon already running");
                        return true;
                    }
                    LOG.info("[DaemonBridge] Existing daemon generation still owns lifecycle "
                            + "cleanup; refusing to replace generation="
                            + existingContext.generation);
                    return false;
                }
                if (restartInProgress) {
                    LOG.info("[DaemonBridge] Daemon restart cleanup is still in progress");
                    return false;
                }
                desiredRunning = true;
                attempt = reserveStartAttemptLocked();
                ownsAttempt = true;
            }
        }
        return ownsAttempt ? executeStartAttempt(attempt) : attempt.awaitResult();
    }

    private StartAttempt reserveStartAttemptLocked() {
        StartAttempt attempt = new StartAttempt(
                startAttemptCounter.incrementAndGet(), stopEpoch);
        activeStartAttempt = attempt;
        return attempt;
    }

    private boolean executeStartAttempt(StartAttempt attempt) {
        DaemonGenerationContext startedContext = null;
        Process startedProcess = null;
        try {
            synchronized (startLock) {
                if (!isStartAttemptCurrentLocked(attempt)) {
                    attempt.complete(false);
                    return false;
                }
            }

            startedProcess = processLauncher.launch();
            BufferedWriter startedStdin = new BufferedWriter(
                    new OutputStreamWriter(startedProcess.getOutputStream(), StandardCharsets.UTF_8));
            long startedGeneration = daemonGenerationCounter.incrementAndGet();
            long startedWallTime = timeSource.currentTimeMillis();
            long startedNanos = timeSource.nanoTime();
            startedContext = new DaemonGenerationContext(
                    startedProcess,
                    startedStdin,
                    startedGeneration,
                    startedWallTime,
                    startedNanos);

            synchronized (startLock) {
                if (!isStartAttemptCurrentLocked(attempt)) {
                    startedContext.stop();
                    destroyProcess(startedProcess);
                    attempt.complete(false);
                    return false;
                }
                daemonContext = startedContext;
                attempt.context = startedContext;
            }

            LOG.info("[DaemonBridge] Daemon process started, PID: " + startedProcess.pid()
                    + ", generation=" + startedGeneration
                    + ", startAttempt=" + attempt.id);

            startReaderThread(startedContext);
            startStderrReaderThread(startedContext);

            boolean ready = awaitDaemonReady(attempt, startedContext);
            if (!ready) {
                String failurePhase = startedProcess.isAlive()
                        ? "ready_timeout" : "exited_before_ready";
                logDaemonStartupFailure(startedContext, failurePhase);
                LOG.warn("[DaemonBridge] Daemon failed to signal ready for startAttempt="
                        + attempt.id);
                failStartAttempt(attempt, startedContext, startedProcess);
                return false;
            }

            startHeartbeatThread(startedContext);
            synchronized (startLock) {
                if (!isStartAttemptCurrentLocked(attempt)
                        || daemonContext != startedContext
                        || !startedContext.isActive()
                        || !startedProcess.isAlive()) {
                    failStartAttemptLocked(attempt, startedContext);
                    destroyProcess(startedProcess);
                    return false;
                }
                startedContext.publishStartup();
                idleRetired = false;
                activeStartAttempt = null;
                attempt.complete(true);
            }

            LOG.info("[DaemonBridge] Daemon is ready. SDK preloaded: "
                    + startedContext.sdkPreloaded.get());
            return true;
        } catch (Exception e) {
            LOG.error("[DaemonBridge] Failed to start daemon", e);
            failStartAttempt(attempt, startedContext, startedProcess);
            return false;
        }
    }

    private boolean awaitDaemonReady(
            StartAttempt attempt,
            DaemonGenerationContext context
    ) throws InterruptedException {
        long startWaitNanos = timeSource.nanoTime();
        while (elapsedMillis(timeSource.nanoTime(), startWaitNanos)
                < DAEMON_START_TIMEOUT_MS) {
            if (context.readyLatch.await(200, TimeUnit.MILLISECONDS)) {
                return context.isActive() && context.process.isAlive();
            }
            synchronized (startLock) {
                if (!isStartAttemptCurrentLocked(attempt)
                        || daemonContext != context
                        || !context.isActive()
                        || !context.process.isAlive()) {
                    return false;
                }
            }
        }
        return false;
    }

    private void failStartAttempt(
            StartAttempt attempt,
            DaemonGenerationContext context,
            Process process
    ) {
        synchronized (startLock) {
            failStartAttemptLocked(attempt, context);
        }
        destroyProcess(process);
    }

    private void failStartAttemptLocked(
            StartAttempt attempt,
            DaemonGenerationContext context
    ) {
        if (context != null && !context.isStartupPublished()) {
            context.stop();
        }
        if (activeStartAttempt == attempt) {
            activeStartAttempt = null;
            if (stopEpoch == attempt.stopEpoch) {
                desiredRunning = false;
            }
        }
        attempt.complete(false);
    }

    private boolean isStartAttemptCurrentLocked(StartAttempt attempt) {
        return desiredRunning
                && stopEpoch == attempt.stopEpoch
                && activeStartAttempt == attempt
                && !attempt.isCancelled();
    }

    private static void destroyProcess(Process process) {
        if (process != null && process.isAlive()) {
            process.destroyForcibly();
        }
    }

    /** Node executable of the latest launch; a running daemon keeps it even after the setting changes. */
    public String getLaunchedNodePath() {
        return this.launchedNodePath;
    }

    /** WSL distro this daemon generation reported at startup, or null outside WSL. */
    public String getWslDistro() {
        DaemonGenerationContext context = this.daemonContext;
        return context == null ? null : context.wslDistro;
    }

    private Process launchConfiguredDaemon() throws IOException {
        File bridgeDir = directoryResolver.findSdkDir();
        if (bridgeDir == null) {
            throw new IOException("Bridge directory not found");
        }

        File daemonScript = new File(bridgeDir, DAEMON_SCRIPT);
        if (!daemonScript.exists()) {
            throw new IOException("daemon.js not found at: " + daemonScript.getAbsolutePath());
        }

        String nodePath = nodeDetector.findNodeExecutable();
        if (nodePath == null) {
            throw new IOException("Node.js not found");
        }
        this.launchedNodePath = nodePath;

        List<String> daemonCmd = NodeDetector.buildNodeScriptCommand(
                nodePath, daemonScript.getAbsolutePath());
        ProcessBuilder processBuilder = new ProcessBuilder(daemonCmd);
        processBuilder.directory(bridgeDir);
        envConfigurator.updateProcessEnvironment(processBuilder, nodePath);
        if (customEnvConfigurator != null) {
            customEnvConfigurator.accept(processBuilder.environment());
        }

        Map<String, String> environment = processBuilder.environment();
        String claudeCliPath = PropertiesComponent.getInstance()
                .getValue(ClaudeCliPathHandler.CLAUDE_CLI_PATH_PROPERTY_KEY);
        if (claudeCliPath != null && !claudeCliPath.trim().isEmpty()) {
            environment.put("CLAUDE_CODE_PATH", claudeCliPath.trim());
            LOG.info("[DaemonBridge] Using custom Claude CLI: " + claudeCliPath.trim());
        }

        processBuilder.redirectErrorStream(false);
        Process process = processBuilder.start();
        LOG.info("[DaemonBridge] Daemon process launched, PID: " + process.pid()
                + ", cmd: " + String.join(" ", daemonCmd)
                + ", cwd: " + bridgeDir.getAbsolutePath());
        return process;
    }

    /**
     * Stop the daemon process gracefully.
     */
    public void stop() {
        stop(false);
    }

    /** Let the daemon close its managed CLI processes before forcing it to exit. */
    public void stopGracefully() {
        stop(true);
    }

    private void stop(boolean awaitShutdown) {
        LOG.info("[DaemonBridge] Stopping daemon...");
        DaemonGenerationContext context;
        synchronized (startLock) {
            desiredRunning = false;
            stopEpoch++;
            idleRetired = false;
            StartAttempt startAttempt = activeStartAttempt;
            activeStartAttempt = null;
            if (startAttempt != null) {
                startAttempt.cancel();
            }
            context = daemonContext;
            if (context != null) {
                context.stop();
            }
        }
        if (context == null) {
            return;
        }

        synchronized (context) {
            this.releaseRuntimeActivity(context);
        }

        // Cancel all pending requests
        for (RequestHandler handler : context.drainRequests()) {
            handler.onError("Daemon stopped");
        }

        // Send shutdown command before closing stdin (allows daemon to flush)
        try {
            JsonObject shutdown = new JsonObject();
            shutdown.addProperty("id", "shutdown");
            shutdown.addProperty("method", "shutdown");
            synchronized (context.stdin) {
                context.stdin.write(shutdown.toString());
                context.stdin.newLine();
                context.stdin.flush();
            }
        } catch (IOException e) {
            LOG.debug("[DaemonBridge] Error sending shutdown command: " + e.getMessage());
        }

        if (awaitShutdown && context.process.isAlive()) {
            try {
                context.process.waitFor(4, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        // Close stdin (triggers daemon shutdown if command wasn't received)
        try {
            context.stdin.close();
        } catch (IOException e) {
            LOG.debug("[DaemonBridge] Error closing stdin: " + e.getMessage());
        }

        // Kill process if still alive and wait for termination
        if (context.process.isAlive()) {
            if (awaitShutdown) {
                context.process.descendants().forEach(ProcessHandle::destroyForcibly);
            }
            context.process.destroyForcibly();
            try {
                context.process.waitFor(3, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        // Interrupt and join threads
        if (context.readerThread != null && context.readerThread != Thread.currentThread()) {
            context.readerThread.interrupt();
            try {
                context.readerThread.join(2000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
        if (context.heartbeatThread != null && context.heartbeatThread != Thread.currentThread()) {
            context.heartbeatThread.interrupt();
            try {
                context.heartbeatThread.join(2000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        LOG.info("[DaemonBridge] Daemon stopped");
    }

    /**
     * Send an abort command to cancel the currently executing request.
     * The abort bypasses the daemon's command queue and is processed immediately.
     * Also completes all pending request futures so Java-side blocking calls unblock.
     */
    public void sendAbort() {
        DaemonGenerationContext context = daemonContext;
        // Send abort command to daemon so it stops the active SDK query
        try {
            if (context != null && context.isActive()) {
                JsonObject abort = new JsonObject();
                abort.addProperty("id", "abort-" + System.currentTimeMillis());
                abort.addProperty("method", "abort");
                synchronized (context.stdin) {
                    context.stdin.write(abort.toString());
                    context.stdin.newLine();
                    context.stdin.flush();
                }
                LOG.info("[DaemonBridge] Sent abort command");
            }
        } catch (IOException e) {
            LOG.debug("[DaemonBridge] Error sending abort command: " + e.getMessage());
        }

        // Complete all pending request futures so Java-side callers unblock.
        // Use onComplete(false) instead of onError() so that user-initiated aborts
        // are treated as a normal (unsuccessful) completion rather than an error,
        // matching the graceful handling that Codex uses.
        if (context != null) {
            for (RequestHandler handler : context.drainRequests()) {
                handler.onAbort();
            }
        }
    }

    /**
     * Check if the daemon is running and healthy.
     */
    public boolean isAlive() {
        DaemonGenerationContext context = daemonContext;
        return context != null && context.isStartupPublished()
                && context.isActive() && context.process.isAlive();
    }

    /** Whether the last daemon was retired by its idle timeout. */
    public boolean isIdleRetired() {
        return idleRetired;
    }

    /**
     * Process generation counter of the current daemon context, or -1 when no
     * daemon is running. Increments on every process launch, including restarts
     * on this same bridge object (auto-restart after death, idle-retire
     * revival), so callers can tell which daemon process produced an event.
     */
    public long getCurrentDaemonGeneration() {
        DaemonGenerationContext context = daemonContext;
        return context != null ? context.generation : -1L;
    }

    /**
     * Returns the underlying daemon Process for inspection by NodeProcessRegistry.
     * May be null when no daemon is running. Callers must NOT destroy/kill through
     * this reference — always go through stop() to keep state consistent.
     */
    public Process getDaemonProcessForInspection() {
        DaemonGenerationContext context = daemonContext;
        return context != null ? context.process : null;
    }

    /**
     * Returns the number of in-flight requests currently being processed by the daemon.
     * Used by the management panel to indicate daemon load.
     */
    public int getActiveRequestCount() {
        DaemonGenerationContext context = daemonContext;
        return context != null ? context.activeRequestCount.get() : 0;
    }

    /**
     * Ensure the daemon is running, starting it if necessary.
     */
    public boolean ensureRunning() {
        if (isAlive()) { return true; }
        return start();
    }

    // =========================================================================
    // Request Execution
    // =========================================================================

    /**
     * Send a command to the daemon and process output lines via callback.
     *
     * This method is non-blocking. Output lines are delivered to the callback
     * as they arrive from the daemon. The returned future completes when the
     * daemon signals "done" for this request.
     *
     * @param method   Command method (e.g., "claude.send")
     * @param params   Command parameters (JSON object)
     * @param callback Callback for processing output lines
     * @return CompletableFuture that completes when the command finishes
     */
    public CompletableFuture<Boolean> sendCommand(
            String method,
            JsonObject params,
            DaemonOutputCallback callback
    ) {
        return sendCommand(method, params, callback, true);
    }

    /**
     * Send a command only to the daemon that is already running.
     *
     * <p>{@link #sendCommand} starts a daemon when none is alive, which blocks
     * the caller. A caller that must not spawn one — a best-effort probe, or a
     * command whose only meaning is against a live runtime — uses this instead
     * and treats a failed future as "no live daemon".
     *
     * @param method   Command method (e.g., "claude.getCapabilities")
     * @param params   Command parameters (JSON object)
     * @param callback Callback for processing output lines
     * @return future that fails when no daemon is already running
     */
    public CompletableFuture<Boolean> sendCommandToRunning(
            String method,
            JsonObject params,
            DaemonOutputCallback callback
    ) {
        return sendCommand(method, params, callback, false);
    }

    private CompletableFuture<Boolean> sendCommand(
            String method,
            JsonObject params,
            DaemonOutputCallback callback,
            boolean startIfMissing
    ) {
        // The idle handshake may retire a generation between ensureRunning()
        // and registration. No command has been written in that case, so it is
        // safe to start the next generation and register once more.
        for (int attempt = 0; attempt < 2; attempt++) {
            if (startIfMissing) {
                if (!ensureRunning()) {
                    return failedCommand(new CommandNotWrittenException("Daemon not running"));
                }
            } else if (!isAlive()) {
                return failedCommand(new CommandNotWrittenException("Daemon not running"));
            }
            DaemonGenerationContext context = daemonContext;
            if (context == null || !context.isActive() || !context.process.isAlive()) {
                continue;
            }
            lifecycleHooks.beforeRequestRegistration(context.generation);

            String requestId = String.valueOf(requestIdCounter.incrementAndGet());
            CompletableFuture<Boolean> future = new CompletableFuture<>();
            boolean countsAsActiveRequest = !"heartbeat".equals(method) && !"status".equals(method);

            RequestHandler handler = new RequestHandler(callback, future);
            if (!context.registerRequest(requestId, handler, countsAsActiveRequest, timeSource)) {
                continue;
            }

            // Ensure cleanup when future completes (e.g., via timeout or cancellation)
            future.whenComplete((result, ex) -> context.removeRequest(requestId));

            JsonObject request = new JsonObject();
            request.addProperty("id", requestId);
            request.addProperty("method", method);
            request.add("params", params);

            try {
                synchronized (context.stdin) {
                    if (!context.isActive()) {
                        throw new CommandNotWrittenException("Daemon generation changed before write");
                    }
                    context.stdin.write(request.toString());
                    context.stdin.newLine();
                    context.stdin.flush();
                }
                LOG.info("[DaemonBridge] Sent request " + requestId + ": " + method);
                if (method.startsWith("codex.") && params != null) {
                    // Routing identities reveal duplicate runtimes without logging prompts or credentials.
                    LOG.info("[CodexRoute] request=" + requestId + ", channel=" + params.get("channelId")
                            + ", epoch=" + params.get("sessionEpoch") + ", thread=" + params.get("threadId"));
                }
            } catch (IOException e) {
                context.removeRequest(requestId);
                future.completeExceptionally(e);
                LOG.error("[DaemonBridge] Failed to send request: " + e.getMessage());
            }

            return future;
        }
        return failedCommand(new CommandNotWrittenException("Daemon generation changed before request"));
    }

    /** Failure before any part of a command could reach the daemon. */
    public static final class CommandNotWrittenException extends IOException {
        CommandNotWrittenException(String message) {
            super(message);
        }
    }

    private static CompletableFuture<Boolean> failedCommand(IOException error) {
        CompletableFuture<Boolean> future = new CompletableFuture<>();
        future.completeExceptionally(error);
        return future;
    }

    // =========================================================================
    // Reader Threads
    // =========================================================================

    private void startReaderThread(DaemonGenerationContext context) {
        context.readerThread = new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(context.process.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (!isCurrentDaemon(context) || !context.isActive()) {
                        break;
                    }
                    handleDaemonOutput(line, context);
                }
            } catch (IOException e) {
                if (isCurrentDaemon(context) && context.isActive()) {
                    LOG.error("[DaemonBridge] Reader thread error: " + e.getMessage());
                }
            } finally {
                handleDaemonDeath(context, null);
            }
        }, "DaemonBridge-Reader");
        context.readerThread.setDaemon(true);
        context.readerThread.start();
    }

    private void startStderrReaderThread(DaemonGenerationContext context) {
        Thread stderrThread = new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(context.process.getErrorStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (!shouldRecordStderrLine(daemonContext, context)) {
                        break;
                    }
                    context.appendStderrLine(line);
                    LOG.debug("[DaemonBridge:stderr] generation="
                            + context.generation + " " + line);
                }
            } catch (IOException e) {
                // Expected on shutdown
            }
        }, "DaemonBridge-Stderr");
        stderrThread.setDaemon(true);
        stderrThread.start();
    }

    private void startHeartbeatThread(DaemonGenerationContext context) {
        IdleHeartbeatProbeState heartbeatProbeState = new IdleHeartbeatProbeState();
        heartbeatProbeState.reset(timeSource.currentTimeMillis());

        context.heartbeatThread = new Thread(() -> {
            while (context.isActive() && isCurrentDaemon(context)) {
                try {
                    Thread.sleep(heartbeatIntervalMs);
                    lifecycleHooks.beforeHeartbeatCheck(context.generation);
                    if (!context.isActive() || !isCurrentDaemon(context)) {
                        break;
                    }
                    if (!context.process.isAlive()) {
                        handleDaemonDeath(context, null);
                        break;
                    }

                    HeartbeatObservation observation =
                            context.captureHeartbeatObservation(timeSource);
                    int activeRequests = observation.activeRequestCount;
                    HeartbeatDecision decision = heartbeatProbeState.evaluate(observation);
                    if (decision == HeartbeatDecision.DECLARE_DEAD) {
                        String probeDetail = activeRequests <= 0
                                ? " after heartbeat probe" : " with active request";
                        LOG.warn("[DaemonBridge] Daemon unresponsive" + probeDetail
                                + " (activeRequests=" + activeRequests
                                + ", generation=" + context.generation + "), treating as dead");
                        DeathHandlingResult result = handleDaemonDeath(context, observation);
                        if (shouldContinueHeartbeatAfterDeath(result)) {
                            continue;
                        }
                        break;
                    }
                    if (decision == HeartbeatDecision.WAIT_FOR_PROBE) {
                        continue;
                    }
                    if (decision == HeartbeatDecision.SEND_PROBE) {
                        LOG.info("[DaemonBridge] Daemon heartbeat is stale; sending a resume-safe probe"
                                + " before restart (activeRequests=" + activeRequests
                                + ", generation=" + context.generation + ")");
                    }

                    // Send the regular heartbeat, or the one bounded liveness probe.
                    JsonObject hb = new JsonObject();
                    hb.addProperty("id", "hb-" + timeSource.currentTimeMillis());
                    hb.addProperty("method", "heartbeat");
                    synchronized (context.stdin) {
                        if (!isCurrentDaemon(context) || !context.isActive()) {
                            break;
                        }
                        context.stdin.write(hb.toString());
                        context.stdin.newLine();
                        context.stdin.flush();
                    }
                } catch (InterruptedException e) {
                    break;
                } catch (IOException e) {
                    LOG.warn("[DaemonBridge] Heartbeat failed: " + e.getMessage());
                    handleDaemonDeath(context, null);
                    break;
                }
            }
        }, "DaemonBridge-Heartbeat");
        context.heartbeatThread.setDaemon(true);
        context.heartbeatThread.start();
    }

    // =========================================================================
    // Output Parsing
    // =========================================================================

    private void handleDaemonOutput(String jsonLine, DaemonGenerationContext context) {
        synchronized (context) {
            if (!isCurrentDaemon(context) || !context.isActive()) {
                return;
            }
            handleActiveDaemonOutput(jsonLine, context);
        }
    }

    private void handleActiveDaemonOutput(String jsonLine, DaemonGenerationContext context) {
        context.heartbeatTimestamps.markActivity(timeSource);
        // Skip non-JSON lines (SDK debug output, permission logs, etc.)
        String trimmed = jsonLine.trim();
        if (trimmed.isEmpty() || trimmed.charAt(0) != '{') {
            LOG.debug("[DaemonBridge] Non-JSON output: " + trimmed);
            return;
        }

        try {
            JsonElement element = JsonParser.parseString(trimmed);
            if (!element.isJsonObject()) { return; }
            JsonObject obj = element.getAsJsonObject();

            // --- Daemon lifecycle events ---
            if (obj.has("type")) {
                String type = obj.get("type").getAsString();

                if ("daemon".equals(type)) {
                    handleDaemonEvent(obj, context);
                    return;
                }

                if ("heartbeat".equals(type)) {
                    // Heartbeat response — daemon is alive
                    context.markHeartbeat(timeSource);
                    return;
                }

                if ("status".equals(type)) {
                    // Status response
                    return;
                }
            }

            // --- Request-tagged output ---
            if (!obj.has("id")) { return; }
            String id = obj.get("id").getAsString();

            // Skip heartbeat responses
            if (id.startsWith("hb-")) { return; }

            RequestHandler handler = context.getRequestHandler(id);
            if (handler == null) {
                LOG.debug("[DaemonBridge] No handler for request " + id);
                return;
            }

            // Command completion
            if (obj.has("done")) {
                boolean success = obj.has("success") && obj.get("success").getAsBoolean();
                handler.callback.onResult(obj);
                if (obj.has("aborted") && obj.get("aborted").getAsBoolean()) {
                    handler.onAbort();
                    context.removeRequest(id);
                    return;
                } else if (!success && obj.has("error")) {
                    handler.onError(obj.get("error").getAsString());
                }
                handler.onComplete(success);
                context.removeRequest(id);
                return;
            }

            // Output line from the command
            if (obj.has("line")) {
                handler.callback.onLine(obj.get("line").getAsString());
                return;
            }

            // Stderr output
            if (obj.has("stderr")) {
                handler.callback.onStderr(obj.get("stderr").getAsString());
            }

        } catch (Exception e) {
            LOG.error("[DaemonBridge] Failed to parse daemon output: " + jsonLine, e);
        }
    }

    private void handleDaemonEvent(JsonObject obj, DaemonGenerationContext context) {
        String event = obj.has("event") ? obj.get("event").getAsString() : "unknown";
        if ("codex_event".equals(event)) {
            if (obj.has("kind") && obj.get("kind").isJsonPrimitive()
                    && "runtimeStateChanged".equals(obj.get("kind").getAsString())
                    && obj.has("payload") && obj.get("payload").isJsonObject()) {
                JsonObject state = obj.getAsJsonObject("payload");
                LOG.info("[CodexRuntime] channel=" + obj.get("channelId") + ", epoch=" + obj.get("sessionEpoch")
                        + ", state=" + state.get("state") + ", generation=" + state.get("runtimeGeneration")
                        + ", launcherPid=" + state.get("runtimePid"));
            } else {
                LOG.debug("[DaemonBridge] Codex notification received");
            }
        } else {
            LOG.info("[DaemonBridge] Daemon event: " + event);
        }

        switch (event) {
            case "ready":
                boolean preloaded = obj.has("sdkPreloaded")
                        && obj.get("sdkPreloaded").getAsBoolean();
                context.wslDistro = obj.has("wslDistro") ? obj.get("wslDistro").getAsString() : null;
                if (context.signalReady(preloaded) && lifecycleListener != null) {
                    lifecycleListener.onDaemonReady();
                }
                break;

            case "startup_failed": {
                String startupError = obj.has("error") ? obj.get("error").getAsString() : "unknown";
                LOG.warn("[DaemonBridge] Daemon reported startup_failed: " + startupError);
                break;
            }

            case "sdk_loaded":
                context.markSdkPreloaded();
                LOG.info("[DaemonBridge] SDK pre-loaded successfully");
                break;

            case "sdk_load_error":
                String error = obj.has("error") ? obj.get("error").getAsString() : "unknown";
                LOG.warn("[DaemonBridge] SDK pre-load failed: " + error);
                break;

            case "shutdown":
                LOG.info("[DaemonBridge] Daemon shutting down");
                break;

            case "idle_shutdown_request":
                if (obj.has("token")) {
                    handleIdleShutdownRequest(context, obj.get("token").getAsLong());
                }
                break;

            case "title_log": {
                String titleLevel = obj.has("level") ? obj.get("level").getAsString() : "info";
                String titleMsg = obj.has("message") ? obj.get("message").getAsString() : "";
                if ("error".equals(titleLevel) || "warn".equals(titleLevel)) {
                    LOG.warn("[TitleService] " + titleMsg);
                } else {
                    LOG.info("[TitleService] " + titleMsg);
                }
                break;
            }

            case "title_generated": {
                LOG.info("[DaemonBridge] AI title generated: sessionId="
                        + (obj.has("sessionId") ? obj.get("sessionId").getAsString() : "?")
                        + ", title=" + (obj.has("title") ? obj.get("title").getAsString() : "?"));
                for (DaemonEventListener listener : eventListeners) {
                    try {
                        listener.onDaemonEvent(event, obj);
                    } catch (Exception ex) {
                        LOG.warn("[DaemonBridge] Listener threw while handling " + event, ex);
                    }
                }
                break;
            }

            case "session_updated": {
                // Extract and validate sessionId
                String sessionId = obj.has("sessionId") ? obj.get("sessionId").getAsString() : null;
                if (sessionId == null || sessionId.isEmpty()) {
                    LOG.warn("[DaemonBridge] session_updated event missing sessionId, skipping");
                    break;
                }

                LOG.info("[DaemonBridge] Session updated: sessionId=" + sessionId);

                // Iterate through registered eventListeners and dispatch
                for (DaemonEventListener listener : eventListeners) {
                    try {
                        listener.onDaemonEvent(event, obj);
                    } catch (Exception ex) {
                        LOG.warn("[DaemonBridge] Listener threw while handling " + event, ex);
                    }
                }
                break;
            }

            case "session_resume_expired": {
                // Startup and send failures share the same stale-resume recovery.
                String expiredSessionId = obj.has("sessionId") && obj.get("sessionId").isJsonPrimitive()
                        ? obj.get("sessionId").getAsString() : null;
                if (expiredSessionId == null || expiredSessionId.isEmpty()) {
                    LOG.warn("[DaemonBridge] session_resume_expired event missing sessionId, skipping");
                    break;
                }
                LOG.warn("[DaemonBridge] Session resume expired: sessionId=" + expiredSessionId);
                for (DaemonEventListener listener : eventListeners) {
                    try {
                        listener.onDaemonEvent(event, obj);
                    } catch (Exception ex) {
                        LOG.warn("[DaemonBridge] Listener threw while handling " + event, ex);
                    }
                }
                break;
            }

            case "task_event": {
                // Cache Gemini lists for page replay. Claude also sends
                // individual agent notifications through the in-turn message stream.
                JsonElement task = obj.get("taskEvent");
                String taskSessionId = primitiveString(obj, "sessionId");
                String epoch = primitiveString(obj, "runtimeSessionEpoch");
                if (taskSessionId != null && epoch != null
                        && task instanceof JsonObject snapshot && snapshot.get("tasks") instanceof JsonArray tasks
                        && "gemini_background_tasks_changed".equals(primitiveString(snapshot, "subtype"))) {
                    GeminiTaskKey key = new GeminiTaskKey(taskSessionId, epoch);
                    if (tasks.isEmpty()) {
                        context.geminiTasks.remove(key);
                    } else {
                        context.geminiTasks.put(key, obj);
                    }
                }
                this.dispatchDaemonEvent(event, obj);
                break;
            }

            case "inter_turn_message": {
                this.dispatchDaemonEvent(event, obj);
                break;
            }

            case CLAUDE_FOLLOW_UP_ACTIVITY: {
                JsonElement sessionId = obj.get("sessionId");
                JsonElement epoch = obj.get("runtimeSessionEpoch");
                JsonElement active = obj.get("active");
                if (sessionId == null || !sessionId.isJsonPrimitive() || !sessionId.getAsJsonPrimitive().isString()
                        || epoch == null || !epoch.isJsonPrimitive() || !epoch.getAsJsonPrimitive().isString()
                        || active == null || !active.isJsonPrimitive() || !active.getAsJsonPrimitive().isBoolean()) {
                    break;
                }
                if (active.getAsBoolean()) {
                    context.claudeFollowUps.put(epoch.getAsString(), sessionId.getAsString());
                } else {
                    context.claudeFollowUps.remove(epoch.getAsString(), sessionId.getAsString());
                }
                this.dispatchDaemonEvent(event, obj);
                break;
            }

            case "codex_event": {
                // Structured Codex runtime event (task 6.4). Dispatched to
                // listeners with the full payload so the session layer can
                // route by thread/turn/item identity; the daemon guarantees
                // these are process-level events never wrapped by a request id.
                LOG.debug("[DaemonBridge] codex_event received");
                for (DaemonEventListener listener : eventListeners) {
                    try {
                        listener.onDaemonEvent(event, obj);
                    } catch (Exception ex) {
                        LOG.warn("[DaemonBridge] Listener threw while handling codex_event", ex);
                    }
                }
                break;
            }

            case "steer_result": {
                // Authoritative steer receipt emitted out-of-band by steer-service
                // through emitDaemonEvent (never on a request stream). Normalize the
                // envelope here so listeners see one shape, then dispatch exactly
                // like task_event: ClaudeChatWindow decides which session it
                // belongs to, and a malformed receipt is dropped rather than
                // forwarded as a half-filled object.
                String steerId = primitiveString(obj, "steerId");
                String status = primitiveString(obj, "status");
                String sessionId = primitiveString(obj, "sessionId");
                if (steerId == null || steerId.isEmpty() || status == null || status.isEmpty()) {
                    LOG.warn("[DaemonBridge] steer_result missing steerId or status, skipping");
                    break;
                }
                JsonObject receipt = new JsonObject();
                receipt.addProperty("steerId", steerId);
                receipt.addProperty("status", status);
                if (sessionId != null) {
                    receipt.addProperty("sessionId", sessionId);
                }
                copyPrimitiveString(obj, receipt, "channelId");
                copyPrimitiveString(obj, receipt, "turnId");
                copyPrimitiveString(obj, receipt, "runtimeSessionEpoch");
                copyPrimitiveString(obj, receipt, "steerUuid");
                copyPrimitiveString(obj, receipt, "rowUuid");
                copyPrimitiveString(obj, receipt, "reason");
                if (obj.has("atResult") && obj.get("atResult").isJsonPrimitive()
                        && obj.get("atResult").getAsJsonPrimitive().isBoolean()) {
                    receipt.addProperty("atResult", obj.get("atResult").getAsBoolean());
                }
                LOG.debug("[DaemonBridge] steer_result received: steerId=" + steerId + ", status=" + status);
                this.dispatchDaemonEvent(event, receipt);
                break;
            }

            default:
                LOG.debug("[DaemonBridge] Unhandled daemon event: " + event);
        }
    }

    private static String primitiveString(JsonObject obj, String name) {
        if (obj == null || !obj.has(name) || !obj.get(name).isJsonPrimitive()
                || !obj.get(name).getAsJsonPrimitive().isString()) {
            return null;
        }
        return obj.get(name).getAsString();
    }

    private static void copyPrimitiveString(JsonObject source, JsonObject target, String name) {
        String value = primitiveString(source, name);
        if (value != null) {
            target.addProperty(name, value);
        }
    }

    /**
     * Dispatch a locally generated process-level event (e.g. a steer reply
     * arriving after the request's 10 s timeout) through the same listener
     * path as a daemon line, so the host treats it exactly like a live one.
     */
    public void dispatchSyntheticDaemonEvent(String event, JsonObject payload) {
        this.dispatchDaemonEvent(event, payload);
    }

    private void dispatchDaemonEvent(String event, JsonObject payload) {
        for (DaemonEventListener listener : this.eventListeners) {
            try {
                listener.onDaemonEvent(event, payload);
            } catch (Exception ex) {
                LOG.warn("[DaemonBridge] Listener threw while handling " + event, ex);
            }
        }
    }

    /** Enqueue the current Claude activity under the same ordering as live daemon events. */
    public void replayClaudeFollowUpActivity(String sessionId, String runtimeSessionEpoch, Consumer<Boolean> enqueue) {
        DaemonGenerationContext context = this.daemonContext;
        if (context == null) {
            enqueue.accept(false);
            return;
        }
        synchronized (context) {
            enqueue.accept(this.isCurrentDaemon(context) && context.isActive()
                    && sessionId.equals(context.claudeFollowUps.get(runtimeSessionEpoch)));
        }
    }

    /** Replay the current list, including a completion missed while the page was disconnected. */
    public void replayGeminiBackgroundTasks(String sessionId, String runtimeSessionEpoch) {
        while (true) {
            DaemonGenerationContext context = this.daemonContext;
            // An idle shutdown leaves no generation to lock. Order the empty
            // replay before publication of a replacement generation.
            synchronized (context == null ? this.startLock : context) {
                if (this.daemonContext != context) {
                    continue;
                }
                JsonObject event = context == null || !context.isActive() ? null
                        : context.geminiTasks.get(new GeminiTaskKey(sessionId, runtimeSessionEpoch));
                this.dispatchDaemonEvent("task_event", event != null
                        ? event : emptyGeminiTasks(sessionId, runtimeSessionEpoch));
                return;
            }
        }
    }

    /** Clear a disconnected page's list only for the requested session and runtime. */
    public static JsonObject emptyGeminiTasks(String sessionId, String epoch) {
        JsonObject snapshot = new JsonObject();
        snapshot.addProperty("subtype", "gemini_background_tasks_changed");
        snapshot.addProperty("session_id", sessionId);
        snapshot.add("tasks", new JsonArray());
        JsonObject event = new JsonObject();
        event.addProperty("sessionId", sessionId);
        event.addProperty("runtimeSessionEpoch", epoch);
        event.add("taskEvent", snapshot);
        return event;
    }

    // Called under the generation monitor after it stops accepting output. An
    // abrupt shutdown cannot send the native result/disposal event to unlock input.
    private void releaseRuntimeActivity(DaemonGenerationContext context) {
        for (var followUp : context.claudeFollowUps.entrySet()) {
            JsonObject payload = new JsonObject();
            payload.addProperty("type", "daemon");
            payload.addProperty("event", CLAUDE_FOLLOW_UP_ACTIVITY);
            payload.addProperty("sessionId", followUp.getValue());
            payload.addProperty("runtimeSessionEpoch", followUp.getKey());
            payload.addProperty("active", false);
            this.dispatchDaemonEvent(CLAUDE_FOLLOW_UP_ACTIVITY, payload);
        }
        context.claudeFollowUps.clear();
        for (GeminiTaskKey key : context.geminiTasks.keySet()) {
            this.dispatchDaemonEvent("task_event", emptyGeminiTasks(key.sessionId(), key.epoch()));
        }
        context.geminiTasks.clear();
    }

    private void handleIdleShutdownRequest(DaemonGenerationContext context, long token) {
        boolean approved = false;
        synchronized (context) {
            synchronized (startLock) {
                if (daemonContext == context && context.isActive()
                        && context.isStartupPublished() && desiredRunning
                        && !context.hasPendingRequests()) {
                    // Registration and this decision share the context lock.
                    // Once retired, a new request must start a fresh daemon.
                    context.stop();
                    daemonContext = null;
                    desiredRunning = false;
                    stopEpoch++;
                    idleRetired = true;
                    restartAttempts.set(0);
                    approved = true;
                }
            }
            if (approved) {
                this.releaseRuntimeActivity(context);
            }
        }

        JsonObject response = new JsonObject();
        response.addProperty("method", approved ? "idle_shutdown_ack" : "idle_shutdown_cancel");
        JsonObject params = new JsonObject();
        params.addProperty("token", token);
        response.add("params", params);
        try {
            synchronized (context.stdin) {
                context.stdin.write(response.toString());
                context.stdin.newLine();
                context.stdin.flush();
            }
        } catch (IOException e) {
            if (approved) {
                destroyProcess(context.process);
            }
            LOG.debug("[DaemonBridge] Failed to respond to idle shutdown: " + e.getMessage());
        }
        if (approved) {
            LOG.info("[DaemonBridge] Daemon retired after idle timeout, generation="
                    + context.generation);
        }
    }

    // =========================================================================
    // Daemon Death & Auto-Restart
    // =========================================================================

    private DeathHandlingResult handleDaemonDeath(
            DaemonGenerationContext context,
            HeartbeatObservation timeoutObservation
    ) {
        List<RequestHandler> failedHandlers;
        long claimedStopEpoch;
        synchronized (context) {
            if (timeoutObservation != null
                    && !context.matchesTimeoutObservation(timeoutObservation)) {
                LOG.info("[DaemonBridge] Cancelling stale heartbeat timeout for generation="
                        + context.generation + " because daemon progress advanced");
                return DeathHandlingResult.CANCELLED;
            }
            synchronized (startLock) {
                if (!isCurrentDaemon(context) || !context.isActive() || !desiredRunning
                        || restartInProgress) {
                    LOG.debug("[DaemonBridge] Ignoring stale death signal for generation="
                            + context.generation);
                    return DeathHandlingResult.STALE_GENERATION;
                }
                restartInProgress = true;
                claimedStopEpoch = stopEpoch;
                context.claimDeath();
            }
            this.releaseRuntimeActivity(context);
            failedHandlers = context.drainRequests();
        }

        LOG.warn("[DaemonBridge] Daemon process died, generation=" + context.generation);

        // Kill only the process whose generation was atomically claimed.
        if (context.process.isAlive()) {
            LOG.info("[DaemonBridge] Forcefully killing unresponsive daemon process (PID: "
                    + context.process.pid() + ", generation=" + context.generation + ")");
            context.process.destroyForcibly();
            try {
                context.process.waitFor(2, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }

        // The old generation is already detached, so callbacks cannot remove B's requests.
        for (RequestHandler handler : failedHandlers) {
            try {
                handler.onError("Daemon process died unexpectedly");
            } catch (RuntimeException e) {
                LOG.warn("[DaemonBridge] Request callback failed during daemon cleanup", e);
            }
        }

        if (lifecycleListener != null) {
            try {
                lifecycleListener.onDaemonDied();
            } catch (RuntimeException e) {
                LOG.warn("[DaemonBridge] Lifecycle listener failed during daemon cleanup", e);
            }
        }

        // Stability intentionally includes suspended time on every platform.
        long uptime = elapsedWallMillis(
                timeSource.currentTimeMillis(), context.startedAtWallTimeMs);
        if (uptime > RESTART_WINDOW_MS) {
            restartAttempts.set(0);
        }

        Thread oldHeartbeat = context.heartbeatThread;
        if (oldHeartbeat != null && oldHeartbeat != Thread.currentThread()) {
            oldHeartbeat.interrupt();
        }

        if (!context.isStartupPublished()) {
            synchronized (startLock) {
                restartInProgress = false;
                StartAttempt startAttempt = activeStartAttempt;
                if (startAttempt != null && startAttempt.context == context) {
                    activeStartAttempt = null;
                    if (stopEpoch == startAttempt.stopEpoch) {
                        desiredRunning = false;
                    }
                    startAttempt.complete(false);
                }
            }
            LOG.info("[DaemonBridge] Initial daemon exited before ready; "
                    + "background restart is disabled until the owner calls start() again. "
                    + context.formatRecentStderrTail());
            return DeathHandlingResult.CLAIMED;
        }

        int attempts = restartAttempts.incrementAndGet();
        lifecycleHooks.beforeAutoRestartCheck(context.generation);
        StartAttempt restartAttempt = null;
        synchronized (startLock) {
            restartInProgress = false;
            boolean stillDesired = desiredRunning
                    && stopEpoch == claimedStopEpoch
                    && daemonContext == context
                    && !context.isStopped();
            if (shouldAutoRestart(
                    desiredRunning,
                    stopEpoch,
                    claimedStopEpoch,
                    daemonContext,
                    context,
                    attempts)) {
                LOG.info("[DaemonBridge] Attempting restart (" + attempts + "/"
                        + MAX_RESTART_ATTEMPTS + ", last uptime=" + uptime + "ms)");
                restartAttempt = reserveStartAttemptLocked();
            } else if (!stillDesired) {
                LOG.info("[DaemonBridge] Automatic restart cancelled by newer lifecycle intent");
            } else {
                LOG.error("[DaemonBridge] Max restart attempts reached (" + attempts
                        + " within " + RESTART_WINDOW_MS
                        + "ms window). Daemon will not be restarted.");
            }
        }
        lifecycleHooks.afterAutoRestartCheck(context.generation);
        if (restartAttempt != null) {
            executeStartAttempt(restartAttempt);
        }
        return DeathHandlingResult.CLAIMED;
    }

    // =========================================================================
    // Setters
    // =========================================================================

    public void setLifecycleListener(DaemonLifecycleListener listener) {
        this.lifecycleListener = listener;
    }

    /**
     * Register a listener for custom daemon events (e.g., title_generated).
     * Multiple listeners may coexist; each is invoked on every matching event.
     * Callers MUST pair this with {@link #removeEventListener} on disposal to
     * avoid memory leaks.
     */
    public void addEventListener(DaemonEventListener listener) {
        if (listener == null) { return; }
        eventListeners.add(listener);
    }

    /**
     * Remove a previously registered listener. No-op if not registered.
     */
    public void removeEventListener(DaemonEventListener listener) {
        if (listener == null) { return; }
        eventListeners.remove(listener);
    }

    public boolean isSdkPreloaded() {
        DaemonGenerationContext context = daemonContext;
        return context != null && context.sdkPreloaded.get();
    }

    private void logDaemonStartupFailure(
            DaemonGenerationContext context,
            String phase
    ) {
        int exitCode = Integer.MIN_VALUE;
        Process process = context != null ? context.process : null;
        if (process != null) {
            try {
                if (!process.isAlive()) {
                    exitCode = process.exitValue();
                }
            } catch (IllegalThreadStateException stillRunning) {
                exitCode = Integer.MIN_VALUE;
            }
        }
        String exitLabel = exitCode == Integer.MIN_VALUE ? "unknown" : String.valueOf(exitCode);
        LOG.warn("[DaemonBridge] Daemon exited before signaling ready"
                + " (phase=" + phase
                + ", exitCode=" + exitLabel
                + ", " + (context != null
                        ? context.formatRecentStderrTail() : "stderr=(unavailable)") + ")");
    }

    static boolean shouldTreatAsUnresponsive(long heartbeatAgeMs, long activityAgeMs, int activeRequestCount) {
        if (activeRequestCount <= 0) {
            return heartbeatAgeMs > HEARTBEAT_TIMEOUT_MS;
        }
        long livenessAgeMs = Math.min(heartbeatAgeMs, activityAgeMs);
        return livenessAgeMs > ACTIVE_REQUEST_HEARTBEAT_TIMEOUT_MS;
    }

    static boolean shouldRecordStderrLine(
            DaemonGenerationContext currentContext,
            DaemonGenerationContext sourceContext
    ) {
        return sourceContext != null
                && currentContext == sourceContext
                && sourceContext.isActive();
    }

    static boolean shouldAutoRestart(
            boolean desiredRunning,
            long currentStopEpoch,
            long claimedStopEpoch,
            DaemonGenerationContext currentContext,
            DaemonGenerationContext claimedContext,
            int attempts
    ) {
        return desiredRunning
                && currentStopEpoch == claimedStopEpoch
                && currentContext == claimedContext
                && !claimedContext.isStopped()
                && attempts <= MAX_RESTART_ATTEMPTS;
    }

    enum HeartbeatDecision {
        HEALTHY,
        SEND_PROBE,
        WAIT_FOR_PROBE,
        DECLARE_DEAD
    }

    enum DeathHandlingResult {
        CLAIMED,
        CANCELLED,
        STALE_GENERATION
    }

    static boolean shouldContinueHeartbeatAfterDeath(DeathHandlingResult result) {
        return result == DeathHandlingResult.CANCELLED;
    }

    /**
     * Applies probe-first recovery only to idle daemons. Active requests keep
     * the established timeout semantics until request-level resume progress can
     * be identified independently from daemon heartbeat traffic.
     */
    static final class IdleHeartbeatProbeState {
        private long lastCheckWallTimeMs = -1;
        private long probeStartedAtNanos;
        private long probeHeartbeatVersion;
        private boolean probeActive;

        synchronized HeartbeatDecision evaluate(HeartbeatObservation observation) {
            long nowWallTimeMs = observation.nowWallTimeMs;
            long nowNanos = observation.nowNanos;
            int activeRequestCount = observation.activeRequestCount;
            boolean schedulerDiscontinuity = lastCheckWallTimeMs >= 0
                    && (nowWallTimeMs < lastCheckWallTimeMs
                    || nowWallTimeMs - lastCheckWallTimeMs > HEARTBEAT_SCHEDULER_GAP_MS);
            lastCheckWallTimeMs = nowWallTimeMs;

            // Keep the pre-existing active-request behavior. A heartbeat probe
            // alone cannot prove that a suspended SDK/network operation resumed.
            if (activeRequestCount > 0) {
                probeActive = false;
                return shouldTreatAsUnresponsive(
                        observation.heartbeatWallAgeMs,
                        observation.activityWallAgeMs,
                        activeRequestCount)
                        ? HeartbeatDecision.DECLARE_DEAD : HeartbeatDecision.HEALTHY;
            }

            // On every platform a wall-clock scheduler gap arms an idle probe,
            // regardless of whether that platform's nanoTime advances in suspend.
            if (schedulerDiscontinuity) {
                startProbe(nowNanos, observation.heartbeatVersion);
                return HeartbeatDecision.SEND_PROBE;
            }

            if (probeActive) {
                if (observation.heartbeatVersion != probeHeartbeatVersion) {
                    probeActive = false;
                    return HeartbeatDecision.HEALTHY;
                }
                if (elapsedMillis(nowNanos, probeStartedAtNanos)
                        < HEARTBEAT_PROBE_TIMEOUT_MS) {
                    return HeartbeatDecision.WAIT_FOR_PROBE;
                }
                return HeartbeatDecision.DECLARE_DEAD;
            }

            if (!shouldTreatAsUnresponsive(
                    observation.heartbeatMonotonicAgeMs,
                    observation.activityMonotonicAgeMs,
                    0)) {
                return HeartbeatDecision.HEALTHY;
            }

            startProbe(nowNanos, observation.heartbeatVersion);
            return HeartbeatDecision.SEND_PROBE;
        }

        synchronized void reset(long nowWallTimeMs) {
            lastCheckWallTimeMs = nowWallTimeMs;
            probeActive = false;
        }

        private void startProbe(long nowNanos, long heartbeatVersion) {
            probeStartedAtNanos = nowNanos;
            probeHeartbeatVersion = heartbeatVersion;
            probeActive = true;
        }
    }

    /** Stores both clocks so liveness policy is deterministic across suspend semantics. */
    static final class HeartbeatTimestamps {
        private long lastHeartbeatWallTimeMs;
        private long lastHeartbeatNanos;
        private long lastActivityWallTimeMs;
        private long lastActivityNanos;
        private long heartbeatVersion;
        private long activityVersion;

        HeartbeatTimestamps(long wallTimeMs, long nanos) {
            lastHeartbeatWallTimeMs = wallTimeMs;
            lastHeartbeatNanos = nanos;
            lastActivityWallTimeMs = wallTimeMs;
            lastActivityNanos = nanos;
        }

        synchronized void markHeartbeat(TimeSource timeSource) {
            long wallTimeMs = timeSource.currentTimeMillis();
            long nanos = timeSource.nanoTime();
            lastHeartbeatWallTimeMs = wallTimeMs;
            lastHeartbeatNanos = nanos;
            lastActivityWallTimeMs = wallTimeMs;
            lastActivityNanos = nanos;
            heartbeatVersion++;
            activityVersion++;
        }

        synchronized void markActivity(TimeSource timeSource) {
            lastActivityWallTimeMs = timeSource.currentTimeMillis();
            lastActivityNanos = timeSource.nanoTime();
            activityVersion++;
        }

        synchronized HeartbeatObservation snapshot(
                TimeSource timeSource,
                int activeRequestCount
        ) {
            long nowWallTimeMs = timeSource.currentTimeMillis();
            long nowNanos = timeSource.nanoTime();
            return new HeartbeatObservation(
                    nowWallTimeMs,
                    nowNanos,
                    elapsedWallMillis(nowWallTimeMs, lastHeartbeatWallTimeMs),
                    elapsedWallMillis(nowWallTimeMs, lastActivityWallTimeMs),
                    elapsedMillis(nowNanos, lastHeartbeatNanos),
                    elapsedMillis(nowNanos, lastActivityNanos),
                    heartbeatVersion,
                    activityVersion,
                    activeRequestCount);
        }

        synchronized boolean matches(HeartbeatObservation observation) {
            return heartbeatVersion == observation.heartbeatVersion
                    && activityVersion == observation.activityVersion;
        }
    }

    /** Immutable timeout observation revalidated immediately before claiming daemon death. */
    static final class HeartbeatObservation {
        private final long nowWallTimeMs;
        private final long nowNanos;
        private final long heartbeatWallAgeMs;
        private final long activityWallAgeMs;
        private final long heartbeatMonotonicAgeMs;
        private final long activityMonotonicAgeMs;
        private final long heartbeatVersion;
        private final long activityVersion;
        private final int activeRequestCount;

        HeartbeatObservation(
                long nowWallTimeMs,
                long nowNanos,
                long heartbeatWallAgeMs,
                long activityWallAgeMs,
                long heartbeatMonotonicAgeMs,
                long activityMonotonicAgeMs,
                long heartbeatVersion,
                long activityVersion,
                int activeRequestCount
        ) {
            this.nowWallTimeMs = nowWallTimeMs;
            this.nowNanos = nowNanos;
            this.heartbeatWallAgeMs = heartbeatWallAgeMs;
            this.activityWallAgeMs = activityWallAgeMs;
            this.heartbeatMonotonicAgeMs = heartbeatMonotonicAgeMs;
            this.activityMonotonicAgeMs = activityMonotonicAgeMs;
            this.heartbeatVersion = heartbeatVersion;
            this.activityVersion = activityVersion;
            this.activeRequestCount = activeRequestCount;
        }
    }

    enum DaemonGenerationState {
        ACTIVE,
        DEATH_CLAIMED,
        STOPPED
    }

    /** Multiple agy conversations can report tasks during the same runtime epoch. */
    private record GeminiTaskKey(String sessionId, String epoch) { }

    /** Owns all mutable state that must never cross a daemon generation boundary. */
    static final class DaemonGenerationContext {
        private final Process process;
        private final BufferedWriter stdin;
        private final long generation;
        private final long startedAtWallTimeMs;
        private final CountDownLatch readyLatch = new CountDownLatch(1);
        private final AtomicBoolean sdkPreloaded = new AtomicBoolean(false);
        private final AtomicInteger activeRequestCount = new AtomicInteger(0);
        private final ConcurrentHashMap<String, PendingRequest> pendingRequests =
                new ConcurrentHashMap<>();
        // Guarded by the generation monitor for ordered live delivery and replay.
        private final Map<GeminiTaskKey, JsonObject> geminiTasks = new HashMap<>();
        private final Map<String, String> claudeFollowUps = new HashMap<>();
        private final Deque<String> recentStderrLines = new ArrayDeque<>();
        private final HeartbeatTimestamps heartbeatTimestamps;
        private volatile DaemonGenerationState state = DaemonGenerationState.ACTIVE;
        private volatile String wslDistro;
        private volatile boolean startupPublished;
        private volatile Thread readerThread;
        private volatile Thread heartbeatThread;

        DaemonGenerationContext(
                Process process,
                BufferedWriter stdin,
                long generation,
                long startedWallTimeMs,
                long startedAtNanos
        ) {
            this.process = process;
            this.stdin = stdin;
            this.generation = generation;
            this.startedAtWallTimeMs = startedWallTimeMs;
            this.heartbeatTimestamps = new HeartbeatTimestamps(
                    startedWallTimeMs, startedAtNanos);
        }

        boolean isActive() {
            return state == DaemonGenerationState.ACTIVE;
        }

        boolean isStopped() {
            return state == DaemonGenerationState.STOPPED;
        }

        void publishStartup() {
            startupPublished = true;
        }

        boolean isStartupPublished() {
            return startupPublished;
        }

        synchronized void claimDeath() {
            if (state == DaemonGenerationState.ACTIVE) {
                state = DaemonGenerationState.DEATH_CLAIMED;
            }
        }

        void stop() {
            state = DaemonGenerationState.STOPPED;
        }

        synchronized boolean signalReady(boolean preloaded) {
            if (!isActive()) {
                return false;
            }
            sdkPreloaded.set(preloaded);
            readyLatch.countDown();
            return true;
        }

        synchronized boolean markSdkPreloaded() {
            if (!isActive()) {
                return false;
            }
            sdkPreloaded.set(true);
            return true;
        }

        long readySignalsRemaining() {
            return readyLatch.getCount();
        }

        boolean isSdkPreloaded() {
            return sdkPreloaded.get();
        }

        synchronized void appendStderrLine(String line) {
            if (line == null) { return; }
            recentStderrLines.addLast(line);
            while (recentStderrLines.size() > STDERR_RING_CAPACITY) {
                recentStderrLines.removeFirst();
            }
        }

        synchronized String formatRecentStderrTail() {
            if (recentStderrLines.isEmpty()) {
                return "stderr=(empty)";
            }
            return "stderrTail=" + String.join(" | ", recentStderrLines);
        }

        synchronized HeartbeatObservation captureHeartbeatObservation(TimeSource timeSource) {
            return heartbeatTimestamps.snapshot(timeSource, activeRequestCount.get());
        }

        synchronized void markHeartbeat(TimeSource timeSource) {
            if (isActive()) {
                heartbeatTimestamps.markHeartbeat(timeSource);
            }
        }

        synchronized boolean matchesTimeoutObservation(HeartbeatObservation observation) {
            return heartbeatTimestamps.matches(observation)
                    && activeRequestCount.get() == observation.activeRequestCount;
        }

        synchronized boolean registerRequest(
                String id,
                RequestHandler handler,
                boolean countsAsActiveRequest,
                TimeSource timeSource
        ) {
            if (!isActive()) {
                return false;
            }
            pendingRequests.put(id, new PendingRequest(handler, countsAsActiveRequest));
            if (countsAsActiveRequest) {
                activeRequestCount.incrementAndGet();
            }
            heartbeatTimestamps.markActivity(timeSource);
            return true;
        }

        synchronized RequestHandler getRequestHandler(String id) {
            PendingRequest request = pendingRequests.get(id);
            return request != null ? request.handler : null;
        }

        synchronized void removeRequest(String id) {
            PendingRequest removed = pendingRequests.remove(id);
            if (removed != null && removed.countsAsActiveRequest) {
                activeRequestCount.updateAndGet(current -> Math.max(0, current - 1));
            }
        }

        synchronized List<RequestHandler> drainRequests() {
            List<RequestHandler> handlers = new ArrayList<>();
            for (PendingRequest request : pendingRequests.values()) {
                handlers.add(request.handler);
            }
            pendingRequests.clear();
            activeRequestCount.set(0);
            return handlers;
        }

        synchronized boolean hasPendingRequests() {
            return !pendingRequests.isEmpty();
        }
    }

    private static final class PendingRequest {
        private final RequestHandler handler;
        private final boolean countsAsActiveRequest;

        private PendingRequest(RequestHandler handler, boolean countsAsActiveRequest) {
            this.handler = handler;
            this.countsAsActiveRequest = countsAsActiveRequest;
        }
    }

    /** A cancellable owner for one process launch and ready wait. */
    private static final class StartAttempt {
        private final long id;
        private final long stopEpoch;
        private final CountDownLatch completion = new CountDownLatch(1);
        private final AtomicBoolean completed = new AtomicBoolean(false);
        private volatile boolean cancelled;
        private volatile boolean result;
        private volatile DaemonGenerationContext context;

        private StartAttempt(long id, long stopEpoch) {
            this.id = id;
            this.stopEpoch = stopEpoch;
        }

        private void cancel() {
            cancelled = true;
            complete(false);
        }

        private boolean isCancelled() {
            return cancelled;
        }

        private void complete(boolean success) {
            if (completed.compareAndSet(false, true)) {
                result = success;
                completion.countDown();
            }
        }

        private boolean awaitResult() {
            try {
                // Bound the wait: if the owner thread dies from an Error (e.g.
                // OOM) complete() is never called and concurrent start()
                // callers would block forever.
                return completion.await(DAEMON_START_TIMEOUT_MS * 2, TimeUnit.MILLISECONDS)
                        && result;
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
    }

    @FunctionalInterface
    interface DaemonProcessLauncher {
        Process launch() throws IOException;
    }

    interface DaemonLifecycleHooks {
        DaemonLifecycleHooks NO_OP = new DaemonLifecycleHooks() { };

        default void beforeAutoRestartCheck(long generation) {
            // No-op in production.
        }

        default void afterAutoRestartCheck(long generation) {
            // No-op in production.
        }

        default void beforeHeartbeatCheck(long generation) {
            // No-op in production.
        }

        default void beforeRequestRegistration(long generation) {
            // No-op in production.
        }
    }

    interface TimeSource {
        long currentTimeMillis();
        long nanoTime();

        static TimeSource system() {
            return SystemTimeSource.INSTANCE;
        }
    }

    private enum SystemTimeSource implements TimeSource {
        INSTANCE;

        @Override
        public long currentTimeMillis() {
            return System.currentTimeMillis();
        }

        @Override
        public long nanoTime() {
            return System.nanoTime();
        }
    }

    private boolean isCurrentDaemon(DaemonGenerationContext context) {
        return daemonContext == context;
    }

    private static long elapsedMillis(long nowNanos, long startedAtNanos) {
        long elapsedNanos = nowNanos - startedAtNanos;
        return elapsedNanos <= 0 ? 0 : TimeUnit.NANOSECONDS.toMillis(elapsedNanos);
    }

    private static long elapsedWallMillis(long nowWallTimeMs, long startedWallTimeMs) {
        long elapsedMs = nowWallTimeMs - startedWallTimeMs;
        return Math.max(0, elapsedMs);
    }

    // =========================================================================
    // Inner Types
    // =========================================================================

    /**
     * Callback interface for receiving daemon output.
     */
    public interface DaemonOutputCallback {
        void onLine(String line);
        void onStderr(String text);
        void onError(String error);
        void onComplete(boolean success);

        /** Receives the complete daemon response before the completion callback. */
        default void onResult(JsonObject response) {
            // Most streaming callers only need line and completion callbacks.
        }

        /**
         * Called when the user manually aborts the request.
         * Default implementation delegates to {@link #onComplete(boolean) onComplete(false)}
         * so that aborts are treated as a graceful (unsuccessful) completion,
         * not an error.
         */
        default void onAbort() {
            onComplete(false);
        }
    }

    /**
     * Lifecycle listener for daemon events.
     */
    public interface DaemonLifecycleListener {
        void onDaemonReady();
        void onDaemonDied();
    }

    /**
     * Listener for custom daemon events (e.g., title_generated).
     */
    public interface DaemonEventListener {
        void onDaemonEvent(String event, JsonObject data);
    }

    /**
     * Internal handler that wraps callback + future for a pending request.
     */
    static class RequestHandler {
        final DaemonOutputCallback callback;
        final CompletableFuture<Boolean> future;

        RequestHandler(DaemonOutputCallback callback, CompletableFuture<Boolean> future) {
            this.callback = callback;
            this.future = future;
        }

        void onError(String error) {
            callback.onError(error);
            future.completeExceptionally(new RuntimeException(error));
        }

        /**
         * Handle user-initiated abort gracefully.
         * Unlike onError, this completes the future normally (with false) so callers
         * do not see an exception. The DaemonOutputCallback.onAbort() method lets
         * the downstream handler distinguish aborts from real errors.
         */
        void onAbort() {
            callback.onAbort();
            future.complete(false);
        }

        void onComplete(boolean success) {
            callback.onComplete(success);
            future.complete(success);
        }
    }
}
