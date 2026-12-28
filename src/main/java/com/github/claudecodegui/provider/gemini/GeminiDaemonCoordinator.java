package com.github.claudecodegui.provider.gemini;

import com.github.claudecodegui.bridge.BridgeDirectoryResolver;
import com.github.claudecodegui.bridge.EnvironmentConfigurator;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.provider.common.DaemonBridge;
import com.intellij.openapi.diagnostic.Logger;

import java.util.Map;
import java.util.function.Consumer;
import java.util.function.Supplier;

/**
 * Gemini (`agy acp`) dedicated daemon lifecycle owner (mirrors GrokDaemonCoordinator).
 *
 * <p>Manages a long-running Node {@code daemon.js} bridge that hosts persistent
 * {@code agy acp} child processes across turns, inheriting {@code CLAUDE_SESSION_ID}
 * and {@code CLAUDE_PERMISSION_DIR} from {@link EnvironmentConfigurator} so ACP
 * {@code session/request_permission} requests route straight into IntelliJ's
 * native {@code PermissionService} dialog.
 */
class GeminiDaemonCoordinator {

    private static final long DAEMON_RETRY_DELAY_MS = 60_000;

    private final Logger log;
    private final NodeDetector nodeDetector;
    private final Supplier<BridgeDirectoryResolver> directoryResolverSupplier;
    private final EnvironmentConfigurator envConfigurator;
    private final Consumer<Map<String, String>> customEnvConfigurator;
    private final DaemonBridge.DaemonEventListener listener;

    private volatile DaemonBridge daemonBridge;
    private final Object daemonLock = new Object();
    private volatile long daemonRetryAfter = 0;

    GeminiDaemonCoordinator(
            Logger log,
            NodeDetector nodeDetector,
            Supplier<BridgeDirectoryResolver> directoryResolverSupplier,
            EnvironmentConfigurator envConfigurator,
            Consumer<Map<String, String>> customEnvConfigurator,
            DaemonBridge.DaemonEventListener listener
    ) {
        this.log = log;
        this.nodeDetector = nodeDetector;
        this.directoryResolverSupplier = directoryResolverSupplier;
        this.envConfigurator = envConfigurator;
        this.customEnvConfigurator = customEnvConfigurator;
        this.listener = listener;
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
                    current.removeEventListener(this.listener);
                }

                DaemonBridge newBridge = new DaemonBridge(
                        nodeDetector,
                        directoryResolverSupplier.get(),
                        envConfigurator,
                        customEnvConfigurator
                );
                if (newBridge.start()) {
                    newBridge.addEventListener(this.listener);
                    daemonBridge = newBridge;
                    daemonRetryAfter = 0;
                    log.info("[GeminiDaemonCoordinator] Daemon bridge started successfully");
                    return newBridge;
                }
                log.warn("[GeminiDaemonCoordinator] Failed to start daemon, falling back to one-shot");
            } catch (Exception e) {
                log.debug("[GeminiDaemonCoordinator] Daemon init failed: " + e.getMessage());
            }
            return null;
        }
    }

    DaemonBridge getCurrentDaemonBridge() {
        return daemonBridge;
    }

    void replayBackgroundTasks(String sessionId, String epoch) {
        synchronized (this.daemonLock) {
            if (this.daemonBridge != null) {
                this.daemonBridge.replayGeminiBackgroundTasks(sessionId, epoch);
            } else if (this.listener != null) {
                this.listener.onDaemonEvent("task_event", DaemonBridge.emptyGeminiTasks(sessionId, epoch));
            }
        }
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
            current.removeEventListener(this.listener);
        }
    }
}
