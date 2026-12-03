package com.github.claudecodegui.permission.nativeDiff;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

/** Drives the production coordinator, with test buttons instead of an IDE window. */
public final class ReviewQueueRegression {
    private static int checks;
    private static void check(boolean value, String message) {
        checks++;
        if (!value) throw new AssertionError(message);
    }
    static final class Fake implements ReviewQueue.Environment {
        final Path root;
        final ArrayDeque<Runnable> work = new ArrayDeque<>();
        final List<Consumer<Boolean>> buttons = new ArrayList<>();
        final List<Boolean> responses = new ArrayList<>();
        final List<String> tokens = new ArrayList<>();
        Runnable timeout;
        boolean active = true;
        int closed, failures;
        Fake(Path root) { this.root = root; }
        public Path root() { return root; }
        public boolean active() { return active; }
        public boolean unchanged(FilePreview file) { return file.unchanged(); }
        public long timeoutMillis() { return 180_000; }
        public void execute(Runnable task) { work.add(task); }
        public void ui(Runnable task) { task.run(); }
        public ReviewQueue.Timer schedule(Runnable task, long delay) { timeout = task; return () -> { }; }
        public ReviewQueue.Window show(FilePreview file, Consumer<Boolean> answer) {
            check(file.unchanged(), "Preview changed the source");
            buttons.add(answer);
            return () -> closed++;
        }
        public boolean respond(JsonObject event, Path root, boolean accepted) {
            responses.add(accepted);
            tokens.add(FilePreview.text(event, "dialogToken"));
            check(this.root.equals(root), "Reply lost the original working directory");
            return true;
        }
        public void failure(Exception error) { failures++; }
        void drain() { while (!work.isEmpty()) work.remove().run(); }
    }
    static JsonObject request(String key, JsonArray changes) {
        JsonObject event = new JsonObject();
        event.addProperty("kind", "interactionRequested");
        event.addProperty("interactionKey", key);
        event.addProperty("dialogToken", "first-token");
        JsonObject payload = new JsonObject(), params = new JsonObject();
        payload.addProperty("method", "item/fileChange/requestApproval");
        params.add("proposedChanges", changes);
        payload.add("params", params);
        event.add("payload", payload);
        return event;
    }
    private static JsonObject request(String key, int count) {
        JsonArray changes = new JsonArray();
        for (int i = 0; i < count; i++) changes.add(FilePreviewRegression.change("new-" + i, "add", "body\n"));
        return request(key, changes);
    }
    public static void main(String[] args) throws Exception {
        Path root = Files.createTempDirectory("ccgui-review-queue-");
        try {
            Fake env = new Fake(root);
            ReviewQueue queue = new ReviewQueue(env);
            JsonObject event = request("batch", 2);
            check(queue.handle(event.toString()), "Native approval not claimed");
            env.drain();
            env.buttons.get(0).accept(true);
            check(env.responses.isEmpty() && env.buttons.size() == 2, "First file prematurely authorized batch");
            check(!Files.exists(root.resolve("new-0")) && !Files.exists(root.resolve("new-1")), "Preview wrote files");
            event.addProperty("dialogToken", "reloaded-token");
            queue.handle(event.toString());
            check(env.buttons.size() == 2, "Replay created duplicate windows");
            env.buttons.get(1).accept(true);
            event.addProperty("dialogToken", "replayed-after-click");
            queue.handle(event.toString());
            env.drain();
            check(env.responses.equals(List.of(true)), "Whole batch not accepted");
            check(env.tokens.equals(List.of("replayed-after-click")), "Obsolete page token used");
            queue.handle(event.toString());
            check(env.buttons.size() == 2, "Completed request reopened");

            Fake rejected = new Fake(root);
            ReviewQueue rejectQueue = new ReviewQueue(rejected);
            rejectQueue.handle(request("reject-second", 2).toString());
            rejected.drain();
            rejected.buttons.get(0).accept(true);
            check(rejected.responses.isEmpty(), "First acceptance wrote a native decision");
            rejected.buttons.get(1).accept(false);
            rejected.drain();
            check(rejected.responses.equals(List.of(false)), "Second rejection did not reject whole batch");
            check(!Files.exists(root.resolve("new-0")) && !Files.exists(root.resolve("new-1")), "Rejected batch wrote files");

            Fake stale = new Fake(root);
            ReviewQueue staleQueue = new ReviewQueue(stale);
            staleQueue.handle(request("stale", 1).toString());
            stale.drain();
            Files.writeString(root.resolve("new-0"), "external");
            stale.buttons.get(0).accept(true);
            stale.drain();
            check(stale.responses.equals(List.of(false)), "Changed file authorized");
            Files.delete(root.resolve("new-0"));

            Fake cancelled = new Fake(root);
            ReviewQueue cancelQueue = new ReviewQueue(cancelled);
            cancelQueue.handle(request("cancel", 1).toString());
            cancelled.drain();
            cancelled.buttons.get(0).accept(true);
            cancelQueue.cancelAll();
            cancelled.drain();
            check(cancelled.responses.equals(List.of(false)), "Queued accept survived session switch");

            Fake resolved = new Fake(root);
            ReviewQueue resolvedQueue = new ReviewQueue(resolved);
            JsonObject resolvedEvent = request("resolved", 1);
            resolvedQueue.handle(resolvedEvent.toString());
            resolved.drain();
            resolvedEvent.addProperty("kind", "interactionResolved");
            resolvedQueue.handle(resolvedEvent.toString());
            resolved.buttons.get(0).accept(true);
            resolved.drain();
            check(resolved.responses.isEmpty() && resolved.closed == 1, "Resolved request answered again");

            Fake expired = new Fake(root);
            ReviewQueue expiredQueue = new ReviewQueue(expired);
            expiredQueue.handle(request("timeout", 1).toString());
            expired.drain();
            expired.timeout.run();
            expired.buttons.get(0).accept(true);
            expired.drain();
            check(expired.responses.equals(List.of(false)) && expired.closed == 1, "Late accept survived timeout");

            Fake invalid = new Fake(root);
            ReviewQueue invalidQueue = new ReviewQueue(invalid);
            invalidQueue.handle(request("missing", 0).toString());
            invalid.drain();
            check(invalid.responses.equals(List.of(false)) && invalid.failures == 1, "Missing preview allowed");
            JsonObject command = request("command", 1);
            command.getAsJsonObject("payload").addProperty("method", "item/commandExecution/requestApproval");
            check(!invalidQueue.handle(command.toString()), "Command approval intercepted");
        } finally {
            Files.deleteIfExists(root.resolve("new-0"));
            Files.delete(root);
        }
        System.out.println("ReviewQueue regression passed: " + checks + " checks");
    }
}
