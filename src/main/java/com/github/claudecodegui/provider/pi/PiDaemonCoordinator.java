package com.github.claudecodegui.provider.pi;

import com.github.claudecodegui.bridge.BridgeDirectoryResolver;
import com.github.claudecodegui.bridge.EnvironmentConfigurator;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.provider.common.DaemonBridge;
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
 * PI-specific daemon lifecycle owner.
 *
 * <p>The daemon hosts persistent PI RPC children, so the bridge reuses one
 * daemon process across turns while the Node service keys runtimes by
 * channelId + runtimeSessionEpoch.</p>
 */
class PiDaemonCoordinator {

    private static final long DAEMON_RETRY_DELAY_MS = 60_000;

    private final Logger log;
    private final NodeDetector nodeDetector;
    private final Supplier<BridgeDirectoryResolver> directoryResolverSupplier;
    private final EnvironmentConfigurator envConfigurator;
    private final Consumer<Map<String, String>> customEnvConfigurator;
    private final List<DaemonBridge.DaemonEventListener> cachedEventListeners =
            new CopyOnWriteArrayList<>();

    private volatile DaemonBridge daemonBridge;
    private final Object daemonLock = new Object();
    private volatile long daemonRetryAfter = 0;

    PiDaemonCoordinator(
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
        if (listener == null) {
            return;
        }
        cachedEventListeners.add(listener);
        DaemonBridge current = daemonBridge;
        if (current != null && current.isAlive()) {
            current.addEventListener(listener);
        }
    }

    void removeDaemonEventListener(DaemonBridge.DaemonEventListener listener) {
        if (listener == null) {
            return;
        }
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
                    current.stopGracefully();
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
                    log.info("[PiDaemonCoordinator] Daemon bridge started successfully");
                    return newBridge;
                }
                log.warn("[PiDaemonCoordinator] Failed to start daemon, falling back to one-shot");
            } catch (Exception e) {
                log.debug("[PiDaemonCoordinator] Daemon init failed: " + e.getMessage());
            }
            return null;
        }
    }

    DaemonBridge getCurrentDaemonBridge() {
        return daemonBridge;
    }

    void shutdownDaemon() {
        DaemonBridge current;
        synchronized (daemonLock) {
            current = daemonBridge;
            daemonBridge = null;
            daemonRetryAfter = 0;
        }
        if (current != null) {
            current.stopGracefully();
        }
    }

    void resetPersistentRuntime(String runtimeSessionEpoch, String channelId) {
        DaemonBridge daemon = daemonBridge;
        if (daemon == null || !daemon.isAlive()) {
            return;
        }
        JsonObject params = new JsonObject();
        if (channelId != null && !channelId.isBlank()) {
            params.addProperty("channelId", channelId);
        }
        if (runtimeSessionEpoch != null && !runtimeSessionEpoch.isBlank()) {
            params.addProperty("runtimeSessionEpoch", runtimeSessionEpoch);
        }
        try {
            CompletableFuture<Boolean> future = daemon.sendCommand(
                    "pi.resetRuntime",
                    params,
                    new DaemonBridge.DaemonOutputCallback() {
                        @Override public void onLine(String line) { }
                        @Override public void onStderr(String text) { }
                        @Override public void onError(String error) {
                            log.debug("[PiDaemonCoordinator] reset error: " + error);
                        }
                        @Override public void onComplete(boolean success) { }
                    }
            );
            future.get(5, TimeUnit.SECONDS);
        } catch (Exception e) {
            log.debug("[PiDaemonCoordinator] reset failed: " + e.getMessage());
        }
    }
}
