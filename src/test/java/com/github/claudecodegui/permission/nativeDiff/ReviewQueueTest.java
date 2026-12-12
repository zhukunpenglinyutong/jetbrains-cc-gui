package com.github.claudecodegui.permission.nativeDiff;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;
import java.util.function.Consumer;
import java.util.function.Function;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

public class ReviewQueueTest {
    private Path root;

    @Before
    public void setUp() throws IOException {
        root = Files.createTempDirectory("ccgui-review-queue-test-");
    }

    @After
    public void tearDown() throws IOException {
        if (root != null && Files.exists(root)) {
            try (var stream = Files.walk(root)) {
                stream.sorted((a, b) -> b.compareTo(a)).forEach(path -> {
                    try {
                        Files.deleteIfExists(path);
                    } catch (IOException ignored) {
                        // best effort cleanup
                    }
                });
            }
        }
    }

    private static final class FakeEnv implements ReviewQueue.Environment {
        final Path root;
        final ArrayDeque<Runnable> work = new ArrayDeque<>();
        final List<Consumer<ReviewQueue.Decision>> buttons = new ArrayList<>();
        final List<String> progressLabels = new ArrayList<>();
        final List<Boolean> sessionButtonVisible = new ArrayList<>();
        final List<Long> deadlines = new ArrayList<>();
        final List<ReviewQueue.Decision> responses = new ArrayList<>();
        final List<String> tokens = new ArrayList<>();
        final List<String> fallbacks = new ArrayList<>();
        Runnable timeout;
        boolean active = true;
        boolean unchangedOverride = true;
        boolean respondResult = true;
        Function<JsonObject, Boolean> respondHandler;
        int closed;
        int failures;

        FakeEnv(Path root) {
            this.root = root;
        }

        @Override
        public Path root() {
            return root;
        }

        @Override
        public boolean active() {
            return active;
        }

        @Override
        public boolean unchanged(FilePreview file) {
            return unchangedOverride && file.unchanged();
        }

        @Override
        public long timeoutMillis() {
            return 180_000L;
        }

        @Override
        public void execute(Runnable task) {
            work.add(task);
        }

        @Override
        public void ui(Runnable task) {
            task.run();
        }

        @Override
        public ReviewQueue.Timer schedule(Runnable task, long delay) {
            timeout = task;
            return () -> {
            };
        }

        @Override
        public ReviewQueue.Window show(
                FilePreview file,
                int position,
                int total,
                boolean allowAcceptForSession,
                long deadlineMillis,
                Consumer<ReviewQueue.Decision> answer
        ) {
            assertTrue("Preview changed the source", file.unchanged());
            progressLabels.add(position + "/" + total);
            sessionButtonVisible.add(allowAcceptForSession);
            deadlines.add(deadlineMillis);
            buttons.add(answer);
            return () -> closed++;
        }

        @Override
        public boolean respond(JsonObject event, Path requestRoot, ReviewQueue.Decision decision) {
            responses.add(decision);
            tokens.add(FilePreview.text(event, "dialogToken"));
            assertEquals("Reply lost the original working directory", this.root, requestRoot);
            if (respondHandler != null) {
                return Boolean.TRUE.equals(respondHandler.apply(event));
            }
            return respondResult;
        }

        @Override
        public void fallback(String rawEventJson) {
            fallbacks.add(rawEventJson);
        }

        @Override
        public void failure(Exception error) {
            failures++;
        }

        void drain() {
            while (!work.isEmpty()) {
                work.remove().run();
            }
        }
    }

    private static JsonObject request(String key, long deliverySequence, JsonArray changes) {
        JsonObject event = new JsonObject();
        event.addProperty("kind", "interactionRequested");
        event.addProperty("interactionKey", key);
        event.addProperty("dialogToken", "first-token");
        event.addProperty("deliverySequence", deliverySequence);
        JsonObject payload = new JsonObject();
        JsonObject params = new JsonObject();
        payload.addProperty("method", "item/fileChange/requestApproval");
        params.add("proposedChanges", changes);
        payload.add("params", params);
        event.add("payload", payload);
        return event;
    }

    private static JsonObject request(String key, JsonArray changes) {
        return request(key, 1L, changes);
    }

    private static JsonObject request(String key, long deliverySequence, int count) {
        JsonArray changes = new JsonArray();
        for (int i = 0; i < count; i++) {
            changes.add(FilePreviewTest.change("new-" + i, "add", "body\n"));
        }
        return request(key, deliverySequence, changes);
    }

    private static JsonObject request(String key, int count) {
        return request(key, 1L, count);
    }

    @Test
    public void acceptsMultiFileBatchOnlyAfterEveryFileAndReportsProgress() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("batch", 1L, 2);
        assertTrue(queue.handle(event.toString()));
        env.drain();

        assertEquals(List.of("1/2"), env.progressLabels);
        assertEquals(List.of(true), env.sessionButtonVisible);
        assertTrue(env.deadlines.get(0) > System.currentTimeMillis());

        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        assertTrue(env.responses.isEmpty());
        assertEquals(2, env.buttons.size());
        assertEquals(List.of("1/2", "2/2"), env.progressLabels);
        assertFalse(Files.exists(root.resolve("new-0")));
        assertFalse(Files.exists(root.resolve("new-1")));

        event.addProperty("dialogToken", "reloaded-token");
        assertTrue(queue.handle(event.toString()));
        assertEquals(2, env.buttons.size());

        env.buttons.get(1).accept(ReviewQueue.Decision.ACCEPT);
        event.addProperty("dialogToken", "replayed-after-click");
        assertTrue(queue.handle(event.toString()));
        env.drain();

        assertEquals(List.of(ReviewQueue.Decision.ACCEPT), env.responses);
        assertEquals(List.of("replayed-after-click"), env.tokens);
        assertTrue(queue.handle(event.toString()));
        assertEquals(2, env.buttons.size());
    }

    @Test
    public void reusedInteractionKeyWithNewDeliverySequenceOpensNewDialog() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);

        JsonObject first = request("reused-key", 5L, 1);
        assertTrue(queue.handle(first.toString()));
        env.drain();
        assertEquals(1, env.buttons.size());
        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        env.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT), env.responses);

        // Replaying the same sequence stays deduplicated
        first.addProperty("dialogToken", "stale-replay-seq-5");
        assertTrue(queue.handle(first.toString()));
        env.drain();
        assertEquals(1, env.buttons.size());

        // Same interactionKey after daemon restart carries a new deliverySequence and must open a new dialog
        JsonObject restarted = request("reused-key", 9L, 1);
        restarted.addProperty("dialogToken", "post-restart-token");
        assertTrue(queue.handle(restarted.toString()));
        env.drain();
        assertEquals(2, env.buttons.size());
        env.buttons.get(1).accept(ReviewQueue.Decision.ACCEPT);
        env.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT, ReviewQueue.Decision.ACCEPT), env.responses);
        assertEquals(List.of("first-token", "post-restart-token"), env.tokens);

        // Delegated fallback key is also scoped by deliverySequence
        JsonObject badOld = request("delegated-key", 11L, 0);
        assertTrue(queue.handle(badOld.toString()));
        env.drain();
        assertEquals(1, env.fallbacks.size());
        assertFalse(queue.handle(badOld.toString()));

        JsonObject validNew = request("delegated-key", 15L, 1);
        assertTrue(queue.handle(validNew.toString()));
        env.drain();
        assertEquals(3, env.buttons.size());
    }

    @Test
    public void allowsAcceptForSessionOnlyWhenPermittedByAvailableDecisions() {
        // 1. Omitted availableDecisions allows acceptForSession (matching webview)
        FakeEnv defaultEnv = new FakeEnv(root);
        ReviewQueue defaultQueue = new ReviewQueue(defaultEnv);
        assertTrue(defaultQueue.handle(request("session-default", 1L, 2).toString()));
        defaultEnv.drain();
        assertEquals(List.of(true), defaultEnv.sessionButtonVisible);
        defaultEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        assertTrue("Multi-file batch still previews remaining files", defaultEnv.responses.isEmpty());
        defaultEnv.buttons.get(1).accept(ReviewQueue.Decision.ACCEPT);
        defaultEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT_FOR_SESSION), defaultEnv.responses);

        // 2. Explicit availableDecisions including acceptForSession shows the button and sends acceptForSession
        FakeEnv explicitEnv = new FakeEnv(root);
        ReviewQueue explicitQueue = new ReviewQueue(explicitEnv);
        JsonObject explicitEvent = request("session-explicit", 2L, 1);
        JsonArray explicitDecisions = new JsonArray();
        explicitDecisions.add("accept");
        explicitDecisions.add("acceptForSession");
        explicitDecisions.add("decline");
        explicitEvent.getAsJsonObject("payload").getAsJsonObject("params")
                .add("availableDecisions", explicitDecisions);
        assertTrue(explicitQueue.handle(explicitEvent.toString()));
        explicitEnv.drain();
        assertEquals(List.of(true), explicitEnv.sessionButtonVisible);
        explicitEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        explicitEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT_FOR_SESSION), explicitEnv.responses);

        // 3. Explicit availableDecisions without acceptForSession hides the third button
        FakeEnv restrictedEnv = new FakeEnv(root);
        ReviewQueue restrictedQueue = new ReviewQueue(restrictedEnv);
        JsonObject restrictedEvent = request("session-restricted", 3L, 1);
        JsonArray restrictedDecisions = new JsonArray();
        restrictedDecisions.add("accept");
        restrictedDecisions.add("decline");
        restrictedEvent.getAsJsonObject("payload").getAsJsonObject("params")
                .add("availableDecisions", restrictedDecisions);
        assertTrue(restrictedQueue.handle(restrictedEvent.toString()));
        restrictedEnv.drain();
        assertEquals(List.of(false), restrictedEnv.sessionButtonVisible);
        restrictedEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        restrictedEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT), restrictedEnv.responses);

        // 4. Deny-only availableDecisions falls back to webview instead of declining
        FakeEnv denyOnlyEnv = new FakeEnv(root);
        ReviewQueue denyOnlyQueue = new ReviewQueue(denyOnlyEnv);
        JsonObject denyOnlyEvent = request("deny-only", 4L, 1);
        JsonArray denyOnlyDecisions = new JsonArray();
        denyOnlyDecisions.add("decline");
        denyOnlyEvent.getAsJsonObject("payload").getAsJsonObject("params")
                .add("availableDecisions", denyOnlyDecisions);
        assertTrue(denyOnlyQueue.handle(denyOnlyEvent.toString()));
        denyOnlyEnv.drain();
        assertTrue(denyOnlyEnv.responses.isEmpty());
        assertEquals(1, denyOnlyEnv.fallbacks.size());
    }

    @Test
    public void rejectsWholeBatchWhenAnyFileIsDeclined() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        queue.handle(request("reject-second", 1L, 2).toString());
        env.drain();

        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        assertTrue(env.responses.isEmpty());
        env.buttons.get(1).accept(ReviewQueue.Decision.DECLINE);
        env.drain();

        assertEquals(List.of(ReviewQueue.Decision.DECLINE), env.responses);
        assertFalse(Files.exists(root.resolve("new-0")));
        assertFalse(Files.exists(root.resolve("new-1")));
    }

    @Test
    public void declinesWhenTargetFileChangesBeforeAccept() throws IOException {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        queue.handle(request("stale", 1L, 1).toString());
        env.drain();

        Files.writeString(root.resolve("new-0"), "external");
        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        env.drain();

        assertEquals(List.of(ReviewQueue.Decision.DECLINE), env.responses);
    }

    @Test
    public void declinesQueuedAcceptOnCancelAll() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        queue.handle(request("cancel", 1L, 1).toString());
        env.drain();

        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        queue.cancelAll();
        env.drain();

        assertEquals(List.of(ReviewQueue.Decision.DECLINE), env.responses);
    }

    @Test
    public void closesDialogWithoutRespondingWhenAlreadyResolved() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("resolved", 5L, 1);
        queue.handle(event.toString());
        env.drain();

        event.addProperty("kind", "interactionResolved");
        assertFalse(queue.handle(event.toString()));
        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        env.drain();

        assertTrue(env.responses.isEmpty());
        assertEquals(1, env.closed);
    }

    @Test
    public void declinesWhenTimeoutFiresBeforeAccept() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        queue.handle(request("timeout", 1L, 1).toString());
        env.drain();

        env.timeout.run();
        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        env.drain();

        assertEquals(List.of(ReviewQueue.Decision.DECLINE), env.responses);
        assertEquals(1, env.closed);
    }

    @Test
    public void ignoresNonFileChangeApprovals() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject command = request("command", 1L, 1);
        command.getAsJsonObject("payload").addProperty("method", "item/commandExecution/requestApproval");
        assertFalse(queue.handle(command.toString()));
    }

    @Test
    public void fallsBackToWebviewInsteadOfDecliningWhenPreviewCannotBeBuilt() throws IOException {
        Files.writeString(root.resolve("existing.txt"), "old\n");
        Files.write(root.resolve("gbk.txt"), new byte[]{(byte) 0xB0, (byte) 0xA1, '\n'});

        JsonObject renameChange = FilePreviewTest.change("existing.txt", "update", "@@ -1 +1 @@\n-old\n+new\n");
        JsonObject renameKind = new JsonObject();
        renameKind.addProperty("type", "update");
        renameKind.addProperty("move_path", "moved.txt");
        renameChange.add("kind", renameKind);

        JsonObject outsideChange = FilePreviewTest.change("../outside.txt", "add", "body\n");
        JsonObject gbkChange = FilePreviewTest.change("gbk.txt", "update", "@@ -1 +1 @@\n-a\n+b\n");

        JsonArray[] cases = {
            arrayOf(renameChange),
            arrayOf(outsideChange),
            arrayOf(gbkChange),
            new JsonArray()
        };

        for (int i = 0; i < cases.length; i++) {
            FakeEnv env = new FakeEnv(root);
            ReviewQueue queue = new ReviewQueue(env);
            JsonObject event = request("fallback-" + i, i + 1L, cases[i]);
            String raw = event.toString();

            assertTrue(queue.handle(raw));
            env.drain();

            assertTrue("Must not auto-decline when preview cannot be built", env.responses.isEmpty());
            assertEquals(1, env.failures);
            assertEquals(List.of(raw), env.fallbacks);

            event.addProperty("dialogToken", "replayed-token");
            assertFalse("Replayed fallback key should pass straight to webview", queue.handle(event.toString()));
        }

        FakeEnv unsavedEnv = new FakeEnv(root);
        unsavedEnv.unchangedOverride = false;
        ReviewQueue unsavedQueue = new ReviewQueue(unsavedEnv);
        JsonObject unsavedEvent = request("fallback-unsaved", 10L, 1);
        assertTrue(unsavedQueue.handle(unsavedEvent.toString()));
        unsavedEnv.drain();
        assertTrue(unsavedEnv.responses.isEmpty());
        assertEquals(1, unsavedEnv.fallbacks.size());
        assertFalse(unsavedQueue.handle(unsavedEvent.toString()));
    }

    @Test
    public void reloadDuringInFlightReplyResendsOriginalDecisionWithFreshToken() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("inflight-reload", 7L, 1);

        env.respondHandler = current -> {
            String token = FilePreview.text(current, "dialogToken");
            if ("first-token".equals(token)) {
                JsonObject replayed = event.deepCopy();
                replayed.addProperty("dialogToken", "fresh-token");
                queue.handle(replayed.toString());
                return false;
            }
            return "fresh-token".equals(token);
        };

        assertTrue(queue.handle(event.toString()));
        env.drain();
        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        env.drain();

        assertEquals(List.of("first-token", "fresh-token"), env.tokens);
        assertEquals(
                List.of(ReviewQueue.Decision.ACCEPT_FOR_SESSION, ReviewQueue.Decision.ACCEPT_FOR_SESSION),
                env.responses);
        assertTrue(env.fallbacks.isEmpty());
    }

    @Test
    public void failedReplyFallsBackToWebviewImmediatelyAndNeverSwallowsReplay() {
        FakeEnv env = new FakeEnv(root);
        env.respondResult = false;
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("retry-fallback", 3L, 1);

        assertTrue(queue.handle(event.toString()));
        env.drain();
        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        env.drain();

        assertEquals(List.of(ReviewQueue.Decision.ACCEPT), env.responses);
        assertEquals(1, env.fallbacks.size());
        // Replay for the same sequence passes straight to the webview card instead of being swallowed
        event.addProperty("dialogToken", "retry-token");
        assertFalse(queue.handle(event.toString()));

        // When inactive during a failed reply, it does not mark completed so a later replay can reopen
        FakeEnv inactiveEnv = new FakeEnv(root);
        inactiveEnv.respondHandler = current -> {
            inactiveEnv.active = false;
            return false;
        };
        ReviewQueue inactiveQueue = new ReviewQueue(inactiveEnv);
        JsonObject inactiveEvent = request("retry-inactive", 4L, 1);
        assertTrue(inactiveQueue.handle(inactiveEvent.toString()));
        inactiveEnv.drain();
        inactiveEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        inactiveEnv.drain();
        assertTrue(inactiveEnv.fallbacks.isEmpty());

        inactiveEnv.active = true;
        inactiveEnv.respondHandler = null;
        inactiveEnv.respondResult = true;
        inactiveEvent.addProperty("dialogToken", "recovered-token");
        assertTrue(inactiveQueue.handle(inactiveEvent.toString()));
        inactiveEnv.drain();
        assertEquals(2, inactiveEnv.buttons.size());
        inactiveEnv.buttons.get(1).accept(ReviewQueue.Decision.ACCEPT);
        inactiveEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT, ReviewQueue.Decision.ACCEPT), inactiveEnv.responses);
    }

    @Test
    public void formatsCountdownRemainingTime() {
        assertEquals("5:00", ReviewDialog.formatRemaining(300_000L));
        assertEquals("1:02", ReviewDialog.formatRemaining(61_001L));
        assertEquals("0:01", ReviewDialog.formatRemaining(500L));
        assertEquals("0:00", ReviewDialog.formatRemaining(0L));
        assertEquals("0:00", ReviewDialog.formatRemaining(-5_000L));
    }

    @Test
    public void nativeDiffBundleKeysExistInAllLocales() throws IOException {
        List<String> bundles = List.of(
                "messages/ClaudeCodeGuiBundle.properties",
                "messages/ClaudeCodeGuiBundle_en.properties",
                "messages/ClaudeCodeGuiBundle_es.properties",
                "messages/ClaudeCodeGuiBundle_fr.properties",
                "messages/ClaudeCodeGuiBundle_hi.properties",
                "messages/ClaudeCodeGuiBundle_ja.properties",
                "messages/ClaudeCodeGuiBundle_ru.properties",
                "messages/ClaudeCodeGuiBundle_zh.properties",
                "messages/ClaudeCodeGuiBundle_zh_TW.properties"
        );
        List<String> keys = List.of(
                "codex.nativeDiff.title",
                "codex.nativeDiff.titleWithProgress",
                "codex.nativeDiff.accept",
                "codex.nativeDiff.acceptForSession",
                "codex.nativeDiff.reject",
                "codex.nativeDiff.before",
                "codex.nativeDiff.after",
                "codex.nativeDiff.remainingTime"
        );
        for (String resource : bundles) {
            Properties props = new Properties();
            try (InputStream stream = getClass().getClassLoader().getResourceAsStream(resource)) {
                assertNotNull("Missing bundle resource: " + resource, stream);
                props.load(new InputStreamReader(stream, StandardCharsets.UTF_8));
            }
            for (String key : keys) {
                String value = props.getProperty(key);
                assertNotNull("Missing key " + key + " in " + resource, value);
                assertFalse("Blank key " + key + " in " + resource, value.isBlank());
            }
        }
    }

    private static JsonArray arrayOf(JsonObject change) {
        JsonArray array = new JsonArray();
        array.add(change);
        return array;
    }
}
