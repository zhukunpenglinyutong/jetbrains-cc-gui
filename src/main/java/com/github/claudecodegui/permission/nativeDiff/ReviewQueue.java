package com.github.claudecodegui.permission.nativeDiff;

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

/** A batch receives one native accept only after every file is accepted. */
final class ReviewQueue {
    private static final int MAX_REMEMBERED_KEYS = 256;
    private static final String FILE_CHANGE_APPROVAL_METHOD = "item/fileChange/requestApproval";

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

    interface Window {
        void close();
    }

    interface Timer {
        void cancel();
    }

    interface Environment {
        Path root();
        boolean active();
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
        boolean respond(JsonObject event, Path root, Decision decision);
        void fallback(String rawEventJson);
        void failure(Exception error);
    }

    private final Environment env;
    private final Map<String, Pending> pending = new ConcurrentHashMap<>();
    private final Set<String> completed = new LinkedHashSet<>();
    private final Set<String> delegatedToWebview = new LinkedHashSet<>();
    private final AtomicLong generation = new AtomicLong();

    private static final class Pending {
        volatile JsonObject event;
        volatile String rawJson;
        final String interactionKey;
        final String dedupeKey;
        final Path root;
        final long deadline;
        final long generation;
        List<FilePreview> files = List.of();
        boolean allowAcceptForSession = true;
        boolean acceptForSession;
        Window window;
        Timer timer;
        boolean ended;
        volatile boolean resolved;
        int index;

        Pending(
                JsonObject event,
                String rawJson,
                String interactionKey,
                String dedupeKey,
                Path root,
                long deadline,
                long generation
        ) {
            this.event = event;
            this.rawJson = rawJson;
            this.interactionKey = interactionKey;
            this.dedupeKey = dedupeKey;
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
            existing.rawJson = json;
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
        Pending item = new Pending(event, json, key, dedupeKey, root, deadline, generation.get());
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
                item.timer = env.schedule(() -> end(dedupeKey, item, Decision.DECLINE, true, false),
                        Math.max(1L, item.deadline - System.currentTimeMillis()));
            }
            JsonObject payload = item.event.getAsJsonObject("payload");
            JsonObject params = payload != null && payload.has("params") && payload.get("params").isJsonObject()
                    ? payload.getAsJsonObject("params") : null;
            if (params == null || !params.has("proposedChanges")
                    || !params.get("proposedChanges").isJsonArray()
                    || params.getAsJsonArray("proposedChanges").isEmpty()) {
                throw new IllegalArgumentException("Missing file change preview payload");
            }
            boolean allowAccept = true;
            boolean allowAcceptForSession = true;
            if (params.has("availableDecisions") && params.get("availableDecisions").isJsonArray()) {
                allowAccept = false;
                allowAcceptForSession = false;
                for (JsonElement value : params.getAsJsonArray("availableDecisions")) {
                    if (!value.isJsonPrimitive()) {
                        continue;
                    }
                    String decisionName = value.getAsString();
                    if (Decision.ACCEPT.wireValue().equals(decisionName)) {
                        allowAccept = true;
                    } else if (Decision.ACCEPT_FOR_SESSION.wireValue().equals(decisionName)) {
                        allowAcceptForSession = true;
                    }
                }
                if (!allowAccept) {
                    throw new IllegalArgumentException("Approval request does not allow accept");
                }
            }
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

    private void show(String dedupeKey, Pending item, int index) {
        env.ui(() -> {
            synchronized (item) {
                if (item.ended) {
                    return;
                }
                if (!env.active() || System.currentTimeMillis() >= item.deadline) {
                    end(dedupeKey, item, Decision.DECLINE, true, false);
                    return;
                }
                if (index == item.files.size()) {
                    Decision finalDecision = item.acceptForSession && item.allowAcceptForSession
                            ? Decision.ACCEPT_FOR_SESSION
                            : Decision.ACCEPT;
                    end(dedupeKey, item, finalDecision, true, false);
                    return;
                }
                item.index = index;
                try {
                    item.window = env.show(
                            item.files.get(index),
                            index + 1,
                            item.files.size(),
                            item.allowAcceptForSession,
                            item.deadline,
                            decision -> {
                                synchronized (item) {
                                    if (item.ended || item.index != index) {
                                        return;
                                    }
                                    item.index++;
                                    item.window = null;
                                    if (decision == Decision.ACCEPT_FOR_SESSION && item.allowAcceptForSession) {
                                        item.acceptForSession = true;
                                    }
                                }
                                if (decision == null || !decision.isAllow()) {
                                    end(dedupeKey, item, Decision.DECLINE, true, false);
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
        rememberDelegated(dedupeKey);
        if (env.active()) {
            env.fallback(item.rawJson);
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
        boolean valid = env.active()
                && !item.files.isEmpty()
                && item.files.stream().allMatch(env::unchanged)
                && generation.get() == item.generation
                && System.currentTimeMillis() < item.deadline;
        if (!valid) {
            return Decision.DECLINE;
        }
        if (requested == Decision.ACCEPT_FOR_SESSION && !item.allowAcceptForSession) {
            return Decision.ACCEPT;
        }
        return requested;
    }

    private void deliver(String dedupeKey, Pending item, Decision requested) {
        boolean delivered = false;
        try {
            JsonObject event = item.event;
            if (item.resolved) {
                delivered = true;
            } else if (env.respond(event, item.root, effectiveDecision(item, requested))) {
                delivered = true;
            } else {
                JsonObject replay = item.event;
                if (!item.resolved && !FilePreview.text(replay, "dialogToken")
                        .equals(FilePreview.text(event, "dialogToken"))) {
                    // Re-validate and resend the user's decision with the updated token.
                    delivered = env.respond(replay, item.root, effectiveDecision(item, requested));
                }
            }
        } catch (RuntimeException error) {
            env.failure(error);
        } finally {
            pending.remove(dedupeKey, item);
            if (delivered || item.resolved) {
                remember(dedupeKey);
            } else if (env.active()) {
                // Fall back to the webview card right away so the user can retry without reloading.
                rememberDelegated(dedupeKey);
                env.fallback(item.rawJson);
            }
        }
    }

    void cancelAll() {
        generation.incrementAndGet();
        pending.forEach((dedupeKey, item) -> end(dedupeKey, item, Decision.DECLINE, true, false));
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
