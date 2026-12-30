package com.github.claudecodegui.provider.pi;

import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.provider.common.MarkerCliBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SteerReceiptMapper;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Supplier;

/**
 * PI CLI bridge.
 *
 * <p>The primary transport is a persistent {@code pi --mode rpc} runtime
 * hosted inside the Node daemon. The one-shot print path remains as a
 * fallback when the daemon cannot start. PI exposes native steering only in
 * RPC mode, so the bridge forwards live steer and capability probes through
 * the daemon.
 */
public class PiCliBridge extends MarkerCliBridge {

    private static final long STEER_REPLY_TIMEOUT_MS = 10_000;
    private static final long CAPABILITY_REPLY_TIMEOUT_MS = 10_000;

    private final PiDaemonCoordinator daemonCoordinator;
    private final PiDaemonRequestExecutor daemonRequestExecutor;
    private final List<DaemonBridge.DaemonEventListener> steerEventListeners =
            new CopyOnWriteArrayList<>();
    private final Map<String, DaemonSend> daemonSends = new ConcurrentHashMap<>();

    private volatile Supplier<String> steerSessionIdResolver = () -> null;
    private volatile Supplier<String> steerChannelIdResolver = () -> null;
    private volatile Supplier<String> steerEpochResolver = () -> null;

    private static final class DaemonSend {
        final String turnId = java.util.UUID.randomUUID().toString();
        final MessageCallback callback;
        volatile boolean cancelled;
        Transport transport = Transport.NONE;
        final String epoch;
        final String sessionId;

        DaemonSend(String epoch, String sessionId, MessageCallback callback) {
            this.callback = callback;
            this.epoch = epoch;
            this.sessionId = sessionId;
        }
    }

    private enum Transport {
        NONE,
        DAEMON,
        ONE_SHOT
    }

    public PiCliBridge() {
        super(PiCliBridge.class);
        this.daemonCoordinator = new PiDaemonCoordinator(
                LOG,
                nodeDetector,
                this::getDirectoryResolver,
                envConfigurator,
                null
        );
        this.daemonRequestExecutor = new PiDaemonRequestExecutor(LOG, this);
        this.daemonCoordinator.addDaemonEventListener(this::handlePiDaemonEvent);
    }

    @Override
    protected String getProviderName() {
        return "pi";
    }

    @Override
    protected String getStdinEnvKey() {
        return "PI_USE_STDIN";
    }

    @Override
    protected void configureExtraEnv(Map<String, String> env) {
        // Reserved for future PI-specific env (e.g. PI_OFFLINE).
    }

    public DaemonBridge getCurrentDaemonBridgeForInspection() {
        return daemonCoordinator.getCurrentDaemonBridge();
    }

    public void shutdownDaemon() {
        daemonSends.clear();
        daemonCoordinator.shutdownDaemon();
    }

    public void resetPersistentRuntime(String runtimeSessionEpoch, String channelId) {
        daemonCoordinator.resetPersistentRuntime(runtimeSessionEpoch, channelId);
    }

    public void setSteerSessionIdResolver(Supplier<String> resolver) {
        this.steerSessionIdResolver = resolver != null ? resolver : () -> null;
    }

    public void setSteerChannelIdResolver(Supplier<String> resolver) {
        this.steerChannelIdResolver = resolver != null ? resolver : () -> null;
    }

    public void setSteerEpochResolver(Supplier<String> resolver) {
        this.steerEpochResolver = resolver != null ? resolver : () -> null;
    }

    /** Register a window-level listener for authoritative PI steer receipts. */
    public void addSteerEventListener(DaemonBridge.DaemonEventListener listener) {
        if (listener != null && !steerEventListeners.contains(listener)) {
            steerEventListeners.add(listener);
        }
    }

    public void removeSteerEventListener(DaemonBridge.DaemonEventListener listener) {
        if (listener != null) {
            steerEventListeners.remove(listener);
        }
    }

    void handlePiDaemonEvent(String event, JsonObject data) {
        if (!"steer_result".equals(event) || data == null) {
            return;
        }
        String steerId = primitiveString(data, "steerId");
        String status = primitiveString(data, "status");
        if (steerId == null || steerId.isBlank() || status == null || status.isBlank()) {
            return;
        }
        String channelId = primitiveString(data, "channelId");
        String expectedChannelId = safe(steerChannelIdResolver.get());
        if (!expectedChannelId.isEmpty() && !expectedChannelId.equals(channelId)) {
            return;
        }
        String sessionId = primitiveString(data, "sessionId");
        String expectedSessionId = safe(steerSessionIdResolver.get());
        if (!expectedSessionId.isEmpty() && !expectedSessionId.equals(sessionId)) {
            return;
        }
        publishSteerResult(data);
    }

    private void publishSteerResult(JsonObject receipt) {
        for (DaemonBridge.DaemonEventListener listener : steerEventListeners) {
            listener.onDaemonEvent("steer_result", receipt);
        }
    }

    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String sessionId,
            String cwd,
            String model,
            String reasoningEffort,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            Boolean thinking,
            String runtimeSessionEpoch,
            MessageCallback callback
    ) {
        return sendMessage(
                channelId, message, sessionId, cwd, model, reasoningEffort,
                attachments, permissionMode, thinking, runtimeSessionEpoch,
                callback, () -> true);
    }

    /**
     * Register the provider turn before claiming the session owner. A Stop
     * during attachment preparation or daemon selection then finds this send
     * and either cancels it before dispatch or aborts the registered daemon
     * request.
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String sessionId,
            String cwd,
            String model,
            String reasoningEffort,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            Boolean thinking,
            String runtimeSessionEpoch,
            MessageCallback callback,
            BooleanSupplier claimDispatch
    ) {
        JsonObject payload = buildCliStdinPayload(
                message, sessionId, cwd, model, reasoningEffort,
                attachments, permissionMode, null, thinking, null);
        return sendPreparedMessage(
                channelId, cwd, payload, runtimeSessionEpoch, attachments, callback, claimDispatch);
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

    private CompletableFuture<SDKResult> sendPreparedMessage(
            String channelId,
            String cwd,
            JsonObject payload,
            String runtimeSessionEpoch,
            List<ClaudeSession.Attachment> attachments,
            MessageCallback callback
    ) {
        return sendPreparedMessage(
                channelId, cwd, payload, runtimeSessionEpoch, attachments, callback, () -> true);
    }

    private CompletableFuture<SDKResult> sendPreparedMessage(
            String channelId,
            String cwd,
            JsonObject payload,
            String runtimeSessionEpoch,
            List<ClaudeSession.Attachment> attachments,
            MessageCallback callback,
            BooleanSupplier claimDispatch
    ) {
        String channelKey = channelId != null ? channelId : "";
        String epoch = resolveEpoch(runtimeSessionEpoch, channelId);
        String sessionId = payload.has("sessionId") && payload.get("sessionId").isJsonPrimitive()
                ? payload.get("sessionId").getAsString() : "";
        DaemonSend send = new DaemonSend(epoch, sessionId, callback);
        daemonSends.put(channelKey, send);
        try {
            if (claimDispatch != null && !claimDispatch.getAsBoolean()) {
                synchronized (send) {
                    send.cancelled = true;
                }
                daemonSends.remove(channelKey, send);
                return completedCancelled(callback);
            }
            DaemonBridge daemon = daemonCoordinator.getDaemonBridge();
            synchronized (send) {
                if (send.cancelled) {
                    daemonSends.remove(channelKey, send);
                    return completedCancelled(callback);
                }
                if (daemon != null) {
                    payload.addProperty("channelId", channelKey);
                    payload.addProperty("runtimeSessionEpoch", epoch);
                    payload.addProperty("turnId", send.turnId);
                    payload.addProperty("executionScope", callback.executionScope());
                    send.transport = Transport.DAEMON;
                    return daemonRequestExecutor.sendMessageViaDaemon(daemon, payload, callback)
                            .whenComplete((result, error) -> daemonSends.remove(channelKey, send));
                }
                send.transport = Transport.ONE_SHOT;
            }
        } catch (RuntimeException e) {
            daemonSends.remove(channelKey, send);
            throw e;
        }

        LOG.info("[PI] Daemon unavailable; falling back to per-process channel-manager mode");
        return sendCliPayload(
                channelId, cwd, payload, attachments, callback, () -> send.cancelled)
                .whenComplete((result, error) -> daemonSends.remove(channelKey, send));
    }

    private CompletableFuture<SDKResult> completedCancelled(MessageCallback callback) {
        SDKResult result = new SDKResult();
        result.cancelled = true;
        result.error = "User interrupted";
        callback.onComplete(result);
        return CompletableFuture.completedFuture(result);
    }

    /** Package-private helper used by PiDaemonRequestExecutor to feed marker lines. */
    void dispatchDaemonOutputLine(
            String line,
            MessageCallback callback,
            SDKResult result,
            StringBuilder assistantContent,
            AtomicBoolean hadSendError,
            AtomicReference<String> lastNodeError
    ) {
        processOutputLine(line, callback, result, assistantContent, hadSendError, lastNodeError);
    }

    @Override
    public void interruptChannel(String channelId) {
        String channelKey = channelId != null ? channelId : "";
        DaemonSend send = daemonSends.get(channelKey);
        if (send != null) {
            Transport transport;
            synchronized (send) {
                send.cancelled = true;
                transport = send.transport;
            }
            if (transport == Transport.NONE) return;
            if (transport == Transport.DAEMON) {
                DaemonBridge daemon = daemonCoordinator.getCurrentDaemonBridge();
                JsonObject params = new JsonObject();
                params.addProperty("channelId", channelKey);
                params.addProperty("runtimeSessionEpoch", send.epoch);
                params.addProperty("sessionId", send.sessionId);
                params.addProperty("turnId", send.turnId);
                CompletableFuture<Boolean> stopped = daemon != null && daemon.isAlive()
                        ? daemonRequestExecutor.abort(daemon, params) : CompletableFuture.completedFuture(false);
                stopped.thenAccept(success -> {
                    if (!success) {
                        LOG.warn("[PI] Failed to stop the active turn");
                        send.callback.onStopFailure("PI could not stop the active turn");
                    }
                });
            }
        }
        super.interruptChannel(channelId);
    }

    @Override
    public void cleanupAllProcesses() {
        shutdownDaemon();
        super.cleanupAllProcesses();
    }

    /** The runtime epoch and session identity come from the probe for the clicked turn. */
    public CompletableFuture<JsonObject> steerLive(
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            String sessionEpoch,
            String sessionId,
            String turnId
    ) {
        return steerLive(steerId, text, attachments, sessionEpoch, sessionId, turnId, STEER_REPLY_TIMEOUT_MS);
    }

    CompletableFuture<JsonObject> steerLive(
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            String sessionEpoch,
            String sessionId,
            String turnId,
            long replyTimeoutMs
    ) {
        if (steerId == null || steerId.isBlank()) {
            return CompletableFuture.completedFuture(steerReject(steerId, "invalid_steer_id"));
        }
        DaemonBridge daemon = daemonCoordinator.getCurrentDaemonBridge();
        if (daemon == null || !daemon.isAlive()) {
            return CompletableFuture.completedFuture(steerReject(steerId, "no_active_turn"));
        }
        String channelId = safe(steerChannelIdResolver.get());
        if (turnId == null || turnId.isBlank() || !matchesSteerTarget(channelId, sessionEpoch, sessionId)) {
            return CompletableFuture.completedFuture(steerReject(steerId, "no_active_turn"));
        }

        JsonObject params = new JsonObject();
        params.addProperty("steerId", steerId);
        params.addProperty("turnId", turnId);
        params.addProperty("message", text != null ? text : "");
        params.addProperty("channelId", channelId);
        params.addProperty("runtimeSessionEpoch", sessionEpoch);
        params.addProperty("sessionId", sessionId);
        if (attachments != null && !attachments.isEmpty()) {
            params.add("attachments", buildAttachmentArray(attachments));
        }

        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();
        AtomicBoolean settled = new AtomicBoolean();
        Consumer<JsonObject> settle = result -> {
            if (!settled.compareAndSet(false, true)) {
                return;
            }
            if (resultFuture.complete(result)) {
                return;
            }
            if (result == null) {
                return;
            }
            SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);
            if (!SteerReceiptMapper.REJECTED.equals(outcome.getStatus())
                    || !matchesSteerTarget(channelId, sessionEpoch, sessionId)) {
                return;
            }
            JsonObject receipt = new JsonObject();
            receipt.addProperty("steerId", steerId);
            receipt.addProperty("turnId", turnId);
            receipt.addProperty("sessionId", sessionId);
            receipt.addProperty("runtimeSessionEpoch", sessionEpoch);
            receipt.addProperty("status", outcome.getStatus());
            receipt.addProperty("reason", outcome.getReason());
            publishSteerResult(receipt);
        };

        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override public void onLine(String line) { }
            @Override public void onStderr(String text) { }

            @Override
            public void onResult(JsonObject response) {
                JsonObject result = resultOf(response);
                String echoedId = primitiveString(result, "steerId");
                JsonElement accepted = result != null ? result.get("accepted") : null;
                boolean valid = accepted != null && accepted.isJsonPrimitive()
                        && accepted.getAsJsonPrimitive().isBoolean()
                        && (echoedId == null || echoedId.isEmpty() || steerId.equals(echoedId));
                settle.accept(valid ? result : null);
            }

            @Override
            public void onError(String error) {
                settle.accept(null);
            }

            @Override
            public void onComplete(boolean success) {
                if (!resultFuture.isDone()) {
                    settle.accept(null);
                }
            }
        };

        try {
            daemon.sendCommandToRunning("pi.steer", params, callback).exceptionally(error -> {
                settle.accept(error instanceof DaemonBridge.CommandNotWrittenException
                        ? steerReject(steerId, "no_active_turn") : null);
                return false;
            });
        } catch (RuntimeException error) {
            settle.accept(null);
        }
        return resultFuture.completeOnTimeout(null, replyTimeoutMs, TimeUnit.MILLISECONDS);
    }

    /** Probe the live PI runtime for a streaming turn that can accept a steer. */
    public CompletableFuture<JsonObject> getCapabilities(String sessionId) {
        String channelId = safe(steerChannelIdResolver.get());
        String epoch = resolveEpoch(null, channelId);
        String probeSessionId = sessionId != null && !sessionId.isBlank()
                ? sessionId : safe(steerSessionIdResolver.get());
        if (channelId.isEmpty() || epoch.isEmpty() || probeSessionId.isEmpty()
                || !matchesSteerTarget(channelId, epoch, probeSessionId)) {
            return CompletableFuture.completedFuture(capabilities(false, null));
        }
        DaemonBridge daemon = daemonCoordinator.getCurrentDaemonBridge();
        if (daemon == null || !daemon.isAlive()) {
            return CompletableFuture.completedFuture(capabilities(false, null));
        }

        JsonObject params = new JsonObject();
        params.addProperty("channelId", channelId);
        params.addProperty("runtimeSessionEpoch", epoch);
        params.addProperty("sessionId", probeSessionId);

        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();
        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override public void onLine(String line) { }
            @Override public void onStderr(String text) { }

            @Override
            public void onResult(JsonObject response) {
                if (resultFuture.isDone()) {
                    return;
                }
                JsonObject result = resultOf(response);
                String resultEpoch = primitiveString(result, "runtimeSessionEpoch");
                String resultSession = primitiveString(result, "sessionId");
                String turnId = primitiveString(result, "turnId");
                boolean steer = turnId != null && !turnId.isBlank() && boolField(result, "steer")
                        && epoch.equals(resultEpoch)
                        && probeSessionId.equals(resultSession);
                JsonObject caps = capabilities(steer, steer ? epoch : null);
                if (steer) {
                    caps.addProperty("turnId", turnId);
                }
                resultFuture.complete(caps);
            }

            @Override
            public void onError(String error) {
                resultFuture.complete(capabilities(false, null));
            }

            @Override
            public void onComplete(boolean success) {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(capabilities(false, null));
                }
            }
        };

        try {
            daemon.sendCommandToRunning("pi.getCapabilities", params, callback)
                    .exceptionally(error -> {
                        resultFuture.complete(capabilities(false, null));
                        return false;
                    });
        } catch (RuntimeException error) {
            return CompletableFuture.completedFuture(capabilities(false, null));
        }
        return resultFuture.completeOnTimeout(
                capabilities(false, null), CAPABILITY_REPLY_TIMEOUT_MS, TimeUnit.MILLISECONDS);
    }

    private boolean matchesSteerTarget(String channelId, String epoch, String sessionId) {
        if (channelId == null || channelId.isBlank()
                || epoch == null || epoch.isBlank()
                || sessionId == null || sessionId.isBlank()) {
            return false;
        }
        String resolvedChannel = safe(steerChannelIdResolver.get());
        String resolvedEpoch = safe(steerEpochResolver.get());
        String resolvedSession = safe(steerSessionIdResolver.get());
        return (resolvedChannel.isEmpty() || channelId.equals(resolvedChannel))
                && (resolvedEpoch.isEmpty() || epoch.equals(resolvedEpoch))
                && (resolvedSession.isEmpty() || sessionId.equals(resolvedSession));
    }

    private String resolveEpoch(String explicit, String channelId) {
        if (explicit != null && !explicit.isBlank()) {
            return explicit;
        }
        String resolved = safe(steerEpochResolver.get());
        if (!resolved.isEmpty()) {
            return resolved;
        }
        String sessionId = safe(getSessionId());
        if (!sessionId.isEmpty()) {
            return sessionId;
        }
        return !safe(channelId).isEmpty() ? channelId : "default";
    }

    private static JsonObject resultOf(JsonObject response) {
        return response != null && response.has("result") && response.get("result").isJsonObject()
                ? response.getAsJsonObject("result") : null;
    }

    private static JsonObject steerReject(String steerId, String reason) {
        JsonObject reject = new JsonObject();
        reject.addProperty("accepted", false);
        reject.addProperty("steerId", steerId != null ? steerId : "");
        reject.addProperty("reason", reason);
        return reject;
    }

    private static JsonObject capabilities(boolean steer, String epoch) {
        JsonObject caps = new JsonObject();
        caps.addProperty("steer", steer);
        if (epoch != null && !epoch.isBlank()) {
            caps.addProperty("runtimeSessionEpoch", epoch);
        }
        return caps;
    }

    private static JsonArray buildAttachmentArray(List<ClaudeSession.Attachment> attachments) {
        JsonArray array = new JsonArray();
        for (ClaudeSession.Attachment attachment : attachments) {
            if (attachment == null) {
                continue;
            }
            JsonObject item = new JsonObject();
            item.addProperty("fileName", attachment.fileName != null ? attachment.fileName : "");
            item.addProperty("mediaType", attachment.mediaType != null ? attachment.mediaType : "");
            item.addProperty("data", attachment.data != null ? attachment.data : "");
            array.add(item);
        }
        return array;
    }

    private static boolean boolField(JsonObject object, String name) {
        if (object == null || !object.has(name) || object.get(name).isJsonNull()
                || !object.get(name).isJsonPrimitive()
                || !object.get(name).getAsJsonPrimitive().isBoolean()) {
            return false;
        }
        return object.get(name).getAsBoolean();
    }

    private static String primitiveString(JsonObject object, String name) {
        if (object == null || !object.has(name) || object.get(name).isJsonNull()
                || !object.get(name).isJsonPrimitive()
                || !object.get(name).getAsJsonPrimitive().isString()) {
            return null;
        }
        return object.get(name).getAsString();
    }

    private static String safe(String value) {
        return value != null ? value.trim() : "";
    }

    @Override
    public List<JsonObject> getSessionMessages(String sessionId, String cwd) {
        try {
            return new PiHistoryReader().getSessionMessages(sessionId, cwd);
        } catch (Exception e) {
            LOG.warn("[PI] Failed to load session messages: " + e.getMessage());
            return Collections.emptyList();
        }
    }

    @Override
    public List<JsonObject> getSessionMessages(String sessionId, String cwd,
                                               BooleanSupplier cancellation) {
        return getSessionMessagesWithCancellation(cancellation,
                token -> new PiHistoryReader().getSessionMessages(sessionId, cwd, token), "PI");
    }
}
