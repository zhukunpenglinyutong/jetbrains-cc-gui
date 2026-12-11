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
        final List<Consumer<Boolean>> buttons = new ArrayList<>();
        final List<String> progressLabels = new ArrayList<>();
        final List<Boolean> responses = new ArrayList<>();
        final List<String> tokens = new ArrayList<>();
        final List<String> fallbacks = new ArrayList<>();
        Runnable timeout;
        boolean active = true;
        boolean unchangedOverride = true;
        boolean respondResult = true;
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
        public ReviewQueue.Window show(FilePreview file, int position, int total, Consumer<Boolean> answer) {
            assertTrue("Preview changed the source", file.unchanged());
            progressLabels.add(position + "/" + total);
            buttons.add(answer);
            return () -> closed++;
        }

        @Override
        public boolean respond(JsonObject event, Path requestRoot, boolean accepted) {
            responses.add(accepted);
            tokens.add(FilePreview.text(event, "dialogToken"));
            assertEquals("Reply lost the original working directory", this.root, requestRoot);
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

    private static JsonObject request(String key, JsonArray changes) {
        JsonObject event = new JsonObject();
        event.addProperty("kind", "interactionRequested");
        event.addProperty("interactionKey", key);
        event.addProperty("dialogToken", "first-token");
        JsonObject payload = new JsonObject();
        JsonObject params = new JsonObject();
        payload.addProperty("method", "item/fileChange/requestApproval");
        params.add("proposedChanges", changes);
        payload.add("params", params);
        event.add("payload", payload);
        return event;
    }

    private static JsonObject request(String key, int count) {
        JsonArray changes = new JsonArray();
        for (int i = 0; i < count; i++) {
            changes.add(FilePreviewTest.change("new-" + i, "add", "body\n"));
        }
        return request(key, changes);
    }

    @Test
    public void acceptsMultiFileBatchOnlyAfterEveryFileAndReportsProgress() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("batch", 2);
        assertTrue(queue.handle(event.toString()));
        env.drain();

        assertEquals(List.of("1/2"), env.progressLabels);
        env.buttons.get(0).accept(true);
        assertTrue(env.responses.isEmpty());
        assertEquals(2, env.buttons.size());
        assertEquals(List.of("1/2", "2/2"), env.progressLabels);
        assertFalse(Files.exists(root.resolve("new-0")));
        assertFalse(Files.exists(root.resolve("new-1")));

        event.addProperty("dialogToken", "reloaded-token");
        assertTrue(queue.handle(event.toString()));
        assertEquals(2, env.buttons.size());

        env.buttons.get(1).accept(true);
        event.addProperty("dialogToken", "replayed-after-click");
        assertTrue(queue.handle(event.toString()));
        env.drain();

        assertEquals(List.of(true), env.responses);
        assertEquals(List.of("replayed-after-click"), env.tokens);
        assertTrue(queue.handle(event.toString()));
        assertEquals(2, env.buttons.size());
    }

    @Test
    public void rejectsWholeBatchWhenAnyFileIsDeclined() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        queue.handle(request("reject-second", 2).toString());
        env.drain();

        env.buttons.get(0).accept(true);
        assertTrue(env.responses.isEmpty());
        env.buttons.get(1).accept(false);
        env.drain();

        assertEquals(List.of(false), env.responses);
        assertFalse(Files.exists(root.resolve("new-0")));
        assertFalse(Files.exists(root.resolve("new-1")));
    }

    @Test
    public void declinesWhenTargetFileChangesBeforeAccept() throws IOException {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        queue.handle(request("stale", 1).toString());
        env.drain();

        Files.writeString(root.resolve("new-0"), "external");
        env.buttons.get(0).accept(true);
        env.drain();

        assertEquals(List.of(false), env.responses);
    }

    @Test
    public void declinesQueuedAcceptOnCancelAll() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        queue.handle(request("cancel", 1).toString());
        env.drain();

        env.buttons.get(0).accept(true);
        queue.cancelAll();
        env.drain();

        assertEquals(List.of(false), env.responses);
    }

    @Test
    public void closesDialogWithoutRespondingWhenAlreadyResolved() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("resolved", 1);
        queue.handle(event.toString());
        env.drain();

        event.addProperty("kind", "interactionResolved");
        assertFalse(queue.handle(event.toString()));
        env.buttons.get(0).accept(true);
        env.drain();

        assertTrue(env.responses.isEmpty());
        assertEquals(1, env.closed);
    }

    @Test
    public void declinesWhenTimeoutFiresBeforeAccept() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        queue.handle(request("timeout", 1).toString());
        env.drain();

        env.timeout.run();
        env.buttons.get(0).accept(true);
        env.drain();

        assertEquals(List.of(false), env.responses);
        assertEquals(1, env.closed);
    }

    @Test
    public void ignoresNonFileChangeApprovals() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject command = request("command", 1);
        command.getAsJsonObject("payload").addProperty("method", "item/commandExecution/requestApproval");
        assertFalse(queue.handle(command.toString()));
    }

    @Test
    public void fallsBackToWebviewInsteadOfDecliningWhenPreviewCannotBeBuilt() throws IOException {
        Files.writeString(root.resolve("existing.txt"), "old\n");
        Files.write(root.resolve("gbk.txt"), new byte[]{(byte) 0xB0, (byte) 0xA1, '\n'});

        // 1. Rename
        JsonObject renameChange = FilePreviewTest.change("existing.txt", "update", "@@ -1 +1 @@\n-old\n+new\n");
        JsonObject renameKind = new JsonObject();
        renameKind.addProperty("type", "update");
        renameKind.addProperty("move_path", "moved.txt");
        renameChange.add("kind", renameKind);

        // 2. Outside cwd
        JsonObject outsideChange = FilePreviewTest.change("../outside.txt", "add", "body\n");

        // 3. Non-UTF-8 file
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
            JsonObject event = request("fallback-" + i, cases[i]);
            String raw = event.toString();

            assertTrue(queue.handle(raw));
            env.drain();

            assertTrue("Must not auto-decline when preview cannot be built", env.responses.isEmpty());
            assertEquals(1, env.failures);
            assertEquals(List.of(raw), env.fallbacks);

            // Subsequent replay for the same delegated key passes directly to webview
            event.addProperty("dialogToken", "replayed-token");
            assertFalse("Replayed fallback key should pass straight to webview", queue.handle(event.toString()));
        }

        // 4. Unsaved editor document triggers fallback instead of decline
        FakeEnv unsavedEnv = new FakeEnv(root);
        unsavedEnv.unchangedOverride = false;
        ReviewQueue unsavedQueue = new ReviewQueue(unsavedEnv);
        JsonObject unsavedEvent = request("fallback-unsaved", 1);
        assertTrue(unsavedQueue.handle(unsavedEvent.toString()));
        unsavedEnv.drain();
        assertTrue(unsavedEnv.responses.isEmpty());
        assertEquals(1, unsavedEnv.fallbacks.size());
        assertFalse(unsavedQueue.handle(unsavedEvent.toString()));
    }

    @Test
    public void failedReplyDoesNotMarkCompletedSoReplayCanReopenDialog() {
        FakeEnv env = new FakeEnv(root);
        env.respondResult = false;
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("retry-me", 1);

        assertTrue(queue.handle(event.toString()));
        env.drain();
        assertEquals(1, env.buttons.size());

        env.buttons.get(0).accept(true);
        env.drain();
        assertEquals(List.of(true), env.responses);

        // Replay after a failed delivery must open the dialog again instead of swallowing it
        env.respondResult = true;
        event.addProperty("dialogToken", "retry-token");
        assertTrue(queue.handle(event.toString()));
        env.drain();
        assertEquals(2, env.buttons.size());

        env.buttons.get(1).accept(true);
        env.drain();
        assertEquals(List.of(true, true), env.responses);
        assertEquals(List.of("first-token", "retry-token"), env.tokens);

        // Once delivered, another replay is ignored
        event.addProperty("dialogToken", "after-success-token");
        assertTrue(queue.handle(event.toString()));
        env.drain();
        assertEquals(2, env.buttons.size());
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
                "codex.nativeDiff.reject",
                "codex.nativeDiff.before",
                "codex.nativeDiff.after"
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
