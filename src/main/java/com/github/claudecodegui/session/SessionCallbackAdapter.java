package com.github.claudecodegui.session;

import com.github.claudecodegui.handler.PermissionHandler;
import com.github.claudecodegui.permission.PermissionRequest;
import com.github.claudecodegui.util.JsUtils;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.vfs.VirtualFileManager;
import com.intellij.util.Alarm;

import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;

/**
 * Named implementation of ClaudeSession.SessionCallback.
 * Replaces the large anonymous inner class in setupSessionCallbacks().
 * Delegates streaming events to StreamMessageCoalescer and UI events to JavaScript callbacks.
 */
public class SessionCallbackAdapter implements ClaudeSession.SessionCallback {

    private static final Logger LOG = Logger.getInstance(SessionCallbackAdapter.class);
    /** Throttle interval targeting ~30fps to balance responsiveness with UI thread load. */
    private static final int DELTA_THROTTLE_MS = 33;
    private static final int STREAM_END_FALLBACK_DELAY_MS = 5_000;

    /**
     * Callback interface for JavaScript calls from session events.
     */
    public interface JsTarget {
        void callJavaScript(String functionName, String... args);

        /** Backend activity remains observable when a remote renderer is hidden or disconnected. */
        default void onAssistantActivity() { }

        /** The bound turn ended with an error; the tab strip paints it red. */
        default void onTurnFailed() { }
    }

    private final StreamMessageCoalescer streamCoalescer;
    private final JsTarget jsTarget;
    private final PermissionHandler permissionHandler;
    private final BooleanSupplier slashCommandsFetchedSupplier;
    private final Runnable streamEndCallback;
    private final StreamDeltaThrottler contentDeltaThrottler;
    private final StreamDeltaThrottler thinkingDeltaThrottler;
    private final Alarm streamEndFallbackAlarm;
    private volatile boolean active = true;
    /** Orders deactivation, message publication and turn handoff with terminal queue writes. */
    private final Object lifecycleLock = new Object();

    // A previous alarm can still be checking its snapshot while the next turn
    // starts. Never let that alarm claim the successor's one-shot delivery.
    private static final class StreamDelivery {
        // Remains zero if the request fails before its first stream start.
        volatile long streamId;
        final AtomicBoolean ending = new AtomicBoolean();
        // Written under lifecycleLock, also read by the fallback scheduler.
        volatile boolean sent;
    }

    private volatile StreamDelivery streamDelivery = new StreamDelivery();
    private final AtomicReference<String> lastSessionId = new AtomicReference<>();
    /** Latest state callback, retained so stream end can capture the post-boundary raw tree. */
    private volatile List<ClaudeSession.Message> latestMessages;
    private volatile boolean assistantActivityObserved;
    private volatile boolean awaitingBlockDelta;
    private volatile boolean thinking;
    private volatile boolean requestActive;
    /** Last error already forwarded to the tab strip, so a repeated report does not repaint. */
    private volatile String lastStateError;

    public SessionCallbackAdapter(
            StreamMessageCoalescer streamCoalescer,
            JsTarget jsTarget,
            PermissionHandler permissionHandler,
            BooleanSupplier slashCommandsFetchedSupplier,
            Runnable streamEndCallback
    ) {
        this.streamCoalescer = streamCoalescer;
        this.jsTarget = jsTarget;
        this.permissionHandler = permissionHandler;
        this.slashCommandsFetchedSupplier = slashCommandsFetchedSupplier;
        this.streamEndCallback = streamEndCallback;
        this.contentDeltaThrottler = new StreamDeltaThrottler(
                DELTA_THROTTLE_MS,
                delta -> {
                    if (!isInactive()) {
                        notifyAssistantActivity();
                        jsTarget.callJavaScript("onContentDelta", JsUtils.escapeJs(delta));
                    }
                }
        );
        this.thinkingDeltaThrottler = new StreamDeltaThrottler(
                DELTA_THROTTLE_MS,
                delta -> {
                    if (!isInactive()) {
                        jsTarget.callJavaScript("onThinkingDelta", JsUtils.escapeJs(delta));
                    }
                }
        );
        this.streamEndFallbackAlarm = new Alarm(Alarm.ThreadToUse.SWING_THREAD);
    }

    /**
     * Drain buffered deltas before publishing a replay boundary.
     *
     * @return whether a block reset has closed the last block without a new delta yet
     */
    public boolean flushPendingDeltasForReplay() {
        if (this.isInactive()) {
            return false;
        }
        this.flushPendingDeltas();
        return this.awaitingBlockDelta;
    }

    private void flushPendingDeltas() {
        safeRun("contentDeltaThrottler.flushNow", this.contentDeltaThrottler::flushNow);
        safeRun("thinkingDeltaThrottler.flushNow", this.thinkingDeltaThrottler::flushNow);
    }

    /** Return the current thinking status for a newly attached frontend. */
    public boolean isThinking() {
        return !this.isInactive() && this.thinking;
    }

    public void deactivate() {
        synchronized (lifecycleLock) {
            if (!active) {
                return;
            }
            active = false;
            if (permissionHandler != null) {
                permissionHandler.cancelCodexFileReviews();
            }
        }
        contentDeltaThrottler.dispose();
        thinkingDeltaThrottler.dispose();
        streamEndFallbackAlarm.cancelAllRequests();
    }

    private boolean isInactive() {
        return !active;
    }

    @Override
    public void onMessageUpdate(List<ClaudeSession.Message> messages) {
        // Atomic vs deactivate(): a stale-session reload landing mid-transition
        // must not enqueue with a post-barrier sequence and resurrect the cleared list.
        synchronized (lifecycleLock) {
            if (!active) {
                return;
            }
            latestMessages = messages;
            streamCoalescer.enqueue(messages);
            // Restoring disk history must not create unread messages in background tabs.
            if ((requestActive || streamCoalescer.isStreamActive()) && messages != null && !messages.isEmpty()
                    && messages.get(messages.size() - 1).type == ClaudeSession.Message.Type.ASSISTANT) {
                notifyAssistantActivity();
            }
        }
    }

    @Override
    public void onStateChange(boolean busy, boolean loading, String error) {
        if (isInactive()) {
            return;
        }
        StreamDelivery delivery = streamDelivery;
        boolean wasActive = requestActive;
        requestActive = busy;
        if (busy && !wasActive) {
            assistantActivityObserved = false;
        } else if (wasActive && !busy && !loading && assistantActivityObserved) {
            notifyAssistantActivity();
        }
        if (busy && loading) {
            prepareSubmission();
        }
        // The webview queue owns JS-thread marshalling; only the VFS refresh needs the EDT.
        if (!loading && streamCoalescer.isStreamActive()) {
            LOG.debug("Suppressing showLoading(false) during active streaming");
            return;
        }
        publishLoading(loading, delivery);
        // Show error in status bar only (not as toast) to avoid duplicate notifications.
        if (error != null && !error.isEmpty()) {
            jsTarget.callJavaScript("updateStatus", JsUtils.escapeJs("Error: " + error));
            // A provider may report the same failure again on completion; the dot only needs it once.
            if (!error.equals(lastStateError)) {
                lastStateError = error;
                safeRun("tab failure notification", jsTarget::onTurnFailed);
            }
        } else {
            lastStateError = null;
        }
        if (!busy && !loading) {
            ApplicationManager.getApplication().invokeLater(() -> {
                if (!isInactive()) {
                    VirtualFileManager.getInstance().asyncRefresh(null);
                }
            });
        }
    }

    private void publishLoading(boolean loading, StreamDelivery delivery) {
        // The state change and the delayed snapshot can reach the browser in
        // separate batches. Both resets belong to the same finished stream.
        if (!loading && delivery.streamId > 0 && delivery.ending.get()) {
            jsTarget.callJavaScript("showLoading", "false", String.valueOf(delivery.streamId));
        } else {
            jsTarget.callJavaScript("showLoading", String.valueOf(loading));
        }
    }

    private void prepareSubmission() {
        StreamDelivery previous = streamDelivery;
        if (!previous.ending.get() || streamCoalescer.isStreamActive()) {
            return;
        }
        streamEndFallbackAlarm.cancelAllRequests();
        synchronized (lifecycleLock) {
            if (isInactive() || previous != streamDelivery) {
                return;
            }
            streamDelivery = new StreamDelivery();
            assistantActivityObserved = false;
            // Native Stop can release a queued send before the old snapshot
            // finishes. Close its row before publishing the next loading=true.
            // The new submission might fail without ever starting a stream.
            if (previous.streamId > 0 && !previous.sent) {
                queueStreamEnd(-1L, previous);
            }
        }
    }

    @Override
    public void onStatusMessage(String message) {
        if (isInactive() || message == null || message.trim().isEmpty()) {
            return;
        }
        jsTarget.callJavaScript("updateStatus", JsUtils.escapeJs(message));
    }

    /** Publishes a session identity or an empty ID after transcript expiry. */
    @Override
    public void onSessionIdReceived(String sessionId) {
        onSessionIdReceived(sessionId, null);
    }

    @Override
    public void onSessionIdReceived(String sessionId, String transitionToken) {
        if (this.isInactive() || sessionId == null) {
            return;
        }
        sessionId = sessionId.trim();
        // Atomic check-and-record: concurrent emissions of the same id are
        // forwarded exactly once.
        if (sessionId.equals(lastSessionId.getAndSet(sessionId)) && transitionToken == null) {
            return;
        }
        LOG.info("Session ID: " + sessionId);
        if (transitionToken == null) {
            jsTarget.callJavaScript("setSessionId", JsUtils.escapeJs(sessionId));
        } else {
            jsTarget.callJavaScript("setSessionId", JsUtils.escapeJs(sessionId), JsUtils.escapeJs(transitionToken));
        }
    }

    @Override
    public void onPermissionRequested(PermissionRequest request) {
        if (isInactive()) {
            return;
        }
        Runnable show = permissionHandler.preparePermissionDialog(request);
        ApplicationManager.getApplication().invokeLater(() -> {
            if (isInactive()) {
                return;
            }
            show.run();
        });
    }

    @Override
    public void onThinkingStatusChanged(boolean isThinking) {
        if (this.isInactive()) {
            return;
        }
        this.thinking = isThinking;
        this.jsTarget.callJavaScript("showThinkingStatus", String.valueOf(isThinking));
        LOG.debug("Thinking status changed: " + isThinking);
    }

    @Override
    public void onSlashCommandsReceived(List<String> slashCommands) {
        // No longer send old-format (string array) commands to the frontend.
        // Reasons:
        // 1. The full command list (with descriptions) was already fetched from getSlashCommands() during init.
        // 2. The commands received here are in old format (names only, no descriptions).
        // 3. Sending to frontend would overwrite the full command list, losing descriptions.
        int incomingCount = slashCommands != null ? slashCommands.size() : 0;
        LOG.debug("onSlashCommandsReceived called (old format, ignored). incoming=" + incomingCount);

        if (slashCommands != null && !slashCommands.isEmpty() && !slashCommandsFetchedSupplier.getAsBoolean()) {
            LOG.debug("Received " + incomingCount + " slash commands (old format), but keeping existing commands with descriptions");
        }
    }

    @Override
    public void onSummaryReceived(String summary) {
        LOG.debug("Summary received: " + (summary != null ? summary.substring(0, Math.min(50, summary.length())) : "null"));
        if (isInactive() || summary == null || summary.trim().isEmpty()) {
            return;
        }
        jsTarget.callJavaScript("showSummary", JsUtils.escapeJs(summary));
    }

    @Override
    public void onNodeLog(String log) {
        LOG.debug("Node log: " + (log != null ? log.substring(0, Math.min(100, log.length())) : "null"));
    }

    // ===== Streaming callback methods =====

    @Override
    public void onStreamStart() {
        if (isInactive()) {
            return;
        }
        streamEndFallbackAlarm.cancelAllRequests();
        StreamDelivery delivery = new StreamDelivery();
        synchronized (lifecycleLock) {
            if (isInactive()) {
                return;
            }
            streamDelivery = delivery;
        }
        latestMessages = null;
        assistantActivityObserved = false;
        this.awaitingBlockDelta = false;
        contentDeltaThrottler.reset();
        thinkingDeltaThrottler.reset();
        // The queue preserves this lifecycle edge ahead of all following deltas.
        jsTarget.callJavaScript("showLoading", "true");
        delivery.streamId = this.streamCoalescer.onStreamStart();
        this.jsTarget.callJavaScript("onStreamStart", "", "", "", String.valueOf(delivery.streamId));
        LOG.debug("Stream started - notified frontend with loading=true");
    }

    @Override
    public void onStreamEnd() {
        StreamDelivery delivery = streamDelivery;
        if (isInactive() || !delivery.ending.compareAndSet(false, true)) {
            return;
        }
        this.thinking = false;

        safeRun("contentDeltaThrottler.flushNow", contentDeltaThrottler::flushNow);
        safeRun("thinkingDeltaThrottler.flushNow", thinkingDeltaThrottler::flushNow);

        List<ClaudeSession.Message> finalMessages = latestMessages;
        // The flush propagates a genuine bug rather than swallowing it, but this
        // method still owns the turn's teardown: skipping the two lines below would
        // leave streamActive true and the frontend waiting on a stream-end signal
        // that never comes. Contain the failure so the cleanup and the fallback
        // alarm always run — the alarm is what delivers the signal in that case.
        safeRun("streamCoalescer.flush", () -> streamCoalescer.flush(finalMessages,
                sequence -> sendStreamEndToFrontend(sequence, delivery)));
        safeRun("streamCoalescer.onStreamEnd", streamCoalescer::onStreamEnd);

        if (delivery == streamDelivery && !delivery.sent) {
            scheduleStreamEndFallback(delivery);
        }
    }

    private void scheduleStreamEndFallback(StreamDelivery delivery) {
        streamEndFallbackAlarm.addRequest(() -> {
            if (delivery != streamDelivery || delivery.sent || isInactive()) {
                return;
            }
            if (streamCoalescer.isSnapshotBuildPending()) {
                scheduleStreamEndFallback(delivery);
                return;
            }
            sendStreamEndToFrontend(-1L, delivery);
        }, STREAM_END_FALLBACK_DELAY_MS);
    }

    /** Called under lifecycleLock, before any successor may publish loading=true. */
    private void queueStreamEnd(long sequence, StreamDelivery delivery) {
        delivery.sent = true;
        safeRun("callJavaScript(onStreamEnd)", () ->
                jsTarget.callJavaScript("onStreamEnd", String.valueOf(sequence), String.valueOf(delivery.streamId)));
    }

    /** A final snapshot and its fallback compete only within their original turn. */
    private void sendStreamEndToFrontend(long sequence, StreamDelivery delivery) {
        synchronized (lifecycleLock) {
            if (isInactive() || delivery != streamDelivery || delivery.sent) {
                return;
            }
            if (sequence < 0) {
                LOG.warn("Stream end signal delivered without a final snapshot sequence");
            }
            if (assistantActivityObserved) {
                notifyAssistantActivity();
                if (delivery != streamDelivery || isInactive()) {
                    return;
                }
            }
            queueStreamEnd(sequence, delivery);
            // Even a reentrant queue callback can start a successor.
            if (delivery != streamDelivery || isInactive()) {
                return;
            }
            safeRun("callJavaScript(showLoading, false)", () -> publishLoading(false, delivery));
        }
        if (streamEndCallback != null) {
            ApplicationManager.getApplication().invokeLater(() -> {
                if (delivery == streamDelivery && !isInactive()) {
                    safeRun("streamEndCallback", streamEndCallback);
                }
            });
        }
        LOG.debug("Stream ended - notified frontend (sequence=" + sequence + ")");
    }

    private static void safeRun(String label, Runnable action) {
        try {
            action.run();
        } catch (Exception e) {
            LOG.warn(label + " failed: " + e.getMessage(), e);
        }
    }

    /** Observe both text deltas and native message snapshots without adding a browser round trip. */
    private void notifyAssistantActivity() {
        assistantActivityObserved = true;
        safeRun("assistant activity notification", jsTarget::onAssistantActivity);
    }

    @Override
    public void onContentDelta(String delta) {
        if (this.isInactive() || delta == null || delta.isEmpty()) {
            return;
        }
        this.awaitingBlockDelta = false;
        this.contentDeltaThrottler.append(delta);
    }

    @Override
    public void onThinkingDelta(String delta) {
        if (this.isInactive() || delta == null || delta.isEmpty()) {
            return;
        }
        this.awaitingBlockDelta = false;
        this.thinkingDeltaThrottler.append(delta);
    }

    @Override
    public void onBlockReset() {
        if (isInactive()) {
            return;
        }
        // Flush BEFORE resetting: block boundaries now fire mid-response (one per
        // content-block edge, not just per tool-loop turn), so deltas buffered in
        // the throttlers belong to the ending block. reset() alone would silently
        // drop them and force the frontend to fall back to updateMessages snapshots.
        this.flushBlockDeltas();
        this.awaitingBlockDelta = true;
        jsTarget.callJavaScript("onBlockReset");
        LOG.debug("Block reset sent to frontend - boundary recorded");
    }

    /** Flush the closed row before starting a fresh replay baseline. */
    @Override
    public void onCompactionBoundary() {
        if (this.isInactive()) {
            return;
        }
        this.flushBlockDeltas();
        this.awaitingBlockDelta = false;
        this.jsTarget.callJavaScript("onCompactionBoundary");
    }

    private void flushBlockDeltas() {
        this.contentDeltaThrottler.flushNow();
        this.thinkingDeltaThrottler.flushNow();
        this.contentDeltaThrottler.reset();
        this.thinkingDeltaThrottler.reset();
    }

    @Override
    public void onUsageUpdate(int usedTokens, int maxTokens) {
        if (isInactive()) {
            return;
        }
        int safeUsedTokens = normalizeUsageValue(usedTokens);
        int safeMaxTokens = normalizeUsageValue(maxTokens);
        double percentage = calculateUsagePercentage(safeUsedTokens, safeMaxTokens);
        String json = String.format("{\"percentage\":%.2f,\"usedTokens\":%d,\"maxTokens\":%d}",
                percentage, safeUsedTokens, safeMaxTokens);
        jsTarget.callJavaScript("onUsageUpdate", JsUtils.escapeJs(json));
        LOG.debug("Usage update sent to frontend: " + safeUsedTokens + "/" + safeMaxTokens);
    }

    /**
     * Keep usage counters non-negative before they cross the JavaScript bridge.
     * Malformed or incomplete SDK usage payloads must not produce negative values
     * in the context tooltip.
     */
    static int normalizeUsageValue(int value) {
        return Math.max(0, value);
    }

    /**
     * Calculate a bounded usage percentage for the context indicator.
     */
    static double calculateUsagePercentage(int usedTokens, int maxTokens) {
        if (maxTokens <= 0) {
            return 0.0;
        }
        double percentage = usedTokens * 100.0 / maxTokens;
        return Math.max(0.0, Math.min(100.0, percentage));
    }

    @Override
    public void onUserMessageUuidPatched(String content, String uuid) {
        this.onUserMessageUuidPatched(content, uuid, null);
    }

    @Override
    public void onUserMessageUuidPatched(String content, String uuid, String clientMessageId) {
        if (this.isInactive()) {
            return;
        }
        if (clientMessageId != null && !clientMessageId.isBlank()) {
            this.jsTarget.callJavaScript("patchMessageUuid", JsUtils.escapeJs(content), JsUtils.escapeJs(uuid), JsUtils.escapeJs(clientMessageId));
        } else {
            this.jsTarget.callJavaScript("patchMessageUuid", JsUtils.escapeJs(content), JsUtils.escapeJs(uuid));
        }
    }

    @Override
    public void onTaskEvent(String eventJson) {
        if (isInactive() || eventJson == null || eventJson.trim().isEmpty()) {
            return;
        }
        jsTarget.callJavaScript("onTaskEvent", JsUtils.escapeJs(eventJson));
    }

    @Override
    public void onInterTurnMessage(String messageJson) {
        if (isInactive() || messageJson == null || messageJson.trim().isEmpty()) {
            return;
        }
        jsTarget.callJavaScript("onInterTurnMessage", JsUtils.escapeJs(messageJson));
    }

    private static boolean mayBeCodexFileReviewEvent(String eventJson) {
        return eventJson.contains("requestApproval")
                || eventJson.contains("interactionResolved")
                || eventJson.contains("\"resolved\"");
    }

    @Override
    public void onCodexRuntimeEvent(String eventJson) {
        synchronized (lifecycleLock) {
            if (!active || eventJson == null || eventJson.isBlank()) {
                return;
            }
            if (permissionHandler != null && mayBeCodexFileReviewEvent(eventJson)
                    && permissionHandler.handleCodexFileReview(eventJson)) {
                return;
            }
        }
        jsTarget.callJavaScript("onCodexRuntimeEvent", JsUtils.escapeJs(eventJson));
    }

    /** Preserve the title as JSON text before escaping the callback argument for JavaScript. */
    @Override
    public void onClaudeHistoryPageInfo(String sessionId, int fromTurn, int totalTurns, boolean hasMore, boolean cursorReset, String sessionTitle) {
        if (this.isInactive()) {
            return;
        }
        ApplicationManager.getApplication().invokeLater(() -> {
            if (this.isInactive()) {
                return;
            }
            JsonObject page = new JsonObject();
            page.addProperty("sessionId", sessionId);
            page.addProperty("fromTurn", fromTurn);
            page.addProperty("totalTurns", totalTurns);
            page.addProperty("hasMore", hasMore);
            page.addProperty("cursorReset", cursorReset);
            page.addProperty("sessionTitle", sessionTitle);
            this.jsTarget.callJavaScript("claudeHistoryPageInfo", JsUtils.escapeJs(page.toString()));
        });
    }

    /** Queues page failures before later identity changes can make them obsolete. */
    @Override
    public void onClaudeHistoryPageError(String sessionId, String message) {
        if (this.isInactive()) {
            return;
        }
        JsonObject payload = new JsonObject();
        payload.addProperty("sessionId", sessionId != null ? sessionId : "");
        payload.addProperty("message", message != null ? message : "Unknown error");
        this.jsTarget.callJavaScript("claudeHistoryPageError", JsUtils.escapeJs(payload.toString()));
    }

    /**
     * Forward an authoritative steer receipt to the webview.
     *
     * <p>The receipt is only delivered while it belongs to the session this
     * adapter is bound to: a receipt that arrives after a session switch must
     * not settle a queue row in the newly selected session.
     */
    @Override
    public void onSteerReceipt(JsonObject receipt) {
        if (isInactive() || receipt == null) {
            return;
        }
        if (!belongsToCurrentSession(receipt)) {
            LOG.debug("[Steer] Dropping receipt for a session this adapter no longer owns");
            return;
        }
        // A terminal receipt can overtake the throttled tail of the assistant's
        // output. Queue those deltas first so the webview never applies the
        // receipt to a transcript that has not received the preceding text yet.
        this.flushPendingDeltas();
        jsTarget.callJavaScript("onSteerReceipt", JsUtils.escapeJs(receipt.toString()));
    }

    /**
     * Forward the live runtime's steer capability to the webview.
     *
     * <p>Capabilities are session-scoped for the same reason as receipts: a
     * late answer for the previous session must not advertise steer support for
     * the current one.
     */
    @Override
    public void onSteerCapabilities(JsonObject capabilities) {
        if (isInactive() || capabilities == null) {
            return;
        }
        // Unlike a message receipt, a capability answer is just a live boolean
        // ("can this provider steer") probed at the START of a turn — often
        // before the session id is published, and sometimes for a session the
        // adapter has not bound yet. Filtering it by session silently hid the
        // steer button on the turn that needed it. Cross-session staleness is
        // handled on the webview side, which clears capabilities on every
        // session/provider switch and re-probes each turn.
        jsTarget.callJavaScript("onSteerCapabilities", JsUtils.escapeJs(capabilities.toString()));
    }

    /**
     * Whether a steer payload names the session this adapter is bound to.
     *
     * <p>Matches the window-level rule exactly (ClaudeChatWindow's
     * isSteerResultForSession): before any session id is published there is
     * nothing to compare against and the payload is forwarded, but once a
     * session is bound a payload with no id — or an empty one — is not
     * attributable and is dropped. The two filters must not disagree, or a
     * receipt could pass one and be discarded by the other.
     */
    private boolean belongsToCurrentSession(JsonObject payload) {
        String bound = lastSessionId.get();
        if (bound == null || bound.isEmpty()) {
            return true;
        }
        if (!payload.has("sessionId") || payload.get("sessionId").isJsonNull()
                || !payload.get("sessionId").isJsonPrimitive()
                || !payload.get("sessionId").getAsJsonPrimitive().isString()) {
            return false;
        }
        String claimed = payload.get("sessionId").getAsString();
        return claimed != null && !claimed.isEmpty() && bound.equals(claimed);
    }

    /**
     * Dispose internal resources. Call when the parent window is disposed.
     */
    public void dispose() {
        deactivate();
        try {
            streamEndFallbackAlarm.dispose();
        } catch (Exception e) {
            LOG.warn("Failed to dispose streamEndFallbackAlarm: " + e.getMessage());
        }
    }
}
