package com.github.claudecodegui.permission.nativeDiff;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.LongSupplier;

/**
 * Coordinates native IDE diff reviews for Codex file-change approval batches.
 *
 * <p>All mutable queue and per-request state is guarded solely by {@code stateLock},
 * and external callbacks (dialog creation/closing, bridge RPCs, notifications, timers)
 * are always invoked outside {@code stateLock} so overlapping reloads cannot deadlock.</p>
 *
 * <p>Intermediate dialogs in a multi-file batch only advance or reject the batch;
 * approval scope ({@code accept} vs {@code acceptForSession}) is chosen once at
 * the end so the user knows every file covered by the authorization.</p>
 */
final class ReviewQueue {
    private static final int MAX_REMEMBERED_KEYS = 256;
    private static final String FILE_CHANGE_APPROVAL_METHOD = "item/fileChange/requestApproval";
    private static final String INTERACTION_NOT_PENDING = "INTERACTION_NOT_PENDING";
    private static final String DELIVERY_UNCONFIRMED = "DELIVERY_UNCONFIRMED";
    private static final String STALE_DIALOG_TOKEN = "STALE_DIALOG_TOKEN";

    enum Decision {
        ACCEPT("accept"),
        ACCEPT_FOR_SESSION("acceptForSession"),
        DECLINE("decline"),
        CANCEL("cancel");

        private final String wireValue;

        Decision(String wireValue) {
            this.wireValue = wireValue;
        }

        String wireValue() {
            return wireValue;
        }

        boolean isAllow() {
            return this == ACCEPT || this == ACCEPT_FOR_SESSION;
        }
    }

    enum OutcomeNotice {
        DELIVERY_UNCONFIRMED,
        DECLINE_FAILED,
        CONFLICTING_FILE_CHANGES,
        STALE_PREVIEW
    }

    /** Preserves acknowledgement semantics from {@code CodexSDKBridge.respondCodexInteraction}. */
    record ReplyResult(
            boolean delivered,
            boolean retryable,
            boolean staleTokenBeforeDispatch,
            boolean retired,
            boolean deliveryUnconfirmed,
            String message
    ) {
        static ReplyResult deliveredOk() {
            return new ReplyResult(true, false, false, false, false, "");
        }

        static ReplyResult retryableFailure(String message) {
            return new ReplyResult(false, true, false, false, false, message == null ? "" : message);
        }

        static ReplyResult fromAcknowledgement(JsonObject response) {
            if (response == null) {
                return retryableFailure("No acknowledgement from Codex bridge");
            }
            if (!response.has("error")) {
                return deliveredOk();
            }
            String error = FilePreview.text(response, "error");
            String code = FilePreview.text(response, "code");
            boolean unconfirmed = (response.has("deliveryUnconfirmed")
                    && response.get("deliveryUnconfirmed").isJsonPrimitive()
                    && response.get("deliveryUnconfirmed").getAsBoolean())
                    || DELIVERY_UNCONFIRMED.equals(code);
            boolean notPending = INTERACTION_NOT_PENDING.equals(code);
            boolean explicitNonRetryable = response.has("retryable")
                    && response.get("retryable").isJsonPrimitive()
                    && !response.get("retryable").getAsBoolean();
            boolean staleBeforeDispatch = !unconfirmed
                    && !notPending
                    && STALE_DIALOG_TOKEN.equals(code);
            boolean retired = notPending || unconfirmed || (explicitNonRetryable && !staleBeforeDispatch);
            boolean retryable = !unconfirmed && !notPending && !explicitNonRetryable;
            return new ReplyResult(false, retryable, staleBeforeDispatch, retired, unconfirmed, error);
        }
    }

    interface Window {
        void close();
    }

    interface Timer {
        void cancel();
    }

    interface Environment {
        Path root();

        default String chatTitle() {
            return "";
        }

        default Object capturePageBinding() {
            return null;
        }

        default String currentToken(String interactionKey) {
            return null;
        }

        default long currentTokenVersion(String interactionKey) {
            return 0L;
        }

        boolean active();
        boolean ownsSession(String channelId);
        boolean unchanged(FilePreview file);
        long timeoutMillis();
        void execute(Runnable task);
        void ui(Runnable task);
        Timer schedule(Runnable task, long delayMillis);
        Window show(
                FilePreview file,
                Path workingDirectory,
                String chatTitle,
                int position,
                int total,
                boolean allowAcceptForSession,
                long deadlineMillis,
                Consumer<Decision> answer
        );
        ReplyResult respond(JsonObject event, Path root, Decision decision);
        boolean fallback(String rawEventJson, Object pageBinding);

        default void recordDecision(JsonObject event, Decision decision, boolean timedOut) {
        }

        void notifyOutcome(OutcomeNotice notice, String detail);
        void failure(Exception error);
    }

    private final Environment env;
    private final LongSupplier clock;
    private final BooleanSupplier caseInsensitiveOverride;
    private final Object stateLock = new Object();
    private final Map<String, Pending> pending = new LinkedHashMap<>();
    private final Set<String> completed = new LinkedHashSet<>();
    private final Map<String, Long> firstDeadlines = new LinkedHashMap<>();
    private final AtomicLong generation = new AtomicLong();

    private static final class Pending {
        JsonObject event;
        String latestToken;
        long latestTokenVersion;
        final Set<String> supersededTokens = new HashSet<>();
        Object pageBinding;
        final String interactionKey;
        final String dedupeKey;
        final String channelId;
        final Path root;
        final long deadline;
        final long generation;
        List<FilePreview> files = List.of();
        boolean allowAcceptForSession = true;
        Window window;
        Timer timer;
        Timer freshTokenWaitTimer;
        boolean ended;
        boolean delegated;
        boolean webResponding;
        boolean receiptRecorded;
        boolean awaitingFreshToken;
        Decision retainedDecision;
        String rejectedStaleToken;
        boolean resolved;
        boolean expired;
        boolean cancelled;
        int index;

        Pending(
                JsonObject event,
                Object pageBinding,
                String interactionKey,
                String dedupeKey,
                String channelId,
                Path root,
                long deadline,
                long generation
        ) {
            this.event = event;
            this.latestToken = FilePreview.text(event, "dialogToken");
            this.latestTokenVersion = readTokenVersion(event);
            this.pageBinding = pageBinding;
            this.interactionKey = interactionKey;
            this.dedupeKey = dedupeKey;
            this.channelId = channelId;
            this.root = root;
            this.deadline = deadline;
            this.generation = generation;
        }
    }

    ReviewQueue(Environment env) {
        this(env, System::currentTimeMillis, null);
    }

    ReviewQueue(Environment env, LongSupplier clock) {
        this(env, clock, null);
    }

    ReviewQueue(Environment env, LongSupplier clock, BooleanSupplier caseInsensitiveOverride) {
        this.env = env;
        this.clock = clock == null ? System::currentTimeMillis : clock;
        this.caseInsensitiveOverride = caseInsensitiveOverride;
    }

    private long now() {
        return clock.getAsLong();
    }

    static String dedupeKey(JsonObject event, String interactionKey) {
        if (event != null && event.has("deliverySequence") && event.get("deliverySequence").isJsonPrimitive()) {
            return interactionKey + "\u0000" + event.get("deliverySequence").getAsString();
        }
        return interactionKey;
    }

    private static long proposalTime(JsonObject params) {
        JsonElement value = params.get("startedAtMs");
        if (value != null && value.isJsonPrimitive()) {
            try {
                return Math.max(0L, value.getAsLong());
            } catch (NumberFormatException ignored) {
                // Older or malformed metadata must not bypass the rest of the batch checks.
            }
        }
        return 0L;
    }

    private static long readTokenVersion(JsonObject event) {
        if (event != null && event.has("dialogTokenVersion") && event.get("dialogTokenVersion").isJsonPrimitive()) {
            try {
                return event.get("dialogTokenVersion").getAsLong();
            } catch (RuntimeException ignored) {
                return 0L;
            }
        }
        return 0L;
    }

    private static JsonObject withUpdatedToken(JsonObject event, String token, long version) {
        JsonObject copy = event.deepCopy();
        copy.addProperty("dialogToken", token);
        if (version > 0L) {
            copy.addProperty("dialogTokenVersion", version);
        }
        return copy;
    }

    boolean handle(String json) {
        JsonObject event;
        try {
            event = JsonParser.parseString(json).getAsJsonObject();
        } catch (RuntimeException ignored) {
            return false;
        }
        String key = FilePreview.text(event, "interactionKey");
        if (key.isEmpty()) {
            return false;
        }
        String dedupeKey = dedupeKey(event, key);
        String kind = FilePreview.text(event, "kind");
        if ("interactionResolved".equals(kind)
                || (event.has("resolved") && event.get("resolved").isJsonPrimitive()
                && event.get("resolved").getAsBoolean())) {
            handleResolved(event, key, dedupeKey);
            return false;
        }
        if (!"interactionRequested".equals(kind) || !event.has("payload") || !event.get("payload").isJsonObject()) {
            return false;
        }
        JsonObject payload = event.getAsJsonObject("payload");
        if (!FILE_CHANGE_APPROVAL_METHOD.equals(FilePreview.text(payload, "method"))) {
            return false;
        }
        String channelId = FilePreview.text(event, "channelId");
        // Snapshot external environment state outside stateLock so callbacks can never deadlock.
        Path root = env.root();
        boolean activeAndOwned = env.active() && env.ownsSession(channelId);
        long timeoutMillis = env.timeoutMillis();
        Object pageBinding = env.capturePageBinding();
        String liveRegistryToken = env.currentToken(key);
        JsonObject params = payload.has("params") && payload.get("params").isJsonObject()
                ? payload.getAsJsonObject("params") : null;

        Runnable postAction = null;
        Timer timerToCancel = null;
        synchronized (stateLock) {
            if (completed.contains(dedupeKey)) {
                return true;
            }
            Pending existing = pending.get(dedupeKey);
            if (existing != null) {
                ReplayOutcome outcome = handlePendingReplayLocked(
                        dedupeKey, event, existing, pageBinding, liveRegistryToken);
                timerToCancel = outcome.timerToCancel();
                postAction = outcome.postAction();
                if (existing.delegated && event == existing.event) {
                    if (!activeAndOwned || existing.generation != generation.get()) {
                        existing.cancelled = true;
                        postAction = () -> expireWebview(existing);
                    } else if (now() >= existing.deadline) {
                        postAction = () -> expireWebview(existing);
                    } else {
                        postAction = () -> sendToWebview(existing, event, pageBinding, true);
                    }
                }
            } else {
                long deadline = resolveInitialDeadlineLocked(dedupeKey, params, timeoutMillis);
                Pending item = new Pending(event, pageBinding, key, dedupeKey, channelId, root,
                        deadline, generation.get());
                pending.put(dedupeKey, item);
                if (root == null) {
                    postAction = () -> fallbackToWebview(dedupeKey, item);
                } else {
                    postAction = () -> env.execute(() -> prepare(dedupeKey, item));
                }
            }
        }
        if (timerToCancel != null) {
            timerToCancel.cancel();
        }
        if (postAction != null) {
            postAction.run();
        }
        return true;
    }

    private record ReplayOutcome(Timer timerToCancel, Runnable postAction) {
        static final ReplayOutcome NONE = new ReplayOutcome(null, null);
    }

    private long resolveInitialDeadlineLocked(String dedupeKey, JsonObject params, long timeoutMillis) {
        long candidate = now() + timeoutMillis;
        if (params != null && params.has("deadlineAt") && !params.get("deadlineAt").isJsonNull()) {
            candidate = Math.min(candidate, params.get("deadlineAt").getAsLong());
        }
        Long earlier = firstDeadlines.get(dedupeKey);
        long deadline = earlier == null ? candidate : Math.min(earlier, candidate);
        firstDeadlines.put(dedupeKey, deadline);
        if (firstDeadlines.size() > MAX_REMEMBERED_KEYS) {
            firstDeadlines.remove(firstDeadlines.keySet().iterator().next());
        }
        return deadline;
    }

    private ReplayOutcome handlePendingReplayLocked(
            String dedupeKey,
            JsonObject event,
            Pending existing,
            Object pageBinding,
            String liveRegistryToken
    ) {
        String incomingToken = FilePreview.text(event, "dialogToken");
        long incomingVersion = readTokenVersion(event);
        if (!shouldAdoptIncomingTokenLocked(existing, incomingToken, incomingVersion, liveRegistryToken)) {
            if (!incomingToken.isEmpty() && !incomingToken.equals(existing.latestToken)) {
                existing.supersededTokens.add(incomingToken);
            }
            return ReplayOutcome.NONE;
        }
        if (!existing.latestToken.isEmpty() && !existing.latestToken.equals(incomingToken)) {
            existing.supersededTokens.add(existing.latestToken);
        }
        existing.event = event;
        existing.latestToken = incomingToken;
        if (incomingVersion > existing.latestTokenVersion) {
            existing.latestTokenVersion = incomingVersion;
        }
        existing.pageBinding = pageBinding;

        if (existing.awaitingFreshToken && !existing.resolved
                && !incomingToken.isEmpty() && !incomingToken.equals(existing.rejectedStaleToken)) {
            existing.awaitingFreshToken = false;
            Decision retryDecision = existing.retainedDecision;
            existing.retainedDecision = null;
            existing.rejectedStaleToken = null;
            Timer waitTimer = existing.freshTokenWaitTimer;
            existing.freshTokenWaitTimer = null;
            return new ReplayOutcome(
                    waitTimer,
                    () -> env.execute(() -> deliver(dedupeKey, existing, retryDecision, true)));
        }
        return ReplayOutcome.NONE;
    }

    /**
     * Prevents a delayed older delivery A from overwriting a fresher replay B.
     * Orders by monotonic {@code dialogTokenVersion} when available, falling back to
     * the live bridge token or previously seen superseded tokens.
     */
    private static boolean shouldAdoptIncomingTokenLocked(
            Pending existing,
            String incomingToken,
            long incomingVersion,
            String liveRegistryToken
    ) {
        if (incomingToken.isEmpty()) {
            return false;
        }
        if (incomingToken.equals(existing.latestToken)) {
            // A registry lookup can supply the token before the callback supplies its page binding.
            return (incomingVersion == 0L || incomingVersion >= existing.latestTokenVersion)
                    && (liveRegistryToken == null || liveRegistryToken.equals(incomingToken));
        }
        if (incomingVersion > 0L && existing.latestTokenVersion > 0L) {
            return incomingVersion > existing.latestTokenVersion;
        }
        if (liveRegistryToken != null && !liveRegistryToken.isEmpty()) {
            if (liveRegistryToken.equals(existing.latestToken) && !liveRegistryToken.equals(incomingToken)) {
                return false;
            }
            if (liveRegistryToken.equals(incomingToken)) {
                return true;
            }
        }
        return !existing.supersededTokens.contains(incomingToken)
                && !incomingToken.equals(existing.rejectedStaleToken);
    }

    // Keep the snapshots and deadline until the bridge confirms an answer. Even a queued
    // script can disappear when JCEF reloads, so a successful enqueue never disarms the timer.
    private Runnable delegateLocked(Pending item) {
        item.delegated = true;
        JsonObject event = item.event;
        Object binding = item.pageBinding;
        return () -> {
            Timer timer = env.schedule(() -> expireWebview(item), Math.max(1L, item.deadline - now()));
            boolean keep;
            synchronized (stateLock) {
                keep = item.delegated && pending.get(item.dedupeKey) == item;
                if (keep) {
                    item.timer = timer;
                }
            }
            if (keep) {
                sendToWebview(item, event, binding, true);
            } else {
                timer.cancel();
            }
        };
    }

    private void sendToWebview(Pending item, JsonObject event, Object binding, boolean retry) {
        synchronized (stateLock) {
            if (!item.delegated || item.cancelled || item.event != event
                    || pending.get(item.dedupeKey) != item) {
                return;
            }
        }
        if (!env.fallback(eventJsonWithDeadline(event, item.deadline), binding) && retry) {
            // A saturated page queue may recover. A page replacement instead supplies a new event.
            env.schedule(() -> sendToWebview(item, event, binding, false), 250L);
        }
    }

    private void expireWebview(Pending item) {
        Timer timer;
        synchronized (stateLock) {
            if (!item.delegated || pending.get(item.dedupeKey) != item) {
                return;
            }
            if (item.webResponding) {
                // The sender checks the deadline before dispatch and again after a failed attempt.
                return;
            }
            item.expired = !item.cancelled;
            item.delegated = false;
            timer = item.timer;
            item.timer = null;
        }
        if (timer != null) {
            timer.cancel();
        }
        env.execute(() -> deliver(item.dedupeKey, item, Decision.DECLINE, false));
    }

    private static JsonObject webError(String code, String message, boolean retryable) {
        JsonObject error = new JsonObject();
        error.addProperty("error", message);
        error.addProperty("code", code);
        error.addProperty("retryable", retryable);
        return error;
    }

    /** Only the registry-selected file request can consume a web decision. */
    JsonObject respondFromWebview(String key, long sequence, String token, JsonObject result,
            Function<JsonObject, JsonObject> dispatch) {
        Pending item;
        synchronized (stateLock) {
            item = pending.get(key + "\u0000" + sequence);
            if (item == null || !item.delegated || item.cancelled) {
                return webError(INTERACTION_NOT_PENDING, "File review is no longer pending", false);
            }
            if (!item.latestToken.equals(token)) {
                return webError(STALE_DIALOG_TOKEN, "File review belongs to a different page", false);
            }
            if (item.webResponding) {
                return webError("INTERACTION_BUSY", "File review is already being answered", true);
            }
            item.webResponding = true;
        }
        Decision requested = switch (FilePreview.text(result, "decision")) {
            case "accept" -> Decision.ACCEPT;
            case "acceptForSession" -> Decision.ACCEPT_FOR_SESSION;
            default -> Decision.DECLINE;
        };
        ReplyResult reply = ReplyResult.retryableFailure("No file review acknowledgement");
        try {
            DispatchValidation validation = effectiveDecision(item, requested);
            Decision decision = validation.decision();
            if (validation.notice() != null && env.active() && env.ownsSession(item.channelId)) {
                env.notifyOutcome(validation.notice(), validation.detail());
            }
            synchronized (stateLock) {
                if (item.resolved || item.cancelled || pending.get(item.dedupeKey) != item) {
                    return webError(INTERACTION_NOT_PENDING, "File review is no longer pending", false);
                }
                if (!item.latestToken.equals(token)) {
                    return webError(STALE_DIALOG_TOKEN, "File review belongs to a different page", false);
                }
                if (now() >= item.deadline) {
                    item.expired = true;
                    decision = Decision.DECLINE;
                } else if ("cancel".equals(FilePreview.text(result, "decision"))) {
                    decision = Decision.CANCEL;
                }
            }
            JsonObject wire = new JsonObject();
            wire.addProperty("decision", decision.wireValue());
            JsonObject ack = dispatch.apply(wire);
            reply = ReplyResult.fromAcknowledgement(ack);
            if (reply.delivered()) {
                recordConfirmedDecision(item, decision);
                if (requested.isAllow() && !decision.isAllow()) {
                    return webError("FILE_REVIEW_DECLINED", "File review is no longer current", false);
                }
            }
            return ack;
        } finally {
            Timer timer = null;
            boolean expire = false;
            synchronized (stateLock) {
                item.webResponding = false;
                if (pending.get(item.dedupeKey) == item) {
                    if (reply.delivered() || reply.retired() || reply.deliveryUnconfirmed()) {
                        pending.remove(item.dedupeKey);
                        rememberLocked(item.dedupeKey);
                        timer = item.timer;
                        item.timer = null;
                    } else {
                        expire = item.expired || item.cancelled || now() >= item.deadline;
                    }
                }
            }
            if (timer != null) {
                timer.cancel();
            }
            if (expire) {
                expireWebview(item);
            }
        }
    }

    private void handleResolved(JsonObject event, String interactionKey, String dedupeKey) {
        boolean hasSequence = event.has("deliverySequence") && event.get("deliverySequence").isJsonPrimitive();
        List<Window> windowsToClose = new ArrayList<>();
        List<Timer> timersToCancel = new ArrayList<>();
        synchronized (stateLock) {
            boolean matched = false;
            List<Pending> toClose = new ArrayList<>();
            Pending old = pending.remove(dedupeKey);
            if (old != null) {
                matched = true;
                toClose.add(old);
            } else if (!hasSequence) {
                List<String> keysToRemove = new ArrayList<>();
                for (Map.Entry<String, Pending> entry : pending.entrySet()) {
                    Pending candidate = entry.getValue();
                    if (interactionKey.equals(candidate.interactionKey)) {
                        matched = true;
                        keysToRemove.add(entry.getKey());
                        toClose.add(candidate);
                    }
                }
                for (String removeKey : keysToRemove) {
                    pending.remove(removeKey);
                }
            }
            for (Pending closed : toClose) {
                closed.resolved = true;
                closed.awaitingFreshToken = false;
                closed.retainedDecision = null;
                closed.rejectedStaleToken = null;
                closed.ended = true;
                if (closed.window != null) {
                    windowsToClose.add(closed.window);
                    closed.window = null;
                }
                if (closed.timer != null) {
                    timersToCancel.add(closed.timer);
                    closed.timer = null;
                }
                if (closed.freshTokenWaitTimer != null) {
                    timersToCancel.add(closed.freshTokenWaitTimer);
                    closed.freshTokenWaitTimer = null;
                }
            }
            boolean isFileApproval = event.has("payload") && event.get("payload").isJsonObject()
                    && FILE_CHANGE_APPROVAL_METHOD.equals(
                            FilePreview.text(event.getAsJsonObject("payload"), "method"));
            if (matched || isFileApproval) {
                rememberLocked(dedupeKey);
                for (Pending closed : toClose) {
                    rememberLocked(closed.dedupeKey);
                }
            }
        }
        for (Timer timer : timersToCancel) {
            timer.cancel();
        }
        for (Window window : windowsToClose) {
            env.ui(window::close);
        }
    }

    private void prepare(String dedupeKey, Pending item) {
        JsonObject initialEvent;
        Path root;
        long deadline;
        synchronized (stateLock) {
            if (item.ended || item.resolved || pending.get(dedupeKey) != item) {
                return;
            }
            initialEvent = item.event;
            root = item.root;
            deadline = item.deadline;
        }

        Timer scheduledTimer = env.schedule(() -> {
            synchronized (stateLock) {
                item.expired = true;
            }
            end(dedupeKey, item, Decision.DECLINE, true, false);
        }, Math.max(1L, deadline - now()));

        boolean keepTimer;
        synchronized (stateLock) {
            keepTimer = !item.ended && !item.resolved && pending.get(dedupeKey) == item;
            if (keepTimer) {
                item.timer = scheduledTimer;
            }
        }
        if (!keepTimer) {
            scheduledTimer.cancel();
            return;
        }

        try {
            JsonObject payload = initialEvent.getAsJsonObject("payload");
            JsonObject params = payload != null && payload.has("params") && payload.get("params").isJsonObject()
                    ? payload.getAsJsonObject("params") : null;
            if (params == null || !params.has("proposedChanges")
                    || !params.get("proposedChanges").isJsonArray()
                    || params.getAsJsonArray("proposedChanges").isEmpty()) {
                throw new IllegalArgumentException("Missing file change preview payload");
            }

            // Validate the entire batch BEFORE choosing native diff vs webview fallback so an
            // earlier unsupported entry (e.g. a rename) never masks conflicts or stale mismatches.
            FilePreview.BatchPreflight preflight = FilePreview.preflightBatch(
                    root,
                    params.getAsJsonArray("proposedChanges"),
                    caseInsensitiveOverride,
                    env::unchanged,
                    proposalTime(params));
            if (preflight.hasConflict()) {
                declineFromPrepare(
                        dedupeKey,
                        item,
                        OutcomeNotice.CONFLICTING_FILE_CHANGES,
                        preflight.conflictDetail(),
                        preflight.firstError());
                return;
            }
            if (preflight.isStale()) {
                declineFromPrepare(
                        dedupeKey,
                        item,
                        OutcomeNotice.STALE_PREVIEW,
                        preflight.staleDetail(),
                        preflight.firstError());
                return;
            }
            synchronized (stateLock) {
                item.files = preflight.previews();
            }
            if (!preflight.canShowNative()) {
                throw preflight.firstError() != null
                        ? preflight.firstError()
                        : new IllegalArgumentException("Native diff preview unavailable");
            }

            boolean allowAcceptForSession = parseAllowedSessionScope(params);
            synchronized (stateLock) {
                if (item.ended || item.resolved || pending.get(dedupeKey) != item) {
                    return;
                }
                item.allowAcceptForSession = allowAcceptForSession;
            }
            show(dedupeKey, item, 0);
        } catch (Exception error) {
            env.failure(error);
            fallbackToWebview(dedupeKey, item);
        }
    }

    private void declineFromPrepare(
            String dedupeKey,
            Pending item,
            OutcomeNotice notice,
            String detail,
            Exception error
    ) {
        Window window;
        Timer timer;
        Timer waitTimer;
        boolean shouldDecline = false;
        synchronized (stateLock) {
            if (item.ended) {
                return;
            }
            item.ended = true;
            window = item.window;
            item.window = null;
            timer = item.timer;
            item.timer = null;
            waitTimer = item.freshTokenWaitTimer;
            item.freshTokenWaitTimer = null;
            if (pending.get(dedupeKey) != item || item.resolved) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
            } else {
                shouldDecline = true;
            }
        }
        if (timer != null) {
            timer.cancel();
        }
        if (waitTimer != null) {
            waitTimer.cancel();
        }
        if (window != null) {
            env.ui(window::close);
        }
        if (error != null) {
            env.failure(error);
        }
        if (shouldDecline) {
            if (env.active() && env.ownsSession(item.channelId)) {
                env.notifyOutcome(notice, detail);
            }
            env.execute(() -> deliver(dedupeKey, item, Decision.DECLINE, false));
        }
    }

    /**
     * Reads both {@code availableDecisions} and {@code available_decisions} to match
     * the webview card. Delegates to the webview when {@code accept} is disallowed or
     * when an explicit {@code cancel} decision is advertised.
     */
    private static boolean parseAllowedSessionScope(JsonObject params) {
        JsonArray advertised = readAdvertisedDecisions(params);
        if (advertised == null) {
            return true;
        }
        boolean allowAccept = false;
        boolean allowAcceptForSession = false;
        boolean offersCancel = false;
        for (JsonElement value : advertised) {
            String decisionName = extractDecisionName(value);
            if (Decision.ACCEPT.wireValue().equals(decisionName)) {
                allowAccept = true;
            } else if (Decision.ACCEPT_FOR_SESSION.wireValue().equals(decisionName)) {
                allowAcceptForSession = true;
            } else if ("cancel".equals(decisionName)) {
                offersCancel = true;
            }
        }
        if (offersCancel) {
            throw new IllegalArgumentException("Approval request advertises cancel; delegating to webview");
        }
        if (!allowAccept) {
            throw new IllegalArgumentException("Approval request does not allow accept");
        }
        return allowAcceptForSession;
    }

    private static JsonArray readAdvertisedDecisions(JsonObject params) {
        if (params.has("availableDecisions") && params.get("availableDecisions").isJsonArray()) {
            return params.getAsJsonArray("availableDecisions");
        }
        if (params.has("available_decisions") && params.get("available_decisions").isJsonArray()) {
            return params.getAsJsonArray("available_decisions");
        }
        return null;
    }

    private static String extractDecisionName(JsonElement value) {
        if (value == null || value.isJsonNull()) {
            return "";
        }
        if (value.isJsonPrimitive() && value.getAsJsonPrimitive().isString()) {
            return value.getAsString();
        }
        if (value.isJsonObject()) {
            JsonObject obj = value.getAsJsonObject();
            if (!obj.keySet().isEmpty()) {
                return obj.keySet().iterator().next();
            }
        }
        return "";
    }

    private void show(String dedupeKey, Pending item, int index) {
        env.ui(() -> {
            // Evaluate external environment outside stateLock so Swing never deadlocks against reloads.
            boolean activeAndOwned = env.active() && env.ownsSession(item.channelId);
            String chatTitle = env.chatTitle();

            FilePreview fileToShow;
            Path workingDir;
            int total;
            boolean isLast;
            boolean offerSessionScope;
            long deadline;
            boolean declineNow = false;

            synchronized (stateLock) {
                if (pending.get(dedupeKey) != item
                        || completed.contains(dedupeKey)
                        || item.ended
                        || item.resolved) {
                    return;
                }
                if (now() >= item.deadline) {
                    item.expired = true;
                    declineNow = true;
                    fileToShow = null;
                    workingDir = null;
                    total = 0;
                    isLast = false;
                    offerSessionScope = false;
                    deadline = 0L;
                } else if (generation.get() != item.generation || !activeAndOwned) {
                    item.cancelled = true;
                    declineNow = true;
                    fileToShow = null;
                    workingDir = null;
                    total = 0;
                    isLast = false;
                    offerSessionScope = false;
                    deadline = 0L;
                } else {
                    item.index = index;
                    total = item.files.size();
                    isLast = index == total - 1;
                    offerSessionScope = isLast && item.allowAcceptForSession;
                    fileToShow = item.files.get(index);
                    workingDir = item.root;
                    deadline = item.deadline;
                }
            }
            if (declineNow) {
                end(dedupeKey, item, Decision.DECLINE, true, false);
                return;
            }

            try {
                // Create and display the window completely outside stateLock.
                Window created = env.show(
                        fileToShow,
                        workingDir,
                        chatTitle,
                        index + 1,
                        total,
                        offerSessionScope,
                        deadline,
                        decision -> onDialogAnswer(dedupeKey, item, index, isLast, decision));
                boolean closeCreated = false;
                synchronized (stateLock) {
                    boolean stillOwned = pending.get(dedupeKey) == item
                            && !completed.contains(dedupeKey)
                            && !item.ended
                            && !item.resolved
                            && item.index == index;
                    if (stillOwned) {
                        item.window = created;
                    } else {
                        closeCreated = created != null;
                    }
                }
                if (closeCreated) {
                    created.close();
                }
            } catch (Exception error) {
                env.failure(error);
                fallbackToWebview(dedupeKey, item);
            }
        });
    }

    private void onDialogAnswer(String dedupeKey, Pending item, int index, boolean isLast, Decision decision) {
        boolean allowSessionScope;
        synchronized (stateLock) {
            if (item.ended || item.resolved || item.index != index) {
                return;
            }
            item.index++;
            item.window = null;
            allowSessionScope = item.allowAcceptForSession;
        }
        if (decision == null || !decision.isAllow()) {
            end(dedupeKey, item, Decision.DECLINE, true, false);
        } else if (isLast) {
            Decision finalDecision = decision == Decision.ACCEPT_FOR_SESSION && allowSessionScope
                    ? Decision.ACCEPT_FOR_SESSION
                    : Decision.ACCEPT;
            end(dedupeKey, item, finalDecision, true, false);
        } else {
            show(dedupeKey, item, index + 1);
        }
    }

    private void fallbackToWebview(String dedupeKey, Pending item) {
        boolean activeAndOwned = generation.get() == item.generation
                && env.active()
                && env.ownsSession(item.channelId);
        Window window;
        Timer timer;
        Timer waitTimer;
        Runnable postAction = null;
        synchronized (stateLock) {
            if (item.ended) {
                return;
            }
            item.ended = true;
            window = item.window;
            item.window = null;
            timer = item.timer;
            item.timer = null;
            waitTimer = item.freshTokenWaitTimer;
            item.freshTokenWaitTimer = null;

            if (pending.get(dedupeKey) == item) {
                long decisionTime = now();
                if (item.resolved) {
                    pending.remove(dedupeKey, item);
                    rememberLocked(dedupeKey);
                } else if (!item.expired && !item.cancelled && activeAndOwned && decisionTime < item.deadline) {
                    postAction = delegateLocked(item);
                } else if (!item.cancelled && activeAndOwned && (item.expired || decisionTime >= item.deadline)) {
                    // Preview failed at or after expiry before the timer ran: keep ownership and decline once.
                    item.expired = true;
                    postAction = () -> env.execute(() -> deliver(dedupeKey, item, Decision.DECLINE, false));
                } else {
                    pending.remove(dedupeKey, item);
                    rememberLocked(dedupeKey);
                }
            }
        }
        if (timer != null) {
            timer.cancel();
        }
        if (waitTimer != null) {
            waitTimer.cancel();
        }
        if (window != null) {
            env.ui(window::close);
        }
        if (postAction != null) {
            postAction.run();
        }
    }

    private void end(String dedupeKey, Pending item, Decision decision, boolean respond, boolean markCompleted) {
        Window window;
        Timer timer;
        Timer waitTimer;
        synchronized (stateLock) {
            if (item.ended) {
                return;
            }
            item.ended = true;
            window = item.window;
            item.window = null;
            timer = item.timer;
            item.timer = null;
            waitTimer = item.freshTokenWaitTimer;
            item.freshTokenWaitTimer = null;
            if (!respond) {
                pending.remove(dedupeKey, item);
                if (markCompleted) {
                    rememberLocked(dedupeKey);
                }
            }
        }
        if (timer != null) {
            timer.cancel();
        }
        if (waitTimer != null) {
            waitTimer.cancel();
        }
        if (window != null) {
            env.ui(window::close);
        }
        if (respond) {
            env.execute(() -> deliver(dedupeKey, item, decision, false));
        }
    }

    private record DispatchValidation(Decision decision, OutcomeNotice notice, String detail) {
    }

    private DispatchValidation effectiveDecision(Pending item, Decision requested) {
        if (requested == null || !requested.isAllow()) {
            return new DispatchValidation(Decision.DECLINE, null, null);
        }
        List<FilePreview> files;
        boolean allowSession;
        synchronized (stateLock) {
            if (item.expired || item.cancelled || item.resolved) {
                return new DispatchValidation(Decision.DECLINE, null, null);
            }
            if (now() >= item.deadline) {
                item.expired = true;
                return new DispatchValidation(Decision.DECLINE, null, null);
            }
            files = item.files;
            allowSession = item.allowAcceptForSession;
        }
        if (!env.active() || !env.ownsSession(item.channelId)
                || generation.get() != item.generation) {
            return new DispatchValidation(Decision.DECLINE, null, null);
        }
        // Revalidate batch-wide physical relationships (e.g. hard-link replacement during review)
        // in addition to per-file unchanged checks.
        String liveConflict = FilePreview.findLiveBatchConflict(files, caseInsensitiveOverride);
        if (liveConflict != null) {
            return new DispatchValidation(Decision.DECLINE, OutcomeNotice.CONFLICTING_FILE_CHANGES, liveConflict);
        }
        for (FilePreview file : files) {
            if (!env.unchanged(file)) {
                return new DispatchValidation(Decision.DECLINE, OutcomeNotice.STALE_PREVIEW, file.relativePath());
            }
        }
        // Dispatch-time cutoff: recheck deadline, session ownership and generation right after validation.
        long postCheckTime = now();
        boolean cutoffExpired = false;
        synchronized (stateLock) {
            if (item.expired || item.cancelled || item.resolved || postCheckTime >= item.deadline) {
                if (postCheckTime >= item.deadline) {
                    item.expired = true;
                }
                cutoffExpired = true;
            }
        }
        if (cutoffExpired || !env.active() || !env.ownsSession(item.channelId)
                || generation.get() != item.generation) {
            return new DispatchValidation(Decision.DECLINE, null, null);
        }
        Decision effective = requested == Decision.ACCEPT_FOR_SESSION && !allowSession
                ? Decision.ACCEPT
                : requested;
        return new DispatchValidation(effective, null, null);
    }

    private void deliver(String dedupeKey, Pending item, Decision requested, boolean isRetry) {
        ReplyResult reply = ReplyResult.retryableFailure("Approval response failed");
        Decision sentDecision = Decision.DECLINE;
        boolean deferredToReplay = false;
        long waitDelayMillis = 0L;
        try {
            boolean alreadyResolved;
            JsonObject event;
            synchronized (stateLock) {
                alreadyResolved = item.resolved;
                event = item.event;
            }
            if (alreadyResolved) {
                return;
            } else {
                DispatchValidation validation = effectiveDecision(item, requested);
                sentDecision = validation.decision();
                if (validation.notice() != null && env.active() && env.ownsSession(item.channelId)) {
                    env.notifyOutcome(validation.notice(), validation.detail());
                }
                synchronized (stateLock) {
                    if (item.resolved) {
                        return;
                    }
                }
                reply = env.respond(event, item.root, sentDecision);
                if (reply == null) {
                    reply = ReplyResult.retryableFailure("No acknowledgement from Codex bridge");
                }
                if (!isRetry && !reply.delivered() && reply.staleTokenBeforeDispatch()
                        && !reply.deliveryUnconfirmed() && !reply.retired()) {
                    String sentToken = FilePreview.text(event, "dialogToken");
                    String liveRegistryToken = env.currentToken(item.interactionKey);
                    long liveRegistryVersion = env.currentTokenVersion(item.interactionKey);

                    JsonObject immediateReplay = null;
                    synchronized (stateLock) {
                        if (!item.resolved) {
                            item.supersededTokens.add(sentToken);
                            if (!item.latestToken.isEmpty() && !item.latestToken.equals(sentToken)) {
                                immediateReplay = item.event;
                            } else if (liveRegistryToken != null && !liveRegistryToken.isEmpty()
                                    && !liveRegistryToken.equals(sentToken)
                                    && !item.supersededTokens.contains(liveRegistryToken)) {
                                item.event = withUpdatedToken(item.event, liveRegistryToken, liveRegistryVersion);
                                item.latestToken = liveRegistryToken;
                                if (liveRegistryVersion > item.latestTokenVersion) {
                                    item.latestTokenVersion = liveRegistryVersion;
                                }
                                immediateReplay = item.event;
                            } else {
                                long nowMs = now();
                                if (item.expired || item.cancelled || nowMs >= item.deadline) {
                                    if (nowMs >= item.deadline) {
                                        item.expired = true;
                                    }
                                } else {
                                    item.awaitingFreshToken = true;
                                    item.retainedDecision = sentDecision;
                                    item.rejectedStaleToken = sentToken;
                                    waitDelayMillis = Math.max(1L, item.deadline - nowMs);
                                    deferredToReplay = true;
                                }
                            }
                        }
                    }
                    if (immediateReplay != null) {
                        // Verified pre-dispatch stale token: revalidate session, files, batch and deadline, retry once.
                        DispatchValidation retryValidation = effectiveDecision(item, sentDecision);
                        sentDecision = retryValidation.decision();
                        if (retryValidation.notice() != null && env.active() && env.ownsSession(item.channelId)) {
                            env.notifyOutcome(retryValidation.notice(), retryValidation.detail());
                        }
                        synchronized (stateLock) {
                            if (item.resolved) {
                                return;
                            }
                        }
                        reply = env.respond(immediateReplay, item.root, sentDecision);
                        if (reply == null) {
                            reply = ReplyResult.retryableFailure("No acknowledgement from Codex bridge");
                        }
                    }
                }
            }
        } catch (RuntimeException error) {
            env.failure(error);
            reply = ReplyResult.retryableFailure(error.getMessage());
        } finally {
            if (deferredToReplay) {
                Timer waitTimer = env.schedule(
                        () -> onFreshTokenWaitExpired(dedupeKey, item),
                        waitDelayMillis);
                boolean cancelWaitTimer = false;
                synchronized (stateLock) {
                    if (item.resolved) {
                        item.awaitingFreshToken = false;
                        item.retainedDecision = null;
                        item.rejectedStaleToken = null;
                        pending.remove(dedupeKey, item);
                        rememberLocked(dedupeKey);
                        cancelWaitTimer = true;
                    } else if (!item.awaitingFreshToken || pending.get(dedupeKey) != item) {
                        cancelWaitTimer = true;
                    } else {
                        item.freshTokenWaitTimer = waitTimer;
                    }
                }
                if (cancelWaitTimer) {
                    waitTimer.cancel();
                }
            } else {
                finishDelivery(dedupeKey, item, sentDecision, reply);
            }
        }
    }

    private void onFreshTokenWaitExpired(String dedupeKey, Pending item) {
        boolean owned = env.active() && env.ownsSession(item.channelId);
        String liveToken = env.currentToken(item.interactionKey);
        long liveVersion = env.currentTokenVersion(item.interactionKey);
        boolean retryExpiryDecline = false;
        boolean notifyFailed = false;
        synchronized (stateLock) {
            if (pending.get(dedupeKey) != item || !item.awaitingFreshToken || item.resolved) {
                return;
            }
            item.awaitingFreshToken = false;
            item.retainedDecision = null;
            item.freshTokenWaitTimer = null;
            item.expired = true;
            if (!item.cancelled && owned && generation.get() == item.generation
                    && liveToken != null && !liveToken.isEmpty()
                    && !liveToken.equals(item.rejectedStaleToken)) {
                item.event = withUpdatedToken(item.event, liveToken, liveVersion);
                item.latestToken = liveToken;
                if (liveVersion > item.latestTokenVersion) {
                    item.latestTokenVersion = liveVersion;
                }
                item.rejectedStaleToken = null;
                retryExpiryDecline = true;
            } else {
                item.rejectedStaleToken = null;
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
                notifyFailed = owned && !item.cancelled;
            }
        }
        if (retryExpiryDecline) {
            env.execute(() -> deliver(dedupeKey, item, Decision.DECLINE, true));
        } else if (notifyFailed) {
            env.notifyOutcome(OutcomeNotice.DECLINE_FAILED, "Timed out waiting for refreshed approval token");
        }
    }

    private void recordConfirmedDecision(Pending item, Decision decision) {
        JsonObject event;
        boolean timedOut;
        synchronized (stateLock) {
            // A serverRequest/resolved notification can remove the item while the successful
            // control acknowledgement is in flight. The dispatch still owns its receipt.
            if (item.receiptRecorded || item.cancelled || generation.get() != item.generation) {
                return;
            }
            item.receiptRecorded = true;
            event = item.event;
            timedOut = item.expired && !decision.isAllow();
        }
        if (env.active() && env.ownsSession(item.channelId)) {
            env.recordDecision(event, decision, timedOut);
        }
    }

    private void finishDelivery(String dedupeKey, Pending item, Decision sentDecision, ReplyResult reply) {
        if (reply.delivered()) {
            synchronized (stateLock) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
            }
            recordConfirmedDecision(item, sentDecision);
            return;
        }
        // Evaluate external state and revalidation outside stateLock.
        boolean active = env.active();
        boolean owned = active && env.ownsSession(item.channelId);
        boolean sameGeneration = generation.get() == item.generation;

        boolean mayFallbackRetry = sentDecision.isAllow()
                && !reply.deliveryUnconfirmed()
                && !reply.retired()
                && (reply.retryable() || reply.staleTokenBeforeDispatch());

        String liveConflict = null;
        String staleFile = null;
        if (mayFallbackRetry && owned && sameGeneration) {
            List<FilePreview> files;
            synchronized (stateLock) {
                files = item.files;
            }
            if (!files.isEmpty()) {
                liveConflict = FilePreview.findLiveBatchConflict(files, caseInsensitiveOverride);
                if (liveConflict == null) {
                    for (FilePreview file : files) {
                        if (!env.unchanged(file)) {
                            staleFile = file.relativePath();
                            break;
                        }
                    }
                }
            }
        }

        // Sample the clock ONCE so expiry decline vs webview fallback cannot fall through a boundary gap.
        long decisionTime = now();
        boolean sendFinalDecline = false;
        OutcomeNotice preDeclineNotice = null;
        String preDeclineDetail = null;
        JsonObject declineEvent = null;
        Path declineRoot = null;
        Runnable postAction = null;

        synchronized (stateLock) {
            if (pending.get(dedupeKey) != item) {
                return;
            }
            if (item.resolved) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
            } else if (reply.deliveryUnconfirmed()) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
                if (active) {
                    String detail = reply.message();
                    postAction = () -> env.notifyOutcome(OutcomeNotice.DELIVERY_UNCONFIRMED, detail);
                }
            } else if (reply.retired() || (!reply.retryable() && !reply.staleTokenBeforeDispatch())) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
            } else if (!sentDecision.isAllow()) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
                if (owned) {
                    String detail = reply.message();
                    postAction = () -> env.notifyOutcome(OutcomeNotice.DECLINE_FAILED, detail);
                }
            } else if (item.cancelled || !sameGeneration || !owned) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
            } else if (item.expired || decisionTime >= item.deadline) {
                // Keep ownership in pending while sending one expiry decline with the latest token.
                item.expired = true;
                sendFinalDecline = true;
                declineEvent = item.event;
                declineRoot = item.root;
            } else if (liveConflict != null) {
                sendFinalDecline = true;
                preDeclineNotice = OutcomeNotice.CONFLICTING_FILE_CHANGES;
                preDeclineDetail = liveConflict;
                declineEvent = item.event;
                declineRoot = item.root;
            } else if (staleFile != null) {
                sendFinalDecline = true;
                preDeclineNotice = OutcomeNotice.STALE_PREVIEW;
                preDeclineDetail = staleFile;
                declineEvent = item.event;
                declineRoot = item.root;
            } else {
                // Retryable failure on a still-valid, unexpired allow: atomically hand off to webview.
                postAction = delegateLocked(item);
            }
        }

        if (sendFinalDecline) {
            if (preDeclineNotice != null && env.active() && env.ownsSession(item.channelId)) {
                env.notifyOutcome(preDeclineNotice, preDeclineDetail);
            }
            synchronized (stateLock) {
                if (item.resolved) {
                    return;
                }
            }
            ReplyResult declineReply;
            try {
                declineReply = env.respond(declineEvent, declineRoot, Decision.DECLINE);
                if (declineReply == null) {
                    declineReply = ReplyResult.retryableFailure("No acknowledgement from Codex bridge");
                }
            } catch (RuntimeException error) {
                env.failure(error);
                declineReply = ReplyResult.retryableFailure(error.getMessage());
            }
            boolean resolvedDuringDecline;
            synchronized (stateLock) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
                resolvedDuringDecline = item.resolved;
            }
            if (declineReply.delivered()) {
                recordConfirmedDecision(item, Decision.DECLINE);
            } else if (declineReply.deliveryUnconfirmed()) {
                if (env.active()) {
                    env.notifyOutcome(OutcomeNotice.DELIVERY_UNCONFIRMED, declineReply.message());
                }
            } else if (!declineReply.delivered() && !declineReply.retired() && !resolvedDuringDecline) {
                if (env.active() && env.ownsSession(item.channelId)) {
                    env.notifyOutcome(OutcomeNotice.DECLINE_FAILED, declineReply.message());
                }
            }
            return;
        }

        if (postAction != null) {
            postAction.run();
        }
    }

    static String eventJsonWithDeadline(JsonObject event, long deadline) {
        JsonObject copy = event.deepCopy();
        JsonObject payload = copy.has("payload") && copy.get("payload").isJsonObject()
                ? copy.getAsJsonObject("payload") : null;
        if (payload != null) {
            JsonObject params = payload.has("params") && payload.get("params").isJsonObject()
                    ? payload.getAsJsonObject("params") : new JsonObject();
            long effectiveDeadline = deadline;
            if (params.has("deadlineAt") && params.get("deadlineAt").isJsonPrimitive()) {
                effectiveDeadline = Math.min(effectiveDeadline, params.get("deadlineAt").getAsLong());
            }
            params.addProperty("deadlineAt", effectiveDeadline);
            payload.add("params", params);
        }
        return copy.toString();
    }

    void cancelAll() {
        generation.incrementAndGet();
        List<Map.Entry<String, Pending>> toDecline = new ArrayList<>();
        List<Timer> waitTimersToCancel = new ArrayList<>();
        List<Pending> webToCancel = new ArrayList<>();
        synchronized (stateLock) {
            for (Map.Entry<String, Pending> entry : new ArrayList<>(pending.entrySet())) {
                Pending item = entry.getValue();
                item.cancelled = true;
                if (item.delegated) {
                    webToCancel.add(item);
                } else if (item.awaitingFreshToken) {
                    item.awaitingFreshToken = false;
                    item.retainedDecision = null;
                    item.rejectedStaleToken = null;
                    if (item.freshTokenWaitTimer != null) {
                        waitTimersToCancel.add(item.freshTokenWaitTimer);
                        item.freshTokenWaitTimer = null;
                    }
                    pending.remove(entry.getKey(), item);
                    rememberLocked(entry.getKey());
                } else {
                    toDecline.add(entry);
                }
            }
        }
        for (Pending item : webToCancel) {
            expireWebview(item);
        }
        for (Timer timer : waitTimersToCancel) {
            timer.cancel();
        }
        for (Map.Entry<String, Pending> entry : toDecline) {
            end(entry.getKey(), entry.getValue(), Decision.DECLINE, true, false);
        }
    }

    private void rememberLocked(String dedupeKey) {
        completed.add(dedupeKey);
        if (completed.size() > MAX_REMEMBERED_KEYS) {
            completed.remove(completed.iterator().next());
        }
    }
}
