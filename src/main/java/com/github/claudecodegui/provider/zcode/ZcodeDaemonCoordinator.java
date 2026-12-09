package com.github.claudecodegui.provider.zcode;

import com.github.claudecodegui.bridge.BridgeDirectoryResolver;
import com.github.claudecodegui.bridge.EnvironmentConfigurator;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Supplier;

/**
 * ZCode-specific daemon lifecycle owner (mirrors GrokDaemonCoordinator).
 * Dedicated instance per spec v1 (no forced sharing with Claude).
 */
class ZcodeDaemonCoordinator {

    private static final long DAEMON_RETRY_DELAY_MS = 60_000;

    private final Logger log;
    private final NodeDetector nodeDetector;
    private final Supplier<BridgeDirectoryResolver> directoryResolverSupplier;
    private final EnvironmentConfigurator envConfigurator;
    private final Consumer<Map<String, String>> customEnvConfigurator;

    private volatile DaemonBridge daemonBridge;
    private final Object daemonLock = new Object();
    private volatile long daemonRetryAfter = 0;
    private volatile CompletableFuture<?> prewarmFuture;
    private volatile long lifecycleGeneration;
    private final List<DaemonBridge.DaemonEventListener> cachedEventListeners = new CopyOnWriteArrayList<>();

    ZcodeDaemonCoordinator(
            Logger log,
            NodeDetector nodeDetector,
            Supplier<BridgeDirectoryResolver> directoryResolverSupplier,
            EnvironmentConfigurator envConfigurator,
            Consumer<Map<String, String>> customEnvConfigurator
    ) {
        this.log = log;
        this.nodeDetector = nodeDetector;
        this.directoryResolverSupplier = directoryResolverSupplier;
        this.envConfigurator = envConfigurator;
        this.customEnvConfigurator = customEnvConfigurator;
    }

    void addDaemonEventListener(DaemonBridge.DaemonEventListener listener) {
        if (listener == null) { return; }
        cachedEventListeners.add(listener);
        DaemonBridge current = daemonBridge;
        if (current != null && current.isAlive()) {
            current.addEventListener(listener);
        }
    }

    void removeDaemonEventListener(DaemonBridge.DaemonEventListener listener) {
        if (listener == null) { return; }
        cachedEventListeners.remove(listener);
        DaemonBridge current = daemonBridge;
        if (current != null && current.isAlive()) {
            current.removeEventListener(listener);
        }
    }

    DaemonBridge getDaemonBridge() {
        DaemonBridge current = daemonBridge;
        if (current != null && current.isAlive()) {
            return current;
        }
        if (System.currentTimeMillis() < daemonRetryAfter) {
            return null;
        }

        synchronized (daemonLock) {
            current = daemonBridge;
            if (current != null && current.isAlive()) {
                return current;
            }

            if (current != null && current.isIdleRetired()) {
                if (current.ensureRunning()) {
                    daemonRetryAfter = 0;
                    return current;
                }
                daemonRetryAfter = System.currentTimeMillis() + DAEMON_RETRY_DELAY_MS;
                return null;
            }

            daemonRetryAfter = System.currentTimeMillis() + DAEMON_RETRY_DELAY_MS;
            try {
                if (current != null) {
                    current.stop();
                }

                DaemonBridge newBridge = new DaemonBridge(
                        nodeDetector,
                        directoryResolverSupplier.get(),
                        envConfigurator,
                        customEnvConfigurator
                );
                if (newBridge.start()) {
                    daemonBridge = newBridge;
                    daemonRetryAfter = 0;
                    for (DaemonBridge.DaemonEventListener cached : cachedEventListeners) {
                        newBridge.addEventListener(cached);
                    }
                    log.info("[ZcodeDaemonCoordinator] Daemon bridge started successfully");
                    return newBridge;
                }
                log.warn("[ZcodeDaemonCoordinator] Failed to start daemon, falling back to one-shot");
            } catch (Exception e) {
                log.debug("[ZcodeDaemonCoordinator] Daemon init failed: " + e.getMessage());
            }
            return null;
        }
    }

    DaemonBridge getCurrentDaemonBridge() {
        return daemonBridge;
    }

    void shutdownDaemon() {
        CompletableFuture<?> runningPrewarm;
        DaemonBridge current;
        synchronized (daemonLock) {
            lifecycleGeneration++;
            runningPrewarm = prewarmFuture;
            prewarmFuture = null;
            current = daemonBridge;
            daemonBridge = null;
            daemonRetryAfter = 0;
        }
        if (runningPrewarm != null) {
            runningPrewarm.cancel(true);
        }
        if (current != null) {
            current.stop();
        }
    }

    void prewarmDaemonAsync(String cwd, String runtimeSessionEpoch) {
        prewarmDaemonAsync(cwd, runtimeSessionEpoch, null);
    }

    void prewarmDaemonAsync(String cwd, String runtimeSessionEpoch, String sessionId) {
        CompletableFuture<?> previous = prewarmFuture;
        if (previous != null && !previous.isDone()) {
            previous.cancel(true);
        }

        final long generation = lifecycleGeneration;
        prewarmFuture = CompletableFuture.runAsync(() -> {
            try {
                if (generation != lifecycleGeneration) {
                    return;
                }
                DaemonBridge daemon = getDaemonBridge();
                if (daemon == null) {
                    log.info("[ZcodeDaemonCoordinator] Prewarm skipped (daemon unavailable)");
                    return;
                }
                if (generation != lifecycleGeneration) {
                    daemon.stop();
                    return;
                }

                JsonObject params = new JsonObject();
                params.addProperty("cwd", cwd != null ? cwd : "");
                params.addProperty("sessionId", sessionId != null ? sessionId : "");
                params.addProperty("runtimeSessionEpoch", runtimeSessionEpoch != null ? runtimeSessionEpoch : "");
                // Match UI default so preconnect runtime is reused by default-mode sends
                // and tools go through the permission dialog (not a silent empty mode).
                params.addProperty("permissionMode", "default");
                params.addProperty("model", "");
                params.addProperty("streaming", true);
                // Resolve env file for this project (same logic as sendMessageViaDaemon)
                String envFile = null;
                try {
                    CodemossSettingsService settingsService = new CodemossSettingsService();
                    envFile = settingsService.getEnvFile(cwd);
                } catch (Exception e) {
                    log.warn("[ZcodeDaemonCoordinator] Failed to get env file for preconnect: " + e.getMessage());
                }
                JsonObject envObj = new JsonObject();
                if (envFile != null && !envFile.isEmpty() && !CodemossSettingsService.isEnvFileDisabled(envFile)) {
                    envObj.addProperty("envFile", envFile);
                    log.debug("[ZcodeDaemonCoordinator] preconnect envFile=" + envFile);
                }
                params.add("env", envObj);

                CompletableFuture<Boolean> preconnectFuture = daemon.sendCommand(
                        "zcode.preconnect",
                        params,
                        new DaemonBridge.DaemonOutputCallback() {
                            @Override
                            public void onLine(String line) {
                                if (line.startsWith("[SEND_ERROR]")) {
                                    log.warn("[ZcodeDaemonCoordinator] preconnect error: " + line);
                                }
                            }

                            @Override
                            public void onStderr(String text) {
                                log.debug("[ZcodeDaemonCoordinator] preconnect stderr: " + text);
                            }

                            @Override
                            public void onError(String error) {
                                log.warn("[ZcodeDaemonCoordinator] preconnect failed: " + error);
                            }

                            @Override
                            public void onComplete(boolean success) {
                                log.info("[ZcodeDaemonCoordinator] preconnect completed: " + success);
                            }
                        }
                );

                preconnectFuture.get(45, TimeUnit.SECONDS);
                log.info("[ZcodeDaemonCoordinator] prewarm completed for epoch=" +
                        (runtimeSessionEpoch != null ? runtimeSessionEpoch : "(none)"));
            } catch (Exception e) {
                log.debug("[ZcodeDaemonCoordinator] prewarm failed: " + e.getMessage());
            }
        });
    }

    void resetPersistentRuntime(String runtimeSessionEpoch) {
        DaemonBridge daemon = daemonBridge;
        if (daemon == null || !daemon.isAlive()) {
            log.info("[ZcodeDaemonCoordinator] Skip reset; daemon unavailable for epoch=" +
                    (runtimeSessionEpoch != null ? runtimeSessionEpoch : "(none)"));
            return;
        }

        try {
            JsonObject params = new JsonObject();
            params.addProperty("runtimeSessionEpoch", runtimeSessionEpoch != null ? runtimeSessionEpoch : "");
            CompletableFuture<Boolean> resetFuture = daemon.sendCommand(
                    "zcode.resetRuntime",
                    params,
                    new DaemonBridge.DaemonOutputCallback() {
                        @Override
                        public void onLine(String line) {
                            if (line != null && !line.isBlank()) {
                                log.debug("[ZcodeDaemonCoordinator] reset line: " + line);
                            }
                        }

                        @Override
                        public void onStderr(String text) {
                            if (text != null && !text.isBlank()) {
                                log.debug("[ZcodeDaemonCoordinator] reset stderr: " + text);
                            }
                        }

                        @Override
                        public void onError(String error) {
                            log.warn("[ZcodeDaemonCoordinator] reset error: " + error);
                        }

                        @Override
                        public void onComplete(boolean success) {
                            log.info("[ZcodeDaemonCoordinator] reset completed: success=" + success +
                                    " epoch=" + (runtimeSessionEpoch != null ? runtimeSessionEpoch : "(none)"));
                        }
                    }
            );
            resetFuture.get(15, TimeUnit.SECONDS);
        } catch (Exception e) {
            log.warn("[ZcodeDaemonCoordinator] reset failed: " + e.getMessage());
        }
    }
}
