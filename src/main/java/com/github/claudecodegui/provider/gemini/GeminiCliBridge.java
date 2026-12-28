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

    public enum PermissionModeSwitchResult {
        APPLIED,
        DEFERRED_UNTIL_NEXT_TURN,
        DEFERRED_UNTIL_SESSION_READY,
        NOT_APPLIED,
        FAILED;

        static PermissionModeSwitchResult fromProtocolStatus(String status) {
            return switch (status != null ? status : "") {
                case "applied" -> APPLIED;
                case "deferred-until-next-turn" -> DEFERRED_UNTIL_NEXT_TURN;
                case "deferred-until-session-ready" -> DEFERRED_UNTIL_SESSION_READY;
                case "not-applied" -> NOT_APPLIED;
                default -> FAILED;
            };
        }
    }

    static final String AGY_DISABLE_AUTO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE";
    static final String AGY_DISABLE_AUTO_UPDATE_VALUE = "true";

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

    /** Routes background task snapshots from each replacement daemon to its chat window. */
    public GeminiCliBridge(DaemonBridge.DaemonEventListener listener) {
        this(new GeminiHistoryReader(), listener);
    }

    /** Test constructor so history loading can be pointed at an isolated fixture. */
    GeminiCliBridge(GeminiHistoryReader historyReader) {
        this(historyReader, null);
    }

    private GeminiCliBridge(GeminiHistoryReader historyReader, DaemonBridge.DaemonEventListener listener) {
        super(GeminiCliBridge.class);
        this.historyReader = historyReader;
        this.daemonCoordinator = new GeminiDaemonCoordinator(
                LOG,
                this.nodeDetector,
                this::getDirectoryResolver,
                this.envConfigurator,
                env -> this.configureProviderEnv(env, "{}"),
                listener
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
        // Disable agy's background auto-updater (must be "true"; numeric "1" is ignored)
        // so headless IDE spawns do not flash a Windows console window or contend on update.lock.
        env.put(AGY_DISABLE_AUTO_UPDATE_ENV, AGY_DISABLE_AUTO_UPDATE_VALUE);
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

    /** Restore task state without starting a process for a history-only session. */
    public void replayBackgroundTasks(String sessionId, String epoch) {
        DaemonBridge daemon = this.daemonCoordinator.getCurrentDaemonBridge();
        if (daemon != null) {
            daemon.replayGeminiBackgroundTasks(sessionId, epoch);
        }
    }

    public void shutdownDaemon() {
        this.daemonCoordinator.shutdownDaemon();
    }

    /**
     * Push a permission-mode change to an already-running Gemini daemon so the
     * active ACP session switches mode (or enters bridge-side auto-approve)
     * mid-turn without cold-starting a daemon when none is alive.
     */
    public CompletableFuture<PermissionModeSwitchResult> setPermissionModeLive(String sessionId, String epoch, String mode) {
        DaemonBridge daemon = this.daemonCoordinator.getCurrentDaemonBridge();
        if (daemon == null || !daemon.isAlive()) {
            return CompletableFuture.completedFuture(PermissionModeSwitchResult.NOT_APPLIED);
        }
        return daemonRequestExecutor.setPermissionMode(daemon, sessionId, epoch, mode);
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

    /** Adds daemon-only settings to the prepared turn payload. */
    void addDaemonSendParameters(JsonObject payload, String channelId, String runtimeSessionEpoch) {
        String epoch = runtimeSessionEpoch;
        if (epoch == null || epoch.isBlank()) {
            // Generic bridge callers predate the session epoch and still scope by their bridge or channel.
            String bridgeSession = getSessionId();
            epoch = (bridgeSession != null && !bridgeSession.isBlank())
                    ? bridgeSession
                    : (channelId != null && !channelId.isBlank() ? channelId : "default");
        }
        payload.addProperty("runtimeSessionEpoch", epoch);
        JsonObject env = new JsonObject();
        env.addProperty("GEMINI_IDLE_REAP_MINUTES", String.valueOf(resolveGeminiIdleReapMinutes()));
        payload.add("env", env);
    }

    /**
     * Immutable Gemini turn parameters shared between the daemon ACP and print fallback paths.
     */
    public record TurnRequest(
            String channelId,
            String message,
            String sessionId,
            String runtimeSessionEpoch,
            String cwd,
            String model,
            String reasoningEffort,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            Boolean thinking,
            String requestedCwd,
            boolean geminiSandbox
    ) {
    }

    /**
     * Gemini-specific send entry point that forwards the independent sandbox toggle
     * alongside the unified permission mode on both daemon ACP and print fallback paths.
     */
    public CompletableFuture<SDKResult> sendMessage(TurnRequest request, MessageCallback callback) {
        JsonObject payload = buildCliStdinPayload(
                request.message(), request.sessionId(), request.cwd(), request.model(), request.reasoningEffort(),
                request.attachments(), request.permissionMode(), null, request.thinking(), request.requestedCwd());
        payload.addProperty("geminiSandbox", request.geminiSandbox());
        return sendPreparedMessage(
                request.channelId(), request.cwd(), payload, request.runtimeSessionEpoch(),
                request.attachments(), callback);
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
        JsonObject payload = buildCliStdinPayload(
                message, sessionId, cwd, model, reasoningEffort,
                attachments, permissionMode, dshPreset, thinking, requestedCwd);
        if (ompApprovalMode != null) {
            payload.addProperty("approvalMode", ompApprovalMode);
        }
        return sendPreparedMessage(channelId, cwd, payload, null, attachments, callback);
    }

    /** Uses the same turn payload for daemon ACP and the single-process print fallback. */
    private CompletableFuture<SDKResult> sendPreparedMessage(
            String channelId, String cwd, JsonObject payload, String runtimeSessionEpoch,
            List<ClaudeSession.Attachment> attachments, MessageCallback callback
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
                    addDaemonSendParameters(payload, channelId, runtimeSessionEpoch);
                    payload.addProperty("turnId", send.turnId);
                    payload.addProperty("executionScope", callback.executionScope());
                    send.daemon = daemon;
                    // Register and write the request before a matching stop can reach the daemon.
                    return daemonRequestExecutor.sendMessageViaDaemon(daemon, payload, callback)
                            .whenComplete((result, error) -> daemonSends.remove(channelKey, send));
                }
            }
        } catch (RuntimeException e) {
            daemonSends.remove(channelKey, send);
            throw e;
        }

        daemonSends.remove(channelKey, send);
        LOG.info("[gemini] Daemon unavailable; falling back to per-process channel-manager mode");
        return sendCliPayload(channelId, cwd, payload, attachments, callback);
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
