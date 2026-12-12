package com.github.claudecodegui.permission.nativeDiff;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;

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
    private static final String STALE_INTERACTION_MESSAGE = "Unknown or stale Codex interaction";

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
        DECLINE_FAILED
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
                    && STALE_INTERACTION_MESSAGE.equals(error);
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
        boolean active();
        boolean ownsSession(String channelId);
        boolean unchanged(FilePreview file);
        long timeoutMillis();
        void execute(Runnable task);
        void ui(Runnable task);
        Timer schedule(Runnable task, long delayMillis);
        Window show(
                FilePreview file,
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
    private final Map<String, Pending> pending = new ConcurrentHashMap<>();
    private final Set<String> completed = new LinkedHashSet<>();
    private final Set<String> delegatedToWebview = new LinkedHashSet<>();
    private final AtomicLong generation = new AtomicLong();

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
        this.env = env;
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
        synchronized (delegatedToWebview) {
            if (delegatedToWebview.contains(dedupeKey)) {
                return false;
            }
        }
        synchronized (completed) {
            if (completed.contains(dedupeKey)) {
                return true;
            }
        }
        Pending existing = pending.get(dedupeKey);
        if (existing != null) {
            // A renderer reload may replace the token even after a decision was queued.
            existing.event = event;
            return true;
        }
        Path root = env.root();
        if (root == null) {
            rememberDelegated(dedupeKey);
            return false;
        }
        JsonObject params = payload.has("params") && payload.get("params").isJsonObject()
                ? payload.getAsJsonObject("params") : null;
        long deadline = System.currentTimeMillis() + env.timeoutMillis();
        if (params != null && params.has("deadlineAt") && !params.get("deadlineAt").isJsonNull()) {
            deadline = Math.min(deadline, params.get("deadlineAt").getAsLong());
        }
        String channelId = FilePreview.text(event, "channelId");
        Pending item = new Pending(event, key, dedupeKey, channelId, root, deadline, generation.get());
        if (pending.putIfAbsent(dedupeKey, item) != null) {
            return handle(json);
        }
        env.execute(() -> prepare(dedupeKey, item));
        return true;
    }

    private void handleResolved(JsonObject event, String interactionKey, String dedupeKey) {
        boolean hasSequence = event.has("deliverySequence") && event.get("deliverySequence").isJsonPrimitive();
        boolean matched = false;
        if (forgetDelegated(dedupeKey)) {
            matched = true;
        }
        Pending old = pending.get(dedupeKey);
        if (old != null) {
            matched = true;
            old.resolved = true;
            end(dedupeKey, old, Decision.DECLINE, false, true);
        } else if (!hasSequence) {
            for (Map.Entry<String, Pending> entry : pending.entrySet()) {
                Pending candidate = entry.getValue();
                if (interactionKey.equals(candidate.interactionKey)) {
                    matched = true;
                    candidate.resolved = true;
                    end(entry.getKey(), candidate, Decision.DECLINE, false, true);
                }
            }
            if (forgetDelegatedByInteractionKey(interactionKey)) {
                matched = true;
            }
        }
        boolean isFileApproval = event.has("payload") && event.get("payload").isJsonObject()
                && FILE_CHANGE_APPROVAL_METHOD.equals(FilePreview.text(event.getAsJsonObject("payload"), "method"));
        if (matched || isFileApproval) {
            remember(dedupeKey);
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
                }, Math.max(1L, item.deadline - System.currentTimeMillis()));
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
            Set<Path> paths = new HashSet<>();
            for (JsonElement change : params.getAsJsonArray("proposedChanges")) {
                FilePreview file = FilePreview.read(item.root, change.getAsJsonObject());
                if (!paths.add(file.path())) {
                    throw new IllegalArgumentException("Duplicate file path in approval batch");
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
        } catch (Exception error) {
            env.failure(error);
            fallbackToWebview(dedupeKey, item);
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
            synchronized (item) {
                if (item.ended) {
                    return;
                }
                if (System.currentTimeMillis() >= item.deadline) {
                    item.expired = true;
                    end(dedupeKey, item, Decision.DECLINE, true, false);
                    return;
                }
                if (!env.active() || !env.ownsSession(item.channelId)) {
                    item.cancelled = true;
                    end(dedupeKey, item, Decision.DECLINE, true, false);
                    return;
                }
                item.index = index;
                boolean isLast = index == item.files.size() - 1;
                // Only the final dialog in a batch offers an approval-scope choice.
                boolean offerSessionScope = isLast && item.allowAcceptForSession;
                try {
                    item.window = env.show(
                            item.files.get(index),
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
        pending.remove(dedupeKey, item);
        if (item.resolved) {
            remember(dedupeKey);
            return;
        }
        if (!canFallback(item, null)) {
            remember(dedupeKey);
            return;
        }
        rememberDelegated(dedupeKey);
        env.fallback(eventJsonWithDeadline(item.event, item.deadline));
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
            env.execute(() -> deliver(dedupeKey, item, decision));
        } else {
            if (markCompleted) {
                remember(dedupeKey);
            }
            pending.remove(dedupeKey, item);
        }
    }

    private Decision effectiveDecision(Pending item, Decision requested) {
        if (requested == null || !requested.isAllow()) {
            return Decision.DECLINE;
        }
        if (item.expired || item.cancelled) {
            return Decision.DECLINE;
        }
        if (System.currentTimeMillis() >= item.deadline) {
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
        if (requested == Decision.ACCEPT_FOR_SESSION && !item.allowAcceptForSession) {
            return Decision.ACCEPT;
        }
        return requested;
    }

    private boolean canFallback(Pending item, Decision decision) {
        if (item.resolved || item.expired || item.cancelled) {
            return false;
        }
        if (decision != null && !decision.isAllow()) {
            return false;
        }
        return generation.get() == item.generation
                && env.active()
                && env.ownsSession(item.channelId)
                && System.currentTimeMillis() < item.deadline;
    }

    private void deliver(String dedupeKey, Pending item, Decision requested) {
        ReplyResult reply = ReplyResult.retryableFailure("Approval response failed");
        Decision sentDecision = Decision.DECLINE;
        try {
            if (item.resolved) {
                reply = ReplyResult.deliveredOk();
            } else {
                JsonObject event = item.event;
                sentDecision = effectiveDecision(item, requested);
                reply = env.respond(event, item.root, sentDecision);
                if (reply == null) {
                    reply = ReplyResult.retryableFailure("No acknowledgement from Codex bridge");
                }
                if (!reply.delivered() && reply.staleTokenBeforeDispatch()
                        && !reply.deliveryUnconfirmed() && !reply.retired()) {
                    JsonObject replay = item.event;
                    if (!item.resolved && !FilePreview.text(replay, "dialogToken")
                            .equals(FilePreview.text(event, "dialogToken"))) {
                        // Verified pre-dispatch stale token: re-validate and resend with the fresh token.
                        sentDecision = effectiveDecision(item, requested);
                        reply = env.respond(replay, item.root, sentDecision);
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
            pending.remove(dedupeKey, item);
            if (reply.delivered() || item.resolved) {
                remember(dedupeKey);
            } else if (reply.deliveryUnconfirmed()) {
                // The first submission may still take effect; close the prompt and inform the user.
                remember(dedupeKey);
                if (env.active()) {
                    env.notifyOutcome(OutcomeNotice.DELIVERY_UNCONFIRMED, reply.message());
                }
            } else if (reply.retired() || !reply.retryable()) {
                // Non-retryable or already retired on the daemon/bridge: close without reopening.
                remember(dedupeKey);
            } else if (!sentDecision.isAllow()) {
                // Never reopen an approval dialog after a failed decline (reject, timeout, or cancel).
                remember(dedupeKey);
                if (env.active() && env.ownsSession(item.channelId)) {
                    env.notifyOutcome(OutcomeNotice.DECLINE_FAILED, reply.message());
                }
            } else if (canFallback(item, sentDecision)) {
                // Retryable failure on an active, unexpired allow: delegate to the webview card with original deadline.
                rememberDelegated(dedupeKey);
                env.fallback(eventJsonWithDeadline(item.event, item.deadline));
            } else {
                // Session changed, generation advanced, or deadline passed: keep closed.
                remember(dedupeKey);
            }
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
        pending.forEach((dedupeKey, item) -> {
            item.cancelled = true;
            end(dedupeKey, item, Decision.DECLINE, true, false);
        });
    }

    private void remember(String dedupeKey) {
        synchronized (completed) {
            completed.add(dedupeKey);
            if (completed.size() > MAX_REMEMBERED_KEYS) {
                completed.remove(completed.iterator().next());
            }
        }
    }

    private void rememberDelegated(String dedupeKey) {
        synchronized (delegatedToWebview) {
            delegatedToWebview.add(dedupeKey);
            if (delegatedToWebview.size() > MAX_REMEMBERED_KEYS) {
                delegatedToWebview.remove(delegatedToWebview.iterator().next());
            }
        }
    }

    private boolean forgetDelegated(String dedupeKey) {
        synchronized (delegatedToWebview) {
            return delegatedToWebview.remove(dedupeKey);
        }
    }

    private boolean forgetDelegatedByInteractionKey(String interactionKey) {
        String prefix = interactionKey + "\u0000";
        synchronized (delegatedToWebview) {
            return delegatedToWebview.removeIf(entry -> entry.equals(interactionKey) || entry.startsWith(prefix));
        }
    }
}
