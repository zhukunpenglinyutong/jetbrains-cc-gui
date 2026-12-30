package com.github.claudecodegui.session;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.util.JsUtils;
import com.github.claudecodegui.util.MessageJsonConverter;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.util.Alarm;

import java.util.ArrayList;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.function.LongConsumer;

/**
 * Coalesces streaming message updates before pushing them to the webview.
 */
public class StreamMessageCoalescer {

    private static final Logger LOG = Logger.getInstance(StreamMessageCoalescer.class);
    private static final int UPDATE_INTERVAL_MS = 50;
    private static final int LARGE_UPDATE_PAYLOAD_CHARS = 150_000;
    private static final long SLOW_PAYLOAD_BUILD_MS = 25L;
    private static final int LARGE_PAYLOAD_THRESHOLD = 100_000;
    private static final int MEDIUM_INTERVAL_MS = 500;
    private static final int XLARGE_INTERVAL_MS = 5_000;
    private static final int STREAMING_MIN_INTERVAL_MS = 150;
    private static final int HEARTBEAT_INTERVAL_MS = 10_000;

    private final Object lock = new Object();
    private final Alarm updateAlarm = new Alarm(Alarm.ThreadToUse.SWING_THREAD);
    private final Alarm heartbeatAlarm = new Alarm(Alarm.ThreadToUse.SWING_THREAD);
    private final ExecutorService snapshotExecutor;
    private final JsCallbackTarget callbackTarget;
    private volatile boolean streamActive;
    private volatile boolean disposed;
    private volatile boolean updateScheduled;
    private volatile long lastUpdateAtMs;
    private volatile long updateSequence;
    private volatile int lastPayloadChars;
    private volatile long lastPushedSequence;
    private boolean snapshotPending;
    /** An immutable-in-practice copy captured before asynchronous serialization. */
    private List<ClaudeSession.Message> latestSourceMessages;
    private List<ClaudeSession.Message> lastSnapshot;
    private List<ClaudeSession.Message> lastDeliveredSnapshot;
    private String latestStructuralSignature;
    // Gson keys use deep equality and mutable hashes. Cache by raw identity and
    // retain only the current list so old stream fragments cannot accumulate.
    private Map<JsonObject, String> structuralSignatureCache = new IdentityHashMap<>();
    /** Whether the cached signatures exclude blocks that Claude deltas can create. */
    private boolean signatureIgnoresTextBlocks;
    private Map<ClaudeSession.Message, ClaudeSession.Message> transportSnapshotCache = new IdentityHashMap<>();
    private boolean snapshotBuildRunning;
    private List<ClaudeSession.Message> requestedSnapshot;
    private long requestedSequence;
    private long requestedDeliveryEpoch;
    private boolean requestedForceFull;
    private boolean requestedClaudeStream;
    private long deliveryEpoch;
    private long streamId;
    private LongConsumer requestedAfterFlush;

    /**
     * Callback interface to push data to the webview.
     */
    public interface JsCallbackTarget {
        /**
         * Enqueue a webview call and report whether the queue accepted it.
         *
         * @param functionName JavaScript function name
         * @param args escaped JavaScript arguments
         * @return {@code true} when the call was retained for delivery
         */
        boolean callJavaScript(String functionName, String... args);

        boolean isDisposed();

        /**
         * Report whether the destination can accept a queued call at this moment.
         *
         * @return {@code true} when the destination is available
         */
        default boolean isAvailable() {
            return !isDisposed();
        }

        HandlerContext getHandlerContext();

        /** Correlate large deliveries with the destination's watchdog. */
        default int getWindowId() {
            return 0;
        }
    }

    record ClaudeBlockUpdate(int assistantIndex, int retainedBlocks, int retainedChars) { }

    record MessageTransport(
            List<ClaudeSession.Message> messages,
            int baseIndex,
            boolean tailUpdate,
            ClaudeBlockUpdate blocks
    ) {
        MessageTransport(List<ClaudeSession.Message> messages, int baseIndex, boolean tailUpdate) {
            this(messages, baseIndex, tailUpdate, null);
        }
    }

    /**
     * Create a message coalescer for one chat window.
     *
     * @param callbackTarget destination for ordered webview events
     */
    public StreamMessageCoalescer(JsCallbackTarget callbackTarget) {
        this.callbackTarget = callbackTarget;
        this.snapshotExecutor = Executors.newSingleThreadExecutor(new SnapshotThreadFactory());
    }

    /**
     * Enqueue the newest message state for coalesced delivery.
     *
     * <p>Structural snapshots are copied synchronously while the provider handler
     * still owns the session-state lock. Only that stable copy is handed to the
     * asynchronous serializer. The adapter supplies the final list to flush, so
     * text deltas need no separate copy of the live list here.</p>
     */
    public void enqueue(List<ClaudeSession.Message> messages) {
        if (disposed || callbackTarget.isDisposed() || messages == null) {
            return;
        }
        // Read outside the lock: this calls into HandlerContext, and a stale
        // read only schedules (or skips) one push that the stream-end flush
        // reconciles. Keep foreign calls out of the critical section.
        HandlerContext context = this.streamActive ? this.callbackTarget.getHandlerContext() : null;
        String provider = context == null ? null : context.getCurrentProvider();
        boolean deltaChannelAvailable = hasDeltaChannel(provider);
        // Claude renders every new segment from a BLOCK_RESET plus its deltas. Grok
        // and ZCode also emit resets, but they still publish snapshots for block
        // positions, so a new text block must keep forcing one there.
        boolean textBlocksReplayableByDelta = "claude".equals(provider);
        boolean shouldSchedule;
        boolean active;
        synchronized (lock) {
            if (disposed) {
                return;
            }
            active = streamActive;
            if (active && deltaChannelAvailable) {
                if (textBlocksReplayableByDelta != this.signatureIgnoresTextBlocks) {
                    // Per-message signatures are only reusable within the same block mode.
                    this.structuralSignatureCache.clear();
                    this.signatureIgnoresTextBlocks = textBlocksReplayableByDelta;
                }
                String signature = this.getStructuralSignature(messages, textBlocksReplayableByDelta);
                shouldSchedule = !signature.equals(this.latestStructuralSignature);
                this.latestStructuralSignature = signature;
            } else {
                // History and snapshot-only providers always need the current
                // body. Rebuild the delta baseline if the channel changes.
                shouldSchedule = true;
                latestStructuralSignature = null;
                if (!structuralSignatureCache.isEmpty()) {
                    structuralSignatureCache = new IdentityHashMap<>();
                }
            }
            if (shouldSchedule) {
                // This copy is deliberately made before the provider can mutate raw again.
                latestSourceMessages = captureReusableMessages(messages);
                snapshotPending = true;
            }
        }
        if (active) {
            startHeartbeat();
        }
        if (shouldSchedule) {
            schedulePush();
        }
    }

    /**
     * Notify that a stream has started.
     * @return the window-local identity shared by stream start and replay
     */
    public long onStreamStart() {
        final long id;
        synchronized (this.lock) {
            this.streamActive = true;
            id = ++this.streamId;
            // The signature mode depends on the provider. Rebaseline so the first live
            // snapshot in this turn compares against the mode in use, not the last one.
            this.latestStructuralSignature = null;
            this.structuralSignatureCache = new IdentityHashMap<>();
        }
        this.startHeartbeat();
        return id;
    }

    /**
     * Read the identity most recently assigned to a stream.
     * @return the window-local identity last assigned to a stream
     */
    public long getStreamId() {
        synchronized (this.lock) {
            return this.streamId;
        }
    }

    /**
     * Notify that a stream has ended. Only clears the streaming state here; the
     * deferred-reload drain must wait until the final snapshot has been accepted by
     * the webview queue, which the adapter guarantees via its stream-end callback.
     */
    public void onStreamEnd() {
        heartbeatAlarm.cancelAllRequests();
        synchronized (lock) {
            streamActive = false;
            lastPayloadChars = 0;
        }
    }

    /**
     * Forget the previous webview delivery baseline without discarding session state.
     *
     * <p>The retained live/source state is marked pending so the next ready page can
     * receive a full snapshot instead of attempting to apply a tail against an empty
     * frontend transcript.</p>
     *
     * <p>A queued snapshot is dropped — the caller is about to replay a fresh one —
     * but its {@code afterFlush} is not. That callback carries the stream-end signal,
     * and dropping it would strand the frontend in the responding state until the
     * adapter's fallback alarm fires. Running it here is safe: the signal is
     * generation-guarded on the adapter side, and the frontend treats a stream end
     * with no active stream as the finalize-only case.</p>
     */
    public void resetDeliveryBaseline() {
        final LongConsumer orphanedCallback;
        final long orphanedSequence;
        synchronized (lock) {
            deliveryEpoch++;
            lastSnapshot = null;
            lastDeliveredSnapshot = null;
            lastPayloadChars = 0;
            latestStructuralSignature = null;
            requestedSnapshot = null;
            orphanedCallback = requestedAfterFlush;
            orphanedSequence = requestedSequence;
            requestedAfterFlush = null;
            requestedForceFull = false;
            snapshotPending = latestSourceMessages != null;
        }
        // Outside the lock: the callback reaches into the adapter and the webview queue.
        runAfterFlush(orphanedCallback, orphanedSequence);
    }

    /**
     * Replay a complete snapshot to a newly ready webview page.
     *
     * <p>The list is used as-is, so callers must pass a stable copy such as
     * {@code session.getMessagesSnapshot()} — replaying never re-copies, which keeps
     * tab-activation replays off the EDT's critical path.</p>
     *
     * @param messages stable message snapshot for the current session
     */
    public void replayLatestSnapshot(List<ClaudeSession.Message> messages) {
        this.replayLatestSnapshot(messages, null);
    }

    /**
     * Publish the replay sequence boundary before scheduling the full snapshot.
     *
     * @param messages stable message snapshot for the current session
     * @param beforeReplay optional queue-only callback receiving the first sequence valid after the boundary
     */
    public void replayLatestSnapshot(List<ClaudeSession.Message> messages, LongConsumer beforeReplay) {
        if (this.disposed || this.callbackTarget.isDisposed() || messages == null) {
            return;
        }
        final LongConsumer rejected;
        final long sequence;
        synchronized (this.lock) {
            if (this.disposed) {
                return;
            }
            this.transportSnapshotCache.clear();
            this.structuralSignatureCache.clear();
            this.latestSourceMessages = messages;
            this.latestStructuralSignature = null;
            this.snapshotPending = false;
            sequence = ++this.updateSequence;
            // An alarm must not see the new source and sequence until the replay
            // edge has been queued. Everything after this point can coalesce into it.
            if (beforeReplay != null) {
                beforeReplay.accept(sequence);
            }
            rejected = this.requestSnapshotBuild(messages, sequence, null, true);
        }
        this.runAfterFlush(rejected, sequence);
    }

    /**
     * Return whether a snapshot is queued or currently being serialized.
     *
     * <p>Deliberately reports only serialization work, not "state is outstanding":
     * callers use this to decide whether the final snapshot has reached the webview
     * queue yet. A snapshot parked because its destination vanished is recovered by
     * the page-ready replay or the next enqueue, so reporting it here would only make
     * the deferred-reload pollers spin on a condition they cannot resolve.</p>
     *
     * @return true when serialization work remains
     */
    public boolean isSnapshotBuildPending() {
        synchronized (lock) {
            return snapshotBuildRunning || requestedSnapshot != null;
        }
    }

    /**
     * Reset stream state when the active session changes.
     *
     * @return the sequence barrier for the frontend
     */
    public long resetStreamState() {
        updateAlarm.cancelAllRequests();
        heartbeatAlarm.cancelAllRequests();
        synchronized (lock) {
            streamActive = false;
            updateScheduled = false;
            snapshotPending = false;
            latestSourceMessages = null;
            lastSnapshot = null;
            lastDeliveredSnapshot = null;
            latestStructuralSignature = null;
            requestedSnapshot = null;
            transportSnapshotCache.clear();
            structuralSignatureCache.clear();
            requestedAfterFlush = null;
            requestedForceFull = false;
            lastUpdateAtMs = 0L;
            lastPayloadChars = 0;
            lastPushedSequence = ++updateSequence;
            deliveryEpoch++;
            return lastPushedSequence;
        }
    }

    /**
     * Return whether the current stream is active.
     *
     * @return true while a stream is active
     */
    public boolean isStreamActive() {
        return streamActive;
    }

    /**
     * Flush the latest messages immediately and optionally run a callback afterwards.
     *
     * @param afterFlush callback invoked after the full snapshot has been accepted by the webview queue
     */
    public void flush(LongConsumer afterFlush) {
        flush(null, afterFlush);
    }

    /**
     * Flush an explicitly supplied message list as a full snapshot.
     *
     * <p>Callers supplying live messages must hold the session's message lock.
     * Otherwise reuse the stable copy captured on enqueue or replay. The first
     * enqueue of a delta stream always captures a baseline before later text
     * updates can be skipped. A flush without any state is a no-op.</p>
     *
     * @param messages latest message list captured under the caller's state lock, or {@code null}
     * @param afterFlush callback invoked after the snapshot has been accepted
     */
    public void flush(List<ClaudeSession.Message> messages, LongConsumer afterFlush) {
        if (disposed) {
            runAfterFlush(afterFlush, -1L);
            return;
        }

        final long sequence;
        final LongConsumer completion;
        synchronized (this.lock) {
            this.updateAlarm.cancelAllRequests();
            this.updateScheduled = false;
            this.snapshotPending = false;
            sequence = ++this.updateSequence;
            final List<ClaudeSession.Message> snapshot;
            if (messages != null) {
                snapshot = this.captureReusableMessages(messages);
            } else {
                snapshot = this.latestSourceMessages != null ? this.latestSourceMessages : this.lastSnapshot;
            }
            if (snapshot != null) {
                this.latestSourceMessages = snapshot;
            }
            // Reserve the source, sequence, and delivery epoch together with the request.
            completion = snapshot == null || this.disposed
                    ? afterFlush : this.requestSnapshotBuild(snapshot, sequence, afterFlush, true);
        }
        this.runAfterFlush(completion, sequence);
    }

    /**
     * Dispose internal resources.
     */
    public void dispose() {
        disposed = true;
        resetStreamState();
        try {
            updateAlarm.cancelAllRequests();
            updateAlarm.dispose();
        } catch (Exception e) {
            LOG.warn("Failed to dispose stream message update alarm: " + e.getMessage());
        }
        try {
            heartbeatAlarm.cancelAllRequests();
            heartbeatAlarm.dispose();
        } catch (Exception e) {
            LOG.warn("Failed to dispose heartbeat alarm: " + e.getMessage());
        }
        snapshotExecutor.shutdownNow();
    }

    private int effectiveIntervalMs() {
        if (!streamActive) {
            return UPDATE_INTERVAL_MS;
        }
        int chars = lastPayloadChars;
        int interval;
        // Payloads above 200k chars used to ship every 2s and were observed to
        // stall the JCEF renderer long enough for the watchdog to reload the
        // page. With divergence-based tail transport these huge full snapshots
        // are rare (initial load, rebase), so coalesce them hard when they do
        // occur — the streaming delta channel keeps text flowing meanwhile.
        if (chars > 200_000) {
            interval = XLARGE_INTERVAL_MS;
        } else if (chars > LARGE_PAYLOAD_THRESHOLD) {
            interval = MEDIUM_INTERVAL_MS;
        } else {
            return STREAMING_MIN_INTERVAL_MS;
        }
        if (LOG.isDebugEnabled()) {
            LOG.debug("[AdaptiveThrottle] payload=" + chars + " chars, interval=" + interval + "ms");
        }
        return interval;
    }

    private void schedulePush() {
        if (disposed || callbackTarget.isDisposed()) {
            return;
        }

        final int delayMs;
        synchronized (lock) {
            if (updateScheduled || !snapshotPending) {
                return;
            }
            int intervalMs = effectiveIntervalMs();
            long elapsed = System.currentTimeMillis() - lastUpdateAtMs;
            delayMs = (int) Math.max(0L, intervalMs - elapsed);
            updateScheduled = true;
        }

        updateAlarm.addRequest(() -> {
            boolean targetDisposed = this.callbackTarget.isDisposed();
            final LongConsumer rejected;
            final long sequence;
            synchronized (this.lock) {
                this.updateScheduled = false;
                this.lastUpdateAtMs = System.currentTimeMillis();
                if (this.disposed || targetDisposed || !this.snapshotPending || this.latestSourceMessages == null) {
                    return;
                }
                this.snapshotPending = false;
                // A delayed alarm must not overwrite a replay or terminal flush.
                sequence = ++this.updateSequence;
                rejected = this.requestSnapshotBuild(this.latestSourceMessages, sequence, null, false);
            }
            this.runAfterFlush(rejected, sequence);

            boolean hasPending;
            synchronized (lock) {
                hasPending = snapshotPending;
            }
            if (hasPending && !disposed && !callbackTarget.isDisposed()) {
                schedulePush();
            }
        }, delayMs);
    }

    /**
     * Record a snapshot request for the serialization worker.
     *
     * <p>Must be called while holding the coalescer lock so the request keeps the
     * sequence and delivery epoch of its captured source. Returns the callback left
     * orphaned by a rejected dispatch; the caller runs it after releasing the lock.</p>
     *
     * @param messages source captured for this build
     * @param sequence update sequence assigned to this build
     * @param afterFlush optional callback riding this build, or {@code null}
     * @param forceFull whether the build must ship a full snapshot
     * @return an orphaned callback to run after leaving the lock, or {@code null}
     */
    private LongConsumer requestSnapshotBuild(
            List<ClaudeSession.Message> messages,
            long sequence,
            LongConsumer afterFlush,
            boolean forceFull
    ) {
        if (this.disposed) {
            return null;
        }
        this.requestedSnapshot = messages;
        this.requestedSequence = sequence;
        this.requestedDeliveryEpoch = this.deliveryEpoch;
        this.requestedForceFull = this.requestedForceFull || forceFull;
        // Only Claude can materialize every new text/thinking segment from deltas.
        this.requestedClaudeStream = this.streamActive && this.latestStructuralSignature != null
                && this.signatureIgnoresTextBlocks;
        this.requestedAfterFlush = chainCallbacks(this.requestedAfterFlush, afterFlush);
        if (this.snapshotBuildRunning) {
            return null;
        }
        this.snapshotBuildRunning = true;
        try {
            this.snapshotExecutor.execute(this::buildNextSnapshot);
        } catch (RuntimeException e) {
            this.snapshotBuildRunning = false;
            this.requestedSnapshot = null;
            LongConsumer orphanedCallback = this.requestedAfterFlush;
            this.requestedAfterFlush = null;
            this.requestedForceFull = false;
            this.snapshotPending = true;
            LOG.warn("Failed to schedule message snapshot serialization: " + e.getMessage(), e);
            // A rejected dispatch still has to release a waiting stream end.
            return orphanedCallback;
        }
        return null;
    }

    private void buildNextSnapshot() {
        final List<ClaudeSession.Message> messages;
        final long sequence;
        final LongConsumer afterFlush;
        final boolean forceFull;
        final boolean claudeStream;
        final long baseSequence;
        final List<ClaudeSession.Message> deliveredSnapshot;
        final long snapshotDeliveryEpoch;
        synchronized (lock) {
            if (disposed || requestedSnapshot == null) {
                snapshotBuildRunning = false;
                return;
            }
            messages = requestedSnapshot;
            sequence = requestedSequence;
            afterFlush = requestedAfterFlush;
            forceFull = requestedForceFull;
            claudeStream = this.requestedClaudeStream;
            baseSequence = this.lastPushedSequence;
            deliveredSnapshot = lastDeliveredSnapshot;
            snapshotDeliveryEpoch = requestedDeliveryEpoch;
            requestedSnapshot = null;
            requestedAfterFlush = null;
            requestedForceFull = false;
            lastSnapshot = messages;
        }

        boolean sent = false;
        boolean stale = false;
        try {
            MessageTransport transport = forceFull
                    ? new MessageTransport(messages, 0, false)
                    : selectMessageTransport(messages, deliveredSnapshot, claudeStream);
            long buildStartedAt = System.nanoTime();
            String messagesJson = MessageJsonConverter.convertMessagesToJson(transport.messages());
            int payloadChars = messagesJson.length();
            String escapedMessagesJson = JsUtils.escapeJs(messagesJson);
            long payloadBuildMs = java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(
                    System.nanoTime() - buildStartedAt);
            if (isCurrentDeliveryEpoch(snapshotDeliveryEpoch)) {
                lastPayloadChars = payloadChars;
            }

            if (payloadChars >= LARGE_UPDATE_PAYLOAD_CHARS || payloadBuildMs >= SLOW_PAYLOAD_BUILD_MS) {
                LOG.info("[WebviewTransport] updateMessages payload chars=" + payloadChars
                        + ", messages=" + messages.size()
                        + ", transportedMessages=" + transport.messages().size()
                        + ", tailBaseIndex=" + transport.baseIndex()
                        + ", blockUpdate=" + (transport.blocks() != null)
                        + ", windowId=" + this.callbackTarget.getWindowId()
                        + ", buildMs=" + payloadBuildMs
                        + ", sequence=" + sequence
                        + ", forceFull=" + forceFull);
            } else if (LOG.isDebugEnabled()) {
                LOG.debug("[WebviewTransport] updateMessages payload chars=" + payloadChars
                        + ", messages=" + messages.size()
                        + ", buildMs=" + payloadBuildMs
                        + ", sequence=" + sequence
                        + ", forceFull=" + forceFull);
            }

            final long pushSequence;
            synchronized (lock) {
                if (snapshotDeliveryEpoch != deliveryEpoch || sequence < lastPushedSequence) {
                    pushSequence = -1L;
                    stale = true;
                } else {
                    pushSequence = sequence;
                }
            }
            if (pushSequence >= 0L && !disposed && !callbackTarget.isDisposed()) {
                boolean accepted = callbackTarget.isAvailable();
                if (accepted) {
                    ClaudeBlockUpdate blocks = transport.blocks();
                    if (blocks != null) {
                        accepted = this.callbackTarget.callJavaScript(
                                "updateClaudeBlocks", escapedMessagesJson,
                                String.valueOf(transport.baseIndex()), String.valueOf(pushSequence),
                                String.valueOf(baseSequence), String.valueOf(blocks.assistantIndex()),
                                String.valueOf(blocks.retainedBlocks()), String.valueOf(blocks.retainedChars()));
                    } else if (transport.tailUpdate()) {
                        accepted = callbackTarget.callJavaScript(
                                "updateMessageTail",
                                escapedMessagesJson,
                                String.valueOf(transport.baseIndex()),
                                String.valueOf(pushSequence));
                    } else {
                        accepted = callbackTarget.callJavaScript(
                                "updateMessages", escapedMessagesJson, String.valueOf(pushSequence));
                    }
                }
                if (accepted) {
                    synchronized (lock) {
                        if (snapshotDeliveryEpoch == deliveryEpoch && sequence >= lastPushedSequence) {
                            lastPushedSequence = sequence;
                            lastDeliveredSnapshot = messages;
                            if (latestSourceMessages == messages && requestedSnapshot == null) {
                                snapshotPending = false;
                            }
                        }
                    }
                    // The snapshot is delivered from here on. Mark it sent BEFORE the
                    // usage push: a failure in that foreign HandlerContext code must
                    // not drop this frame into the catch below, which would park an
                    // already-delivered snapshot's afterFlush (the stream-end signal)
                    // and force a needless full re-serialization.
                    sent = true;
                    String usageJson = MessageJsonConverter.buildUsageUpdateJson(
                            messages, callbackTarget.getHandlerContext());
                    if (usageJson != null) {
                        callbackTarget.callJavaScript("onUsageUpdate", JsUtils.escapeJs(usageJson));
                    }
                } else {
                    // The destination is unavailable (page not ready) or the bounded
                    // queue rejected the call. Retrying here would re-serialize the
                    // whole transcript against a destination already known to be
                    // closed; the queue retains its own pending events and re-drains
                    // on the frontend-ready transition, and a page replay re-requests
                    // a full snapshot. Park the state instead.
                    markSnapshotUndelivered(afterFlush, snapshotDeliveryEpoch);
                }
            } else if (!stale) {
                // Reachable only when the push was skipped because the target is
                // gone: pushSequence >= 0 and stale == false leave `disposed ||
                // callbackTarget.isDisposed()` as the only false condition above.
                // Both are monotonic, so this is genuinely a dead destination
                // rather than a race — run the callback, but do not park the
                // snapshot for a page that no longer exists.
                stale = true;
            }
        } catch (Exception | LinkageError e) {
            LOG.warn("Failed to serialize or push message snapshot: " + e.getMessage(), e);
            // The failure may have happened before the push decision above, so this
            // re-derives staleness rather than reusing `stale`. A live destination
            // parks the snapshot for retry; a dead one only runs the callback.
            // A snapshot already marked sent was delivered — parking it would
            // chain its afterFlush into the next build and run it twice.
            boolean abandoned = disposed || callbackTarget.isDisposed()
                    || !isCurrentDeliveryEpoch(snapshotDeliveryEpoch);
            if (abandoned) {
                stale = true;
            } else if (!sent) {
                markSnapshotUndelivered(afterFlush, snapshotDeliveryEpoch);
            }
        }

        if (sent || stale) {
            runAfterFlush(afterFlush, sequence);
        }

        boolean continueWorker;
        synchronized (lock) {
            continueWorker = !disposed && requestedSnapshot != null;
            if (!continueWorker) {
                snapshotBuildRunning = false;
            }
        }
        if (continueWorker) {
            try {
                snapshotExecutor.execute(this::buildNextSnapshot);
            } catch (RuntimeException e) {
                final LongConsumer orphanedCallback;
                final long orphanedSequence;
                synchronized (lock) {
                    snapshotBuildRunning = false;
                    requestedSnapshot = null;
                    orphanedCallback = requestedAfterFlush;
                    orphanedSequence = requestedSequence;
                    requestedAfterFlush = null;
                    requestedForceFull = false;
                }
                LOG.warn("Failed to continue message snapshot serialization: " + e.getMessage(), e);
                runAfterFlush(orphanedCallback, orphanedSequence);
            }
        }
        if (!sent && afterFlush == null && LOG.isDebugEnabled()) {
            LOG.debug("Message snapshot was not dispatched, sequence=" + sequence);
        }
    }

    /**
     * Record that a built snapshot never reached the webview.
     *
     * <p>The snapshot is not retried from here. Instead the pending flag is restored
     * so the replay machinery knows state is outstanding, the next delivery is forced
     * to be a full baseline (a tail is meaningless to a page that missed its
     * baseline), and the caller's {@code afterFlush} is parked rather than dropped or
     * run early — it still has to observe the ordering contract that the stream-end
     * signal follows the final snapshot.</p>
     *
     * @param afterFlush callback riding this snapshot, or {@code null}
     * @param snapshotDeliveryEpoch delivery epoch the snapshot was built for
     */
    private void markSnapshotUndelivered(LongConsumer afterFlush, long snapshotDeliveryEpoch) {
        synchronized (lock) {
            if (disposed || snapshotDeliveryEpoch != deliveryEpoch) {
                return;
            }
            snapshotPending = true;
            requestedForceFull = true;
            if (afterFlush != null) {
                requestedAfterFlush = chainCallbacks(requestedAfterFlush, afterFlush);
            }
        }
    }

    /**
     * Combine two optional callbacks so both run, first-registered first.
     *
     * @param existing callback already parked, or {@code null}
     * @param incoming callback to append, or {@code null}
     * @return the combined callback, or {@code null} when neither is present
     */
    private static LongConsumer chainCallbacks(LongConsumer existing, LongConsumer incoming) {
        if (existing == null) {
            return incoming;
        }
        if (incoming == null) {
            return existing;
        }
        return completedSequence -> {
            existing.accept(completedSequence);
            incoming.accept(completedSequence);
        };
    }

    private boolean isCurrentDeliveryEpoch(long epoch) {
        synchronized (lock) {
            return !disposed && epoch == deliveryEpoch;
        }
    }

    private void runAfterFlush(LongConsumer afterFlush, long sequence) {
        if (afterFlush == null) {
            return;
        }
        try {
            afterFlush.accept(sequence);
        } catch (RuntimeException e) {
            LOG.warn("Snapshot completion callback failed: " + e.getMessage(), e);
        }
    }

    /**
     * Choose what to transport for one snapshot delivery.
     *
     * <p>Normally the first differing row starts a replacement suffix. Claude also
     * grows one assistant ahead of many settled tool results, so a streaming
     * update can replace just its changed blocks and append the new rows.</p>
     *
     * <p>The prefix walk runs on the snapshot executor thread. {@code String.equals}
     * bails on length and the identity shortcut covers shared entries, so the
     * comparison is far cheaper than the serialization it replaces.</p>
     */
    static MessageTransport selectMessageTransport(List<ClaudeSession.Message> messages,
                                                    List<ClaudeSession.Message> previousMessages) {
        return selectMessageTransport(messages, previousMessages, false);
    }

    static MessageTransport selectMessageTransport(List<ClaudeSession.Message> messages,
                                                    List<ClaudeSession.Message> previousMessages,
                                                    boolean claudeStream) {
        if (previousMessages == null || messages.size() < previousMessages.size()) {
            return new MessageTransport(messages, 0, false);
        }
        int divergence = firstDivergenceIndex(previousMessages, messages);
        if (divergence <= 0 || divergence >= messages.size()) {
            // No stable prefix to build on, or nothing changed at all.
            return new MessageTransport(messages, 0, false);
        }
        if (claudeStream && divergence < previousMessages.size()) {
            MessageTransport update = selectClaudeBlocks(messages, previousMessages, divergence);
            if (update != null) { return update; }
        }
        List<ClaudeSession.Message> transportMessages =
                List.copyOf(messages.subList(divergence, messages.size()));
        return new MessageTransport(transportMessages, divergence, true);
    }

    private static MessageTransport selectClaudeBlocks(List<ClaudeSession.Message> messages,
                                                        List<ClaudeSession.Message> previous, int index) {
        ClaudeSession.Message before = previous.get(index);
        ClaudeSession.Message current = messages.get(index);
        if (before.type != ClaudeSession.Message.Type.ASSISTANT || current.type != before.type
                || current.timestamp != before.timestamp || current.raw == null || current.raw.has("content")
                || before.raw == null || before.raw.has("content")) {
            return null;
        }
        // A compact boundary, another prompt or a second changed row needs the ordinary suffix.
        for (int i = index + 1; i < messages.size(); i++) {
            ClaudeSession.Message row = messages.get(i);
            if (row.type != ClaudeSession.Message.Type.USER || !"[tool_result]".equals(row.content)
                    || (i < previous.size() && !sameStableMessage(previous.get(i), row))) {
                return null;
            }
        }
        JsonArray oldBlocks = MessageStructure.findContentArray(before.raw);
        JsonArray blocks = MessageStructure.findContentArray(current.raw);
        if (oldBlocks == null || blocks == null) { return null; }
        int keep = 0;
        while (keep < oldBlocks.size() && keep < blocks.size() && oldBlocks.get(keep).equals(blocks.get(keep))) {
            keep++;
        }
        // Serialize the changed suffix using the same trimming and metadata rules as a full row.
        // The worker owns stable snapshots, so only the two enclosing objects need new maps.
        JsonArray suffix = new JsonArray();
        for (int i = keep; i < blocks.size(); i++) {
            suffix.add(blocks.get(i));
        }
        JsonObject raw = new JsonObject();
        current.raw.entrySet().forEach(field -> raw.add(field.getKey(), field.getValue()));
        JsonObject body = new JsonObject();
        current.raw.getAsJsonObject("message").entrySet().forEach(field -> body.add(field.getKey(), field.getValue()));
        body.add("content", suffix);
        raw.add("message", body);
        String text = Objects.requireNonNullElse(current.content, "");
        String prior = Objects.requireNonNullElse(before.content, "");
        int chars = text.startsWith(prior) && !MessageJsonConverter.isErrorContent(text)
                && !MessageJsonConverter.isErrorContent(text.substring(prior.length())) ? prior.length() : 0;
        ClaudeSession.Message replacement = new ClaudeSession.Message(current.type, text.substring(chars), raw);
        replacement.timestamp = current.timestamp;
        List<ClaudeSession.Message> rows = new ArrayList<>();
        rows.add(replacement);
        rows.addAll(messages.subList(previous.size(), messages.size()));
        return new MessageTransport(rows, previous.size(), true, new ClaudeBlockUpdate(index, keep, chars));
    }

    /**
     * Return the first index where {@code messages} differs from
     * {@code previousMessages}, or the shared prefix length when one list is a
     * strict prefix of the other.
     */
    private static int firstDivergenceIndex(List<ClaudeSession.Message> previousMessages,
                                            List<ClaudeSession.Message> messages) {
        int prefixLength = Math.min(previousMessages.size(), messages.size());
        for (int i = 0; i < prefixLength; i++) {
            if (!sameStableMessage(previousMessages.get(i), messages.get(i))) {
                return i;
            }
        }
        return prefixLength;
    }

    private static boolean sameStableMessage(ClaudeSession.Message previous,
                                             ClaudeSession.Message current) {
        return previous == current
                || previous.type == current.type
                && previous.timestamp == current.timestamp
                && Objects.equals(previous.content, current.content)
                // Scheduling may ignore text deltas, but suffix transport must include every raw correction.
                && Objects.equals(previous.raw, current.raw);
    }

    /**
     * Deep-copy messages for asynchronous transport.
     *
     * <p>Every caller reaches this while holding {@code SessionState}'s message lock —
     * either directly ({@code enqueue}, {@code flush}, {@code getMessagesSnapshot}) or
     * by owning the list it passes in ({@code replayLatestSnapshot}). A concurrent
     * writer therefore cannot interleave, and a failure here is a genuine bug rather
     * than a race to retry around. Recovery belongs to the callers: they keep the
     * previous snapshot and let the next event or the stream-end flush rebuild it.</p>
     *
     * <p>Which lock is held matters less than that one is: the copy only has to be
     * ordered against writes to the lists and raw trees it walks. Callers locking a
     * <em>new</em> session's state while the coalescer still holds state retained
     * from a <em>previous</em> one are still correct, because a superseded session
     * has no live writer left — its provider callbacks were deactivated and the
     * daemon reader stopped with the channel.</p>
     */
    static List<ClaudeSession.Message> copyMessagesForTransport(List<ClaudeSession.Message> messages) {
        List<ClaudeSession.Message> copies = new ArrayList<>(messages.size());
        for (ClaudeSession.Message message : messages) {
            ClaudeSession.Message copy = new ClaudeSession.Message(message.type, message.content);
            copy.timestamp = message.timestamp;
            copy.raw = message.raw == null ? null : message.raw.deepCopy();
            copies.add(copy);
        }
        return List.copyOf(copies);
    }

    private List<ClaudeSession.Message> captureReusableMessages(List<ClaudeSession.Message> messages) {
        synchronized (lock) {
            Map<ClaudeSession.Message, ClaudeSession.Message> currentCache = new IdentityHashMap<>();
            List<ClaudeSession.Message> copies = new ArrayList<>(messages.size());
            for (ClaudeSession.Message message : messages) {
                ClaudeSession.Message copy = transportSnapshotCache.get(message);
                if (copy == null || copy.type != message.type || copy.timestamp != message.timestamp
                        || !Objects.equals(copy.content, message.content) || !Objects.equals(copy.raw, message.raw)) {
                    copy = new ClaudeSession.Message(message.type, message.content);
                    copy.timestamp = message.timestamp;
                    copy.raw = message.raw == null ? null : message.raw.deepCopy();
                }
                currentCache.put(message, copy);
                copies.add(copy);
            }
            if (!disposed) {
                transportSnapshotCache = currentCache;
            }
            return List.copyOf(copies);
        }
    }

    private String getStructuralSignature(List<ClaudeSession.Message> messages, boolean ignoreTextBlocks) {
        Map<JsonObject, String> currentCache = new IdentityHashMap<>();
        StringBuilder signature = new StringBuilder();
        for (int i = 0; i < messages.size(); i++) {
            ClaudeSession.Message message = messages.get(i);
            JsonObject raw = message.raw;
            ClaudeSession.Message cachedMessage = transportSnapshotCache.get(message);
            JsonObject cachedRaw = cachedMessage != null && Objects.equals(raw, cachedMessage.raw)
                    ? cachedMessage.raw : null;
            String blockSignature = raw == null ? "" : structuralSignatureCache.get(cachedRaw);
            if (blockSignature == null) {
                blockSignature = computeMessageStructuralSignature(raw, ignoreTextBlocks);
            }
            if (cachedRaw != null) {
                currentCache.put(cachedRaw, blockSignature);
            }
            signature.append(i)
                    .append(':')
                    .append(message.type)
                    .append(':')
                    .append(message.timestamp)
                    .append(':')
                    .append(blockSignature)
                    .append(';');
        }
        structuralSignatureCache = currentCache;
        return signature.toString();
    }

    private static String computeMessageStructuralSignature(JsonObject raw, boolean ignoreTextBlocks) {
        JsonArray blocks = MessageStructure.findContentArray(raw);
        if (blocks == null) {
            return "";
        }
        StringBuilder signature = new StringBuilder();
        for (JsonElement element : blocks) {
            if (!element.isJsonObject()) {
                continue;
            }
            JsonObject block = element.getAsJsonObject();
            String type = block.has("type") && !block.get("type").isJsonNull()
                    ? block.get("type").getAsString() : "";
            if ("text".equals(type) || "thinking".equals(type)) {
                // A BLOCK_RESET-capable provider renders new segments from its delta
                // channel, so a text/thinking block appearing must not re-send the whole
                // authoritative suffix. Its text content is already excluded from the
                // signature; only the block count used to force a push.
                if (!ignoreTextBlocks) {
                    signature.append(type).append('|');
                }
                continue;
            }
            signature.append(type).append(':');
            if ("tool_use".equals(type)) {
                appendFieldSignature(signature, block, "id");
                appendFieldSignature(signature, block, "name");
                appendElementSignature(signature, block, "input");
            } else if ("tool_result".equals(type)) {
                appendFieldSignature(signature, block, "tool_use_id");
                appendFieldSignature(signature, block, "is_error");
                appendElementSignature(signature, block, "content");
            } else if ("attachment".equals(type)) {
                appendFieldSignature(signature, block, "fileName");
                appendFieldSignature(signature, block, "mediaType");
            } else if ("image".equals(type)) {
                appendElementSignature(signature, block, "src");
                appendFieldSignature(signature, block, "mediaType");
            } else {
                appendValueSignature(signature, element.toString());
            }
            signature.append('|');
        }
        return signature.toString();
    }

    private static void appendFieldSignature(StringBuilder signature, JsonObject block, String fieldName) {
        if (!block.has(fieldName) || block.get(fieldName).isJsonNull()) {
            signature.append(fieldName).append("=;");
            return;
        }
        signature.append(fieldName).append('=').append(block.get(fieldName)).append(';');
    }

    private static void appendElementSignature(StringBuilder signature, JsonObject block, String fieldName) {
        if (!block.has(fieldName) || block.get(fieldName).isJsonNull()) {
            signature.append(fieldName).append("=;");
            return;
        }
        signature.append(fieldName).append('=');
        appendValueSignature(signature, block.get(fieldName).toString());
        signature.append(';');
    }

    /**
     * Append a bounded signature for a serialized JSON value. Two independent
     * hashes (Java string hash + FNV-1a) make a collision-driven missed
     * structural change practically impossible; the stream-end full flush
     * remains the final safety net.
     */
    private static void appendValueSignature(StringBuilder signature, String value) {
        signature.append(value.length())
                .append(':').append(value.hashCode())
                .append(':').append(fnv1a(value));
    }

    private static int fnv1a(String value) {
        int hash = 0x811c9dc5;
        for (int i = 0; i < value.length(); i++) {
            hash ^= value.charAt(i);
            hash *= 0x01000193;
        }
        return hash;
    }

    /** Identify providers whose live text and thinking use independent delta callbacks. */
    public static boolean hasDeltaChannel(String provider) {
        // Codex item snapshots carry the entire growing text/thinking block.
        // Skipping their text-only updates would wait for a delta that never arrives.
        return "claude".equals(provider) || "grok".equals(provider)
                || "zcode".equals(provider);
    }

    private void startHeartbeat() {
        heartbeatAlarm.cancelAllRequests();
        scheduleHeartbeat();
    }

    private void scheduleHeartbeat() {
        if (!streamActive || disposed || callbackTarget.isDisposed()) {
            return;
        }
        heartbeatAlarm.addRequest(() -> {
            if (!streamActive || disposed || callbackTarget.isDisposed()) {
                return;
            }
            try {
                callbackTarget.callJavaScript("onStreamingHeartbeat");
                if (LOG.isDebugEnabled()) {
                    LOG.debug("[Heartbeat] Sent streaming heartbeat to frontend");
                }
            } catch (Exception e) {
                LOG.warn("[Heartbeat] Failed to send heartbeat: " + e.getMessage());
            }
            scheduleHeartbeat();
        }, HEARTBEAT_INTERVAL_MS);
    }

    private static final class SnapshotThreadFactory implements ThreadFactory {
        @Override
        public Thread newThread(Runnable runnable) {
            Thread thread = new Thread(runnable, "StreamMessageCoalescer");
            thread.setDaemon(true);
            return thread;
        }
    }
}
