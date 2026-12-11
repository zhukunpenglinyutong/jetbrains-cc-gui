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
        Window show(FilePreview file, int position, int total, Consumer<Boolean> answer);
        boolean respond(JsonObject event, Path root, boolean accepted);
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
        final Path root;
        final long deadline;
        final long generation;
        List<FilePreview> files = List.of();
        Window window;
        Timer timer;
        boolean ended;
        volatile boolean resolved;
        int index;

        Pending(JsonObject event, String rawJson, Path root, long deadline, long generation) {
            this.event = event;
            this.rawJson = rawJson;
            this.root = root;
            this.deadline = deadline;
            this.generation = generation;
        }
    }

    ReviewQueue(Environment env) {
        this.env = env;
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
        String kind = FilePreview.text(event, "kind");
        if ("interactionResolved".equals(kind)
                || (event.has("resolved") && event.get("resolved").isJsonPrimitive()
                && event.get("resolved").getAsBoolean())) {
            forgetDelegated(key);
            Pending old = pending.get(key);
            if (old != null) {
                old.resolved = true;
                end(key, old, false, false, true);
            }
            remember(key);
            return false;
        }
        if (!"interactionRequested".equals(kind) || !event.has("payload") || !event.get("payload").isJsonObject()) {
            return false;
        }
        JsonObject payload = event.getAsJsonObject("payload");
        if (!"item/fileChange/requestApproval".equals(FilePreview.text(payload, "method"))) {
            return false;
        }
        synchronized (delegatedToWebview) {
            if (delegatedToWebview.contains(key)) {
                return false;
            }
        }
        synchronized (completed) {
            if (completed.contains(key)) {
                return true;
            }
        }
        Pending existing = pending.get(key);
        if (existing != null) {
            // A renderer reload may replace the token even after a decision was queued.
            existing.event = event;
            existing.rawJson = json;
            return true;
        }
        Path root = env.root();
        if (root == null) {
            rememberDelegated(key);
            return false;
        }
        JsonObject params = payload.has("params") && payload.get("params").isJsonObject()
                ? payload.getAsJsonObject("params") : null;
        long deadline = System.currentTimeMillis() + env.timeoutMillis();
        if (params != null && params.has("deadlineAt") && !params.get("deadlineAt").isJsonNull()) {
            deadline = Math.min(deadline, params.get("deadlineAt").getAsLong());
        }
        Pending item = new Pending(event, json, root, deadline, generation.get());
        if (pending.putIfAbsent(key, item) != null) {
            return handle(json);
        }
        env.execute(() -> prepare(key, item));
        return true;
    }

    private void prepare(String key, Pending item) {
        try {
            synchronized (item) {
                if (item.ended) {
                    return;
                }
                item.timer = env.schedule(() -> end(key, item, false, true, false),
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
            if (params.has("availableDecisions") && params.get("availableDecisions").isJsonArray()) {
                boolean accepts = false;
                for (JsonElement value : params.getAsJsonArray("availableDecisions")) {
                    accepts |= value.isJsonPrimitive() && "accept".equals(value.getAsString());
                }
                if (!accepts) {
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
            }
            show(key, item, 0);
        } catch (Exception error) {
            env.failure(error);
            fallbackToWebview(key, item);
        }
    }

    private void show(String key, Pending item, int index) {
        env.ui(() -> {
            synchronized (item) {
                if (item.ended) {
                    return;
                }
                if (!env.active() || System.currentTimeMillis() >= item.deadline) {
                    end(key, item, false, true, false);
                    return;
                }
                if (index == item.files.size()) {
                    end(key, item, true, true, false);
                    return;
                }
                item.index = index;
                try {
                    item.window = env.show(item.files.get(index), index + 1, item.files.size(), accepted -> {
                        synchronized (item) {
                            if (item.ended || item.index != index) {
                                return;
                            }
                            item.index++;
                            item.window = null;
                        }
                        if (!Boolean.TRUE.equals(accepted)) {
                            end(key, item, false, true, false);
                        } else {
                            show(key, item, index + 1);
                        }
                    });
                } catch (Exception error) {
                    env.failure(error);
                    fallbackToWebview(key, item);
                }
            }
        });
    }

    private void fallbackToWebview(String key, Pending item) {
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
        pending.remove(key, item);
        if (item.resolved) {
            remember(key);
            return;
        }
        rememberDelegated(key);
        if (env.active()) {
            env.fallback(item.rawJson);
        }
    }

    private void end(String key, Pending item, boolean accepted, boolean respond, boolean markCompleted) {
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
            env.execute(() -> deliver(key, item, accepted));
        } else {
            if (markCompleted) {
                remember(key);
            }
            pending.remove(key, item);
        }
    }

    private void deliver(String key, Pending item, boolean accepted) {
        boolean delivered = false;
        try {
            boolean valid = accepted && env.active() && !item.files.isEmpty()
                    && item.files.stream().allMatch(env::unchanged);
            JsonObject event = item.event;
            if (item.resolved) {
                delivered = true;
            } else if (env.respond(event, item.root,
                    valid && generation.get() == item.generation && System.currentTimeMillis() < item.deadline)) {
                delivered = true;
            } else {
                JsonObject replay = item.event;
                if (!item.resolved && !FilePreview.text(replay, "dialogToken")
                        .equals(FilePreview.text(event, "dialogToken"))) {
                    delivered = env.respond(replay, item.root, false);
                }
            }
        } catch (RuntimeException error) {
            env.failure(error);
        } finally {
            if (delivered || item.resolved) {
                remember(key);
            }
            pending.remove(key, item);
        }
    }

    void cancelAll() {
        generation.incrementAndGet();
        pending.forEach((key, item) -> end(key, item, false, true, false));
    }

    private void remember(String key) {
        synchronized (completed) {
            completed.add(key);
            if (completed.size() > MAX_REMEMBERED_KEYS) {
                completed.remove(completed.iterator().next());
            }
        }
    }

    private void rememberDelegated(String key) {
        synchronized (delegatedToWebview) {
            delegatedToWebview.add(key);
            if (delegatedToWebview.size() > MAX_REMEMBERED_KEYS) {
                delegatedToWebview.remove(delegatedToWebview.iterator().next());
            }
        }
    }

    private void forgetDelegated(String key) {
        synchronized (delegatedToWebview) {
            delegatedToWebview.remove(key);
        }
    }
}
