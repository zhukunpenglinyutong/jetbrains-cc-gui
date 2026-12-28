package com.github.claudecodegui.permission.nativeDiff;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.LongSupplier;

/**
 * Coordinates native IDE diff reviews for Codex file-change approval batches.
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
        DECLINE("decline");

        private final String wireValue;

        Decision(String wireValue) {
            this.wireValue = wireValue;
        }

        String wireValue() {
            return wireValue;
        }

        boolean isAllow() {
            return this != DECLINE;
        }
    }

    enum OutcomeNotice {
        DELIVERY_UNCONFIRMED,
        DECLINE_FAILED,
        CONFLICTING_FILE_CHANGES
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
        void fallback(String rawEventJson);
        void notifyOutcome(OutcomeNotice notice, String detail);
        void failure(Exception error);
    }

    private final Environment env;
    private final LongSupplier clock;
    private final BooleanSupplier caseInsensitiveOverride;
    private final Object stateLock = new Object();
    private final Map<String, Pending> pending = new LinkedHashMap<>();
    private final Set<String> completed = new LinkedHashSet<>();
    private final Map<String, Delegated> delegatedToWebview = new LinkedHashMap<>();
    private final Map<String, Long> firstDeadlines = new LinkedHashMap<>();
    private final AtomicLong generation = new AtomicLong();

    private record Delegated(String channelId, Path root, long deadline, long generation) {
    }

    private static final class ConflictingTargetException extends RuntimeException {
        final String conflictDetail;

        ConflictingTargetException(String conflictDetail) {
            super("Conflicting changes target the same physical file: " + conflictDetail);
            this.conflictDetail = conflictDetail;
        }
    }

    private static final class Pending {
        volatile JsonObject event;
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
        boolean ended;
        boolean awaitingFreshToken;
        Decision retainedDecision;
        String rejectedStaleToken;
        volatile boolean resolved;
        volatile boolean expired;
        volatile boolean cancelled;
        int index;

        Pending(
                JsonObject event,
                String interactionKey,
                String dedupeKey,
                String channelId,
                Path root,
                long deadline,
                long generation
        ) {
            this.event = event;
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
        // Snapshot root and ownership outside stateLock so callbacks cannot deadlock or hold stateLock.
        Path root = env.root();
        boolean activeAndOwned = env.active() && env.ownsSession(channelId);
        JsonObject params = payload.has("params") && payload.get("params").isJsonObject()
                ? payload.getAsJsonObject("params") : null;

        Runnable postAction = null;
        synchronized (stateLock) {
            if (completed.contains(dedupeKey)) {
                delegatedToWebview.remove(dedupeKey);
                return true;
            }
            Delegated delegated = delegatedToWebview.get(dedupeKey);
            if (delegated != null) {
                postAction = transitionDelegatedReplayLocked(dedupeKey, key, event, delegated);
            } else {
                Pending existing = pending.get(dedupeKey);
                if (existing != null) {
                    postAction = handlePendingReplayLocked(dedupeKey, event, existing);
                } else {
                    long deadline = resolveInitialDeadlineLocked(dedupeKey, params);
                    long gen = generation.get();
                    if (root == null) {
                        if (!activeAndOwned) {
                            rememberLocked(dedupeKey);
                        } else if (now() >= deadline) {
                            Pending expiredItem = new Pending(event, key, dedupeKey, channelId, null, deadline, gen);
                            expiredItem.ended = true;
                            expiredItem.expired = true;
                            pending.put(dedupeKey, expiredItem);
                            postAction = () -> env.execute(() -> deliver(dedupeKey, expiredItem, Decision.DECLINE, false));
                        } else {
                            rememberDelegatedLocked(dedupeKey, new Delegated(channelId, null, deadline, gen));
                            String fallbackPayload = eventJsonWithDeadline(event, deadline);
                            postAction = () -> env.fallback(fallbackPayload);
                        }
                    } else {
                        Pending item = new Pending(event, key, dedupeKey, channelId, root, deadline, gen);
                        pending.put(dedupeKey, item);
                        postAction = () -> env.execute(() -> prepare(dedupeKey, item));
                    }
                }
            }
        }
        if (postAction != null) {
            postAction.run();
        }
        return true;
    }

    private long resolveInitialDeadlineLocked(String dedupeKey, JsonObject params) {
        long candidate = now() + env.timeoutMillis();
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

    private Runnable handlePendingReplayLocked(String dedupeKey, JsonObject event, Pending existing) {
        boolean triggerRetry = false;
        Decision retryDecision = null;
        synchronized (existing) {
            // A renderer reload may replace the token even after a decision was queued
            // or after a verified pre-dispatch token mismatch was returned.
            existing.event = event;
            String nextToken = FilePreview.text(event, "dialogToken");
            if (existing.awaitingFreshToken && !existing.resolved
                    && !nextToken.isEmpty() && !nextToken.equals(existing.rejectedStaleToken)) {
                existing.awaitingFreshToken = false;
                retryDecision = existing.retainedDecision;
                existing.retainedDecision = null;
                existing.rejectedStaleToken = null;
                triggerRetry = true;
            }
        }
        if (!triggerRetry) {
            return null;
        }
        Decision decision = retryDecision;
        return () -> env.execute(() -> deliver(dedupeKey, existing, decision, true));
    }

    private Runnable transitionDelegatedReplayLocked(
            String dedupeKey,
            String interactionKey,
            JsonObject event,
            Delegated delegated
    ) {
        if (generation.get() != delegated.generation()
                || !env.active()
                || !env.ownsSession(delegated.channelId())) {
            delegatedToWebview.remove(dedupeKey);
            rememberLocked(dedupeKey);
            return null;
        }
        if (now() >= delegated.deadline()) {
            delegatedToWebview.remove(dedupeKey);
            Pending expiredItem = new Pending(
                    event,
                    interactionKey,
                    dedupeKey,
                    delegated.channelId(),
                    delegated.root(),
                    delegated.deadline(),
                    delegated.generation());
            expiredItem.ended = true;
            expiredItem.expired = true;
            pending.put(dedupeKey, expiredItem);
            return () -> env.execute(() -> deliver(dedupeKey, expiredItem, Decision.DECLINE, false));
        }
        // Re-inject the original deadline on every replay so reloading the web card never resets its timer.
        String fallbackPayload = eventJsonWithDeadline(event, delegated.deadline());
        return () -> env.fallback(fallbackPayload);
    }

    private void handleResolved(JsonObject event, String interactionKey, String dedupeKey) {
        boolean hasSequence = event.has("deliverySequence") && event.get("deliverySequence").isJsonPrimitive();
        List<Pending> toClose = new ArrayList<>();
        boolean matched = false;
        synchronized (stateLock) {
            if (delegatedToWebview.remove(dedupeKey) != null) {
                matched = true;
            }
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
                if (forgetDelegatedByInteractionKeyLocked(interactionKey)) {
                    matched = true;
                }
            }
            boolean isFileApproval = event.has("payload") && event.get("payload").isJsonObject()
                    && FILE_CHANGE_APPROVAL_METHOD.equals(FilePreview.text(event.getAsJsonObject("payload"), "method"));
            if (matched || isFileApproval) {
                rememberLocked(dedupeKey);
                for (Pending closed : toClose) {
                    rememberLocked(closed.dedupeKey);
                }
            }
        }
        for (Pending closed : toClose) {
            Window window;
            synchronized (closed) {
                closed.resolved = true;
                closed.awaitingFreshToken = false;
                closed.retainedDecision = null;
                closed.rejectedStaleToken = null;
                closed.ended = true;
                window = closed.window;
                closed.window = null;
                if (closed.timer != null) {
                    closed.timer.cancel();
                }
            }
            if (window != null) {
                env.ui(window::close);
            }
        }
    }

    private void prepare(String dedupeKey, Pending item) {
        try {
            synchronized (item) {
                if (item.ended) {
                    return;
                }
                item.timer = env.schedule(() -> {
                    item.expired = true;
                    end(dedupeKey, item, Decision.DECLINE, true, false);
                }, Math.max(1L, item.deadline - now()));
            }
            JsonObject payload = item.event.getAsJsonObject("payload");
            JsonObject params = payload != null && payload.has("params") && payload.get("params").isJsonObject()
                    ? payload.getAsJsonObject("params") : null;
            if (params == null || !params.has("proposedChanges")
                    || !params.get("proposedChanges").isJsonArray()
                    || params.getAsJsonArray("proposedChanges").isEmpty()) {
                throw new IllegalArgumentException("Missing file change preview payload");
            }
            boolean allowAcceptForSession = parseAllowedSessionScope(params);
            List<FilePreview> files = new ArrayList<>();
            for (JsonElement change : params.getAsJsonArray("proposedChanges")) {
                FilePreview file = FilePreview.read(item.root, change.getAsJsonObject());
                for (FilePreview previous : files) {
                    if (FilePreview.samePhysicalTarget(previous, file, caseInsensitiveOverride)) {
                        throw new ConflictingTargetException(
                                previous.relativePath() + ", " + file.relativePath());
                    }
                }
                if (!env.unchanged(file)) {
                    throw new IllegalArgumentException("Target file has unsaved changes or changed on disk");
                }
                files.add(file);
            }
            synchronized (item) {
                if (item.ended) {
                    return;
                }
                item.files = List.copyOf(files);
                item.allowAcceptForSession = allowAcceptForSession;
            }
            show(dedupeKey, item, 0);
        } catch (ConflictingTargetException conflict) {
            handleConflictingBatch(dedupeKey, item, conflict);
        } catch (Exception error) {
            env.failure(error);
            fallbackToWebview(dedupeKey, item);
        }
    }

    private void handleConflictingBatch(String dedupeKey, Pending item, ConflictingTargetException conflict) {
        Window window;
        synchronized (item) {
            if (item.ended) {
                return;
            }
            item.ended = true;
            window = item.window;
            item.window = null;
            if (item.timer != null) {
                item.timer.cancel();
            }
        }
        if (window != null) {
            env.ui(window::close);
        }
        env.failure(conflict);
        boolean shouldDecline = false;
        synchronized (stateLock) {
            if (pending.get(dedupeKey) != item || item.resolved) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
            } else {
                shouldDecline = true;
            }
        }
        if (shouldDecline) {
            if (env.active() && env.ownsSession(item.channelId)) {
                env.notifyOutcome(OutcomeNotice.CONFLICTING_FILE_CHANGES, conflict.conflictDetail);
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
            // Confirm this queued dialog still owns the request before opening UI.
            synchronized (stateLock) {
                if (pending.get(dedupeKey) != item || completed.contains(dedupeKey)
                        || delegatedToWebview.containsKey(dedupeKey)) {
                    return;
                }
            }
            synchronized (item) {
                if (item.ended || item.resolved) {
                    return;
                }
                if (now() >= item.deadline) {
                    item.expired = true;
                    end(dedupeKey, item, Decision.DECLINE, true, false);
                    return;
                }
                if (generation.get() != item.generation || !env.active() || !env.ownsSession(item.channelId)) {
                    item.cancelled = true;
                    end(dedupeKey, item, Decision.DECLINE, true, false);
                    return;
                }
                item.index = index;
                boolean isLast = index == item.files.size() - 1;
                // Only the final dialog in a batch offers an approval-scope choice.
                boolean offerSessionScope = isLast && item.allowAcceptForSession;
                try {
                    Window created = env.show(
                            item.files.get(index),
                            item.root,
                            env.chatTitle(),
                            index + 1,
                            item.files.size(),
                            offerSessionScope,
                            item.deadline,
                            decision -> {
                                synchronized (item) {
                                    if (item.ended || item.index != index) {
                                        return;
                                    }
                                    item.index++;
                                    item.window = null;
                                }
                                if (decision == null || !decision.isAllow()) {
                                    end(dedupeKey, item, Decision.DECLINE, true, false);
                                } else if (isLast) {
                                    Decision finalDecision = decision == Decision.ACCEPT_FOR_SESSION
                                            && item.allowAcceptForSession
                                            ? Decision.ACCEPT_FOR_SESSION
                                            : Decision.ACCEPT;
                                    end(dedupeKey, item, finalDecision, true, false);
                                } else {
                                    show(dedupeKey, item, index + 1);
                                }
                            });
                    boolean stillOwned;
                    synchronized (stateLock) {
                        stillOwned = pending.get(dedupeKey) == item && !completed.contains(dedupeKey)
                                && !delegatedToWebview.containsKey(dedupeKey);
                    }
                    if (!stillOwned || item.ended || item.resolved) {
                        if (created != null) {
                            created.close();
                        }
                    } else {
                        item.window = created;
                    }
                } catch (Exception error) {
                    env.failure(error);
                    fallbackToWebview(dedupeKey, item);
                }
            }
        });
    }

    private void fallbackToWebview(String dedupeKey, Pending item) {
        Window window;
        synchronized (item) {
            if (item.ended) {
                return;
            }
            item.ended = true;
            window = item.window;
            item.window = null;
            if (item.timer != null) {
                item.timer.cancel();
            }
        }
        if (window != null) {
            env.ui(window::close);
        }
        // Evaluate session state before acquiring stateLock; item remains in pending so replays cannot spawn a duplicate.
        boolean activeAndOwned = generation.get() == item.generation
                && env.active()
                && env.ownsSession(item.channelId);
        Runnable postAction = null;
        synchronized (stateLock) {
            if (pending.get(dedupeKey) != item) {
                return;
            }
            if (item.resolved) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
            } else if (!item.expired && !item.cancelled && activeAndOwned && now() < item.deadline) {
                pending.remove(dedupeKey, item);
                rememberDelegatedLocked(dedupeKey, new Delegated(item.channelId, item.root, item.deadline, item.generation));
                String fallbackPayload = eventJsonWithDeadline(item.event, item.deadline);
                postAction = () -> env.fallback(fallbackPayload);
            } else if (!item.cancelled && activeAndOwned && (item.expired || now() >= item.deadline)) {
                // Preview failed at or after expiry before the timer ran: keep ownership in pending and decline once.
                item.expired = true;
                postAction = () -> env.execute(() -> deliver(dedupeKey, item, Decision.DECLINE, false));
            } else {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
            }
        }
        if (postAction != null) {
            postAction.run();
        }
    }

    private void end(String dedupeKey, Pending item, Decision decision, boolean respond, boolean markCompleted) {
        Window window;
        synchronized (item) {
            if (item.ended) {
                return;
            }
            item.ended = true;
            window = item.window;
            item.window = null;
            if (item.timer != null) {
                item.timer.cancel();
            }
        }
        if (window != null) {
            env.ui(window::close);
        }
        if (respond) {
            env.execute(() -> deliver(dedupeKey, item, decision, false));
        } else {
            synchronized (stateLock) {
                pending.remove(dedupeKey, item);
                if (markCompleted) {
                    rememberLocked(dedupeKey);
                }
            }
        }
    }

    private Decision effectiveDecision(Pending item, Decision requested) {
        if (requested == null || !requested.isAllow()) {
            return Decision.DECLINE;
        }
        if (item.expired || item.cancelled) {
            return Decision.DECLINE;
        }
        if (now() >= item.deadline) {
            item.expired = true;
            return Decision.DECLINE;
        }
        boolean valid = env.active()
                && env.ownsSession(item.channelId)
                && !item.files.isEmpty()
                && item.files.stream().allMatch(env::unchanged)
                && generation.get() == item.generation;
        if (!valid) {
            return Decision.DECLINE;
        }
        // Dispatch-time cutoff: recheck deadline, session ownership and generation immediately after file validation.
        if (item.expired || item.cancelled || now() >= item.deadline
                || !env.active() || !env.ownsSession(item.channelId)
                || generation.get() != item.generation) {
            if (now() >= item.deadline) {
                item.expired = true;
            }
            return Decision.DECLINE;
        }
        if (requested == Decision.ACCEPT_FOR_SESSION && !item.allowAcceptForSession) {
            return Decision.ACCEPT;
        }
        return requested;
    }

    private void deliver(String dedupeKey, Pending item, Decision requested, boolean isRetry) {
        ReplyResult reply = ReplyResult.retryableFailure("Approval response failed");
        Decision sentDecision = Decision.DECLINE;
        boolean deferredToReplay = false;
        try {
            if (item.resolved) {
                reply = ReplyResult.deliveredOk();
            } else {
                JsonObject event;
                synchronized (item) {
                    event = item.event;
                }
                sentDecision = effectiveDecision(item, requested);
                reply = env.respond(event, item.root, sentDecision);
                if (reply == null) {
                    reply = ReplyResult.retryableFailure("No acknowledgement from Codex bridge");
                }
                if (!isRetry && !reply.delivered() && reply.staleTokenBeforeDispatch()
                        && !reply.deliveryUnconfirmed() && !reply.retired()) {
                    JsonObject immediateReplay = null;
                    synchronized (item) {
                        if (!item.resolved) {
                            String sentToken = FilePreview.text(event, "dialogToken");
                            String latestToken = FilePreview.text(item.event, "dialogToken");
                            if (!latestToken.isEmpty() && !latestToken.equals(sentToken)) {
                                immediateReplay = item.event;
                            } else {
                                item.awaitingFreshToken = true;
                                item.retainedDecision = sentDecision;
                                item.rejectedStaleToken = sentToken;
                                deferredToReplay = true;
                            }
                        }
                    }
                    if (immediateReplay != null) {
                        // Verified pre-dispatch stale token: revalidate session, files and deadline, then retry once.
                        sentDecision = effectiveDecision(item, sentDecision);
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
                synchronized (stateLock) {
                    synchronized (item) {
                        if (item.resolved) {
                            item.awaitingFreshToken = false;
                            item.retainedDecision = null;
                            item.rejectedStaleToken = null;
                            pending.remove(dedupeKey, item);
                            rememberLocked(dedupeKey);
                        }
                    }
                }
            } else {
                finishDelivery(dedupeKey, item, sentDecision, reply);
            }
        }
    }

    private void finishDelivery(String dedupeKey, Pending item, Decision sentDecision, ReplyResult reply) {
        // Keep item in pending while evaluating session ownership or sending an expiry decline so
        // concurrent replays never treat the request as brand new or grant a fresh deadline.
        boolean active = env.active();
        boolean owned = active && env.ownsSession(item.channelId);
        boolean sameGeneration = generation.get() == item.generation;

        // Confirmed pre-dispatch failure on an Allow that returned after expiry: attempt one decline
        // with the current token so Codex is not left waiting indefinitely.
        if (sentDecision.isAllow()
                && !reply.delivered()
                && !item.resolved
                && !reply.deliveryUnconfirmed()
                && !reply.retired()
                && !item.cancelled
                && sameGeneration
                && owned
                && (item.expired || now() >= item.deadline)) {
            item.expired = true;
            JsonObject latestEvent;
            synchronized (item) {
                latestEvent = item.event;
            }
            ReplyResult declineReply;
            try {
                declineReply = env.respond(latestEvent, item.root, Decision.DECLINE);
                if (declineReply == null) {
                    declineReply = ReplyResult.retryableFailure("No acknowledgement from Codex bridge");
                }
            } catch (RuntimeException error) {
                env.failure(error);
                declineReply = ReplyResult.retryableFailure(error.getMessage());
            }
            synchronized (stateLock) {
                pending.remove(dedupeKey, item);
                rememberLocked(dedupeKey);
            }
            if (declineReply.deliveryUnconfirmed()) {
                if (env.active()) {
                    env.notifyOutcome(OutcomeNotice.DELIVERY_UNCONFIRMED, declineReply.message());
                }
            } else if (!declineReply.delivered() && !declineReply.retired() && !item.resolved) {
                if (env.active() && env.ownsSession(item.channelId)) {
                    env.notifyOutcome(OutcomeNotice.DECLINE_FAILED, declineReply.message());
                }
            }
            return;
        }

        Runnable postAction = null;
        synchronized (stateLock) {
            if (pending.get(dedupeKey) != item) {
                return;
            }
            pending.remove(dedupeKey, item);
            if (reply.delivered() || item.resolved) {
                rememberLocked(dedupeKey);
            } else if (reply.deliveryUnconfirmed()) {
                // The first submission may still take effect; close the prompt and inform the user.
                rememberLocked(dedupeKey);
                if (active) {
                    String detail = reply.message();
                    postAction = () -> env.notifyOutcome(OutcomeNotice.DELIVERY_UNCONFIRMED, detail);
                }
            } else if (reply.retired() || (!reply.retryable() && !reply.staleTokenBeforeDispatch())) {
                // Non-retryable or already retired on the daemon/bridge: close without reopening.
                rememberLocked(dedupeKey);
            } else if (!sentDecision.isAllow()) {
                // Never reopen an approval dialog after a failed decline (reject, timeout, or cancel).
                rememberLocked(dedupeKey);
                if (owned) {
                    String detail = reply.message();
                    postAction = () -> env.notifyOutcome(OutcomeNotice.DECLINE_FAILED, detail);
                }
            } else if (!item.expired && !item.cancelled && sameGeneration && owned && now() < item.deadline) {
                // Retryable failure (or exhausted single stale-token retry) on an active, unexpired allow:
                // atomically delegate to the webview card with the original deadline preserved.
                rememberDelegatedLocked(dedupeKey, new Delegated(item.channelId, item.root, item.deadline, item.generation));
                String fallbackPayload = eventJsonWithDeadline(item.event, item.deadline);
                postAction = () -> env.fallback(fallbackPayload);
            } else {
                // Session changed, generation advanced, or cancelled: keep closed.
                rememberLocked(dedupeKey);
            }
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
        List<Map.Entry<String, Pending>> snapshot;
        synchronized (stateLock) {
            snapshot = new ArrayList<>(pending.entrySet());
        }
        for (Map.Entry<String, Pending> entry : snapshot) {
            Pending item = entry.getValue();
            item.cancelled = true;
            end(entry.getKey(), item, Decision.DECLINE, true, false);
        }
    }

    private void rememberLocked(String dedupeKey) {
        completed.add(dedupeKey);
        if (completed.size() > MAX_REMEMBERED_KEYS) {
            completed.remove(completed.iterator().next());
        }
    }

    private void rememberDelegatedLocked(String dedupeKey, Delegated delegated) {
        delegatedToWebview.put(dedupeKey, delegated);
        if (delegatedToWebview.size() > MAX_REMEMBERED_KEYS) {
            delegatedToWebview.remove(delegatedToWebview.keySet().iterator().next());
        }
    }

    private boolean forgetDelegatedByInteractionKeyLocked(String interactionKey) {
        String prefix = interactionKey + "\u0000";
        return delegatedToWebview.keySet().removeIf(entry -> entry.equals(interactionKey) || entry.startsWith(prefix));
    }
}
