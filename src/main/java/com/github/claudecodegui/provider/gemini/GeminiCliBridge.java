package com.github.claudecodegui.provider.gemini;

import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.provider.common.MarkerCliBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;

import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Gemini (`agy`) CLI bridge.
 *
 * <p>Primary transport is persistent ACP ({@code agy acp}) hosted inside the
 * long-running Node daemon ({@code daemon.js} -> {@code persistent-agy-service.js}),
 * providing bidirectional permission dialogs, cancellation,
 * and warm session reuse. Falls back to one-shot {@code channel-manager.js}
 * only when the daemon cannot start.
 */
public class GeminiCliBridge extends MarkerCliBridge {

    private final GeminiHistoryReader historyReader;
    private final CodemossSettingsService settingsService = new CodemossSettingsService();
    private final GeminiDaemonCoordinator daemonCoordinator;
    private final GeminiDaemonRequestExecutor daemonRequestExecutor;
    private final Map<String, DaemonSend> daemonSends = new ConcurrentHashMap<>();

    private static final class DaemonSend {
        final String turnId = UUID.randomUUID().toString();
        DaemonBridge daemon;
        boolean cancelled;
    }

    public GeminiCliBridge() {
        this(new GeminiHistoryReader());
    }

    /** Test constructor so history loading can be pointed at an isolated fixture. */
    GeminiCliBridge(GeminiHistoryReader historyReader) {
        super(GeminiCliBridge.class);
        this.historyReader = historyReader;
        this.daemonCoordinator = new GeminiDaemonCoordinator(
                LOG,
                nodeDetector,
                this::getDirectoryResolver,
                envConfigurator,
                env -> configureProviderEnv(env, "{}")
        );
        this.daemonRequestExecutor = new GeminiDaemonRequestExecutor(LOG, this);
    }

    @Override
    protected String getProviderName() {
        return "gemini";
    }

    @Override
    protected String getStdinEnvKey() {
        return "GEMINI_USE_STDIN";
    }

    @Override
    protected void configureExtraEnv(Map<String, String> env) {
        // The ai-bridge silence-window reap reads its window from this var on
        // every send. Forwarded unconditionally — the documented default "30"
        // when the user never touched the setting (the default must not depend
        // on the Node side), "0" verbatim as the disable signal.
        env.put("GEMINI_IDLE_REAP_MINUTES", String.valueOf(resolveGeminiIdleReapMinutes()));
    }

    private int resolveGeminiIdleReapMinutes() {
        try {
            return settingsService.getGeminiIdleReapMinutes();
        } catch (Exception e) {
            LOG.warn("[Gemini] Failed to read gemini.idleReapMinutes, forwarding default: " + e.getMessage());
            return CodemossSettingsService.DEFAULT_GEMINI_IDLE_REAP_MINUTES;
        }
    }

    public DaemonBridge getCurrentDaemonBridgeForInspection() {
        return this.daemonCoordinator.getCurrentDaemonBridge();
    }

    public void shutdownDaemon() {
        this.daemonCoordinator.shutdownDaemon();
    }

    @Override
    public void interruptChannel(String channelId) {
        DaemonSend send = daemonSends.get(channelId != null ? channelId : "");
        if (send != null) {
            synchronized (send) {
                send.cancelled = true;
                if (send.daemon != null && send.daemon.isAlive()) {
                    daemonRequestExecutor.abort(send.daemon, send.turnId);
                }
            }
        }
        super.interruptChannel(channelId);
    }

    @Override
    public void cleanupAllProcesses() {
        shutdownDaemon();
        super.cleanupAllProcesses();
    }

    /** Package-private helper used by GeminiDaemonRequestExecutor to feed marker lines. */
    void dispatchDaemonOutputLine(
            String line,
            MessageCallback callback,
            SDKResult result,
            StringBuilder assistantContent,
            AtomicBoolean hadSendError,
            AtomicReference<String> lastNodeError
    ) {
        if (line.startsWith("[CONTEXT_USAGE] ")) {
            callback.onMessage("context_usage", line.substring("[CONTEXT_USAGE] ".length()));
        } else {
            processOutputLine(line, callback, result, assistantContent, hadSendError, lastNodeError);
        }
    }

    /** Package-private payload builder so daemon parameters are unit-testable. */
    JsonObject buildDaemonSendPayload(
            String channelId,
            String message,
            String sessionId,
            String cwd,
            String model,
            String reasoningEffort,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String dshPreset,
            Boolean thinking,
            String requestedCwd
    ) {
        JsonObject payload = buildCliStdinPayload(
                message, sessionId, cwd, model, reasoningEffort,
                attachments, permissionMode, dshPreset, thinking, requestedCwd);
        String bridgeSession = getSessionId();
        String epoch = (bridgeSession != null && !bridgeSession.isBlank())
                ? bridgeSession
                : (channelId != null && !channelId.isBlank() ? channelId : "default");
        payload.addProperty("runtimeSessionEpoch", epoch);
        JsonObject env = new JsonObject();
        env.addProperty("GEMINI_IDLE_REAP_MINUTES", String.valueOf(resolveGeminiIdleReapMinutes()));
        payload.add("env", env);
        return payload;
    }

    @Override
    protected CompletableFuture<SDKResult> sendMessageWithPayload(
            String channelId,
            String message,
            String sessionId,
            String cwd,
            String model,
            String reasoningEffort,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String dshPreset,
            String ompApprovalMode,
            Boolean thinking,
            String requestedCwd,
            MessageCallback callback
    ) {
        String channelKey = channelId != null ? channelId : "";
        DaemonSend send = new DaemonSend();
        daemonSends.put(channelKey, send);
        try {
            DaemonBridge daemon = daemonCoordinator.getDaemonBridge();
            synchronized (send) {
                if (send.cancelled) {
                    SDKResult cancelled = new SDKResult();
                    cancelled.cancelled = true;
                    cancelled.error = "User interrupted";
                    callback.onComplete(cancelled);
                    daemonSends.remove(channelKey, send);
                    return CompletableFuture.completedFuture(cancelled);
                }
                if (daemon != null) {
                    JsonObject params = buildDaemonSendPayload(
                            channelId, message, sessionId, cwd, model, reasoningEffort,
                            attachments, permissionMode, dshPreset, thinking, requestedCwd);
                    params.addProperty("turnId", send.turnId);
                    params.addProperty("executionScope", callback.executionScope());
                    send.daemon = daemon;
                    // Register and write the request before a matching stop can reach the daemon.
                    return daemonRequestExecutor.sendMessageViaDaemon(daemon, params, callback)
                            .whenComplete((result, error) -> daemonSends.remove(channelKey, send));
                }
            }
        } catch (RuntimeException e) {
            daemonSends.remove(channelKey, send);
            throw e;
        }

        daemonSends.remove(channelKey, send);
        LOG.info("[gemini] Daemon unavailable; falling back to per-process channel-manager mode");
        return super.sendMessageWithPayload(
                channelId, message, sessionId, cwd, model, reasoningEffort,
                attachments, permissionMode, dshPreset, ompApprovalMode, thinking, requestedCwd, callback);
    }

    @Override
    public List<JsonObject> getSessionMessages(String sessionId, String cwd) {
        try {
            return historyReader.getSessionMessages(sessionId, cwd);
        } catch (Exception e) {
            LOG.warn("[Gemini] Failed to load session messages: " + e.getMessage());
            return Collections.emptyList();
        }
    }
}
