package com.github.claudecodegui.permission.nativeDiff;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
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
        final List<ReviewQueue.OutcomeNotice> notices = new ArrayList<>();
        Runnable timeout;
        boolean active = true;
        boolean ownsSession = true;
        boolean unchangedOverride = true;
        ReviewQueue.ReplyResult replyResult = ReviewQueue.ReplyResult.deliveredOk();
        Function<JsonObject, ReviewQueue.ReplyResult> respondHandler;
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
        public boolean ownsSession(String channelId) {
            return ownsSession;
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
        public ReviewQueue.ReplyResult respond(JsonObject event, Path requestRoot, ReviewQueue.Decision decision) {
            responses.add(decision);
            tokens.add(FilePreview.text(event, "dialogToken"));
            assertEquals("Reply lost the original working directory", this.root, requestRoot);
            if (respondHandler != null) {
                return respondHandler.apply(event);
            }
            return replyResult;
        }

        @Override
        public void fallback(String rawEventJson) {
            fallbacks.add(rawEventJson);
        }

        @Override
        public void notifyOutcome(ReviewQueue.OutcomeNotice notice, String detail) {
            notices.add(notice);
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
        event.addProperty("channelId", "chat-1");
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

    private static JsonObject request(String key, long deliverySequence, int count) {
        JsonArray changes = new JsonArray();
        for (int i = 0; i < count; i++) {
            changes.add(FilePreviewTest.change("new-" + i, "add", "body\n"));
        }
        return request(key, deliverySequence, changes);
    }

    private static JsonObject ackError(String error, String code, Boolean retryable, Boolean deliveryUnconfirmed) {
        JsonObject ack = new JsonObject();
        ack.addProperty("error", error);
        if (code != null) {
            ack.addProperty("code", code);
        }
        if (retryable != null) {
            ack.addProperty("retryable", retryable);
        }
        if (deliveryUnconfirmed != null) {
            ack.addProperty("deliveryUnconfirmed", deliveryUnconfirmed);
        }
        return ack;
    }

    @Test
    public void acceptsMultiFileBatchOnlyAfterEveryFileAndAsksScopeOnceAtEnd() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("batch", 1L, 2);
        assertTrue(queue.handle(event.toString()));
        env.drain();

        // Intermediate dialog does not offer session scope
        assertEquals(List.of("1/2"), env.progressLabels);
        assertEquals(List.of(false), env.sessionButtonVisible);
        assertTrue(env.deadlines.get(0) > System.currentTimeMillis());

        // Even if an intermediate step returned ACCEPT_FOR_SESSION, only the final dialog chooses batch scope
        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        assertTrue(env.responses.isEmpty());
        assertEquals(2, env.buttons.size());
        assertEquals(List.of("1/2", "2/2"), env.progressLabels);
        assertEquals(List.of(false, true), env.sessionButtonVisible);
        assertFalse(Files.exists(root.resolve("new-0")));
        assertFalse(Files.exists(root.resolve("new-1")));

        event.addProperty("dialogToken", "reloaded-token");
        assertTrue(queue.handle(event.toString()));
        assertEquals(2, env.buttons.size());

        // Choosing single-batch ACCEPT on the final dialog sends ACCEPT (not ACCEPT_FOR_SESSION)
        env.buttons.get(1).accept(ReviewQueue.Decision.ACCEPT);
        event.addProperty("dialogToken", "replayed-after-click");
        assertTrue(queue.handle(event.toString()));
        env.drain();

        assertEquals(List.of(ReviewQueue.Decision.ACCEPT), env.responses);
        assertEquals(List.of("replayed-after-click"), env.tokens);
        assertTrue(queue.handle(event.toString()));
        assertEquals(2, env.buttons.size());

        // Choosing ACCEPT_FOR_SESSION on the final dialog authorizes the batch for the session
        FakeEnv sessionEnv = new FakeEnv(root);
        ReviewQueue sessionQueue = new ReviewQueue(sessionEnv);
        assertTrue(sessionQueue.handle(request("batch-session", 2L, 2).toString()));
        sessionEnv.drain();
        assertEquals(List.of(false), sessionEnv.sessionButtonVisible);
        sessionEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        assertEquals(List.of(false, true), sessionEnv.sessionButtonVisible);
        sessionEnv.buttons.get(1).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        sessionEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT_FOR_SESSION), sessionEnv.responses);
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

        first.addProperty("dialogToken", "stale-replay-seq-5");
        assertTrue(queue.handle(first.toString()));
        env.drain();
        assertEquals(1, env.buttons.size());

        JsonObject restarted = request("reused-key", 9L, 1);
        restarted.addProperty("dialogToken", "post-restart-token");
        assertTrue(queue.handle(restarted.toString()));
        env.drain();
        assertEquals(2, env.buttons.size());
        env.buttons.get(1).accept(ReviewQueue.Decision.ACCEPT);
        env.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT, ReviewQueue.Decision.ACCEPT), env.responses);
        assertEquals(List.of("first-token", "post-restart-token"), env.tokens);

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
    public void honorsBothAvailableDecisionsSpellingsAndExplicitCancel() {
        // 1. Omitted availableDecisions allows acceptForSession (single-file batch is final step)
        FakeEnv defaultEnv = new FakeEnv(root);
        ReviewQueue defaultQueue = new ReviewQueue(defaultEnv);
        assertTrue(defaultQueue.handle(request("session-default", 1L, 1).toString()));
        defaultEnv.drain();
        assertEquals(List.of(true), defaultEnv.sessionButtonVisible);
        defaultEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        defaultEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT_FOR_SESSION), defaultEnv.responses);

        // 2. snake_case available_decisions: ["decline"] delegates to webview instead of offering session approval
        FakeEnv snakeDeclineEnv = new FakeEnv(root);
        ReviewQueue snakeDeclineQueue = new ReviewQueue(snakeDeclineEnv);
        JsonObject snakeDeclineEvent = request("snake-decline", 2L, 1);
        JsonArray snakeDecline = new JsonArray();
        snakeDecline.add("decline");
        snakeDeclineEvent.getAsJsonObject("payload").getAsJsonObject("params")
                .add("available_decisions", snakeDecline);
        assertTrue(snakeDeclineQueue.handle(snakeDeclineEvent.toString()));
        snakeDeclineEnv.drain();
        assertTrue(snakeDeclineEnv.buttons.isEmpty());
        assertTrue(snakeDeclineEnv.responses.isEmpty());
        assertEquals(1, snakeDeclineEnv.fallbacks.size());

        // 3. snake_case available_decisions: ["accept", "decline"] hides acceptForSession
        FakeEnv snakeAcceptEnv = new FakeEnv(root);
        ReviewQueue snakeAcceptQueue = new ReviewQueue(snakeAcceptEnv);
        JsonObject snakeAcceptEvent = request("snake-accept", 3L, 1);
        JsonArray snakeAccept = new JsonArray();
        snakeAccept.add("accept");
        snakeAccept.add("decline");
        snakeAcceptEvent.getAsJsonObject("payload").getAsJsonObject("params")
                .add("available_decisions", snakeAccept);
        assertTrue(snakeAcceptQueue.handle(snakeAcceptEvent.toString()));
        snakeAcceptEnv.drain();
        assertEquals(List.of(false), snakeAcceptEnv.sessionButtonVisible);
        snakeAcceptEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        snakeAcceptEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT), snakeAcceptEnv.responses);

        // 4. Explicit cancel in either spelling delegates to webview to preserve the cancel action
        for (String field : List.of("availableDecisions", "available_decisions")) {
            FakeEnv cancelEnv = new FakeEnv(root);
            ReviewQueue cancelQueue = new ReviewQueue(cancelEnv);
            JsonObject cancelEvent = request("cancel-" + field, 4L, 1);
            JsonArray decisions = new JsonArray();
            decisions.add("accept");
            decisions.add("acceptForSession");
            decisions.add("decline");
            decisions.add("cancel");
            cancelEvent.getAsJsonObject("payload").getAsJsonObject("params").add(field, decisions);
            assertTrue(cancelQueue.handle(cancelEvent.toString()));
            cancelEnv.drain();
            assertTrue(cancelEnv.buttons.isEmpty());
            assertTrue(cancelEnv.responses.isEmpty());
            assertEquals(1, cancelEnv.fallbacks.size());
        }
    }

    @Test
    public void respectsNonRetryableAndUnconfirmedRepliesWithoutResubmittingOrFallback() {
        // 1. INTERACTION_NOT_PENDING retires the request with no retry and no fallback
        FakeEnv notPendingEnv = new FakeEnv(root);
        ReviewQueue notPendingQueue = new ReviewQueue(notPendingEnv);
        JsonObject notPendingEvent = request("retired-not-pending", 1L, 1);
        notPendingEnv.respondHandler = current -> {
            JsonObject rotated = notPendingEvent.deepCopy();
            rotated.addProperty("dialogToken", "rotated-token");
            notPendingQueue.handle(rotated.toString());
            return ReviewQueue.ReplyResult.fromAcknowledgement(
                    ackError("Interaction no longer pending", "INTERACTION_NOT_PENDING", false, null));
        };
        assertTrue(notPendingQueue.handle(notPendingEvent.toString()));
        notPendingEnv.drain();
        notPendingEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        notPendingEnv.drain();
        assertEquals(1, notPendingEnv.responses.size());
        assertTrue(notPendingEnv.fallbacks.isEmpty());
        assertTrue(notPendingEnv.notices.isEmpty());
        // Replay for the retired sequence stays closed
        assertTrue(notPendingQueue.handle(notPendingEvent.toString()));
        assertEquals(1, notPendingEnv.buttons.size());

        // 2. deliveryUnconfirmed + retryable=false NEVER resubmits even if token rotated, never falls back, and notifies user
        FakeEnv unconfirmedEnv = new FakeEnv(root);
        ReviewQueue unconfirmedQueue = new ReviewQueue(unconfirmedEnv);
        JsonObject unconfirmedEvent = request("unconfirmed-key", 2L, 1);
        unconfirmedEnv.respondHandler = current -> {
            JsonObject rotated = unconfirmedEvent.deepCopy();
            rotated.addProperty("dialogToken", "rotated-during-unconfirmed");
            unconfirmedQueue.handle(rotated.toString());
            return ReviewQueue.ReplyResult.fromAcknowledgement(
                    ackError("codex.respondInteraction timed out", "DELIVERY_UNCONFIRMED", false, true));
        };
        assertTrue(unconfirmedQueue.handle(unconfirmedEvent.toString()));
        unconfirmedEnv.drain();
        unconfirmedEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        unconfirmedEnv.drain();
        assertEquals("Unconfirmed reply must not be submitted twice", 1, unconfirmedEnv.responses.size());
        assertTrue("Unconfirmed reply must not reopen webview card", unconfirmedEnv.fallbacks.isEmpty());
        assertEquals(List.of(ReviewQueue.OutcomeNotice.DELIVERY_UNCONFIRMED), unconfirmedEnv.notices);
        assertTrue(unconfirmedQueue.handle(unconfirmedEvent.toString()));
        assertEquals(1, unconfirmedEnv.buttons.size());

        // 3. Verified stale-token rejection before dispatch retries once with the fresh token and preserves decision
        FakeEnv staleEnv = new FakeEnv(root);
        ReviewQueue staleQueue = new ReviewQueue(staleEnv);
        JsonObject staleEvent = request("stale-before-dispatch", 3L, 1);
        staleEnv.respondHandler = current -> {
            if ("first-token".equals(FilePreview.text(current, "dialogToken"))) {
                JsonObject refreshed = staleEvent.deepCopy();
                refreshed.addProperty("dialogToken", "fresh-token");
                staleQueue.handle(refreshed.toString());
                return ReviewQueue.ReplyResult.fromAcknowledgement(
                        ackError("Unknown or stale Codex interaction", null, false, null));
            }
            return ReviewQueue.ReplyResult.deliveredOk();
        };
        assertTrue(staleQueue.handle(staleEvent.toString()));
        staleEnv.drain();
        staleEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        staleEnv.drain();
        assertEquals(List.of("first-token", "fresh-token"), staleEnv.tokens);
        assertEquals(
                List.of(ReviewQueue.Decision.ACCEPT_FOR_SESSION, ReviewQueue.Decision.ACCEPT_FOR_SESSION),
                staleEnv.responses);
        assertTrue(staleEnv.fallbacks.isEmpty());
        assertTrue(staleEnv.notices.isEmpty());
    }

    @Test
    public void keepsExpiredCancelledAndSwitchedSessionPromptsClosedOnFailedDecline() {
        // 1. Timeout + failed decline: never falls back to webview, surfaces DECLINE_FAILED notice
        FakeEnv timeoutEnv = new FakeEnv(root);
        timeoutEnv.replyResult = ReviewQueue.ReplyResult.retryableFailure("daemon busy");
        ReviewQueue timeoutQueue = new ReviewQueue(timeoutEnv);
        JsonObject timeoutEvent = request("timeout-failed-decline", 1L, 1);
        assertTrue(timeoutQueue.handle(timeoutEvent.toString()));
        timeoutEnv.drain();
        timeoutEnv.timeout.run();
        timeoutEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.DECLINE), timeoutEnv.responses);
        assertTrue("Expired prompt must not reopen webview", timeoutEnv.fallbacks.isEmpty());
        assertEquals(List.of(ReviewQueue.OutcomeNotice.DECLINE_FAILED), timeoutEnv.notices);
        assertTrue(timeoutQueue.handle(timeoutEvent.toString()));
        assertEquals(1, timeoutEnv.buttons.size());

        // 2. cancelAll() + failed decline: never falls back even if project stays open
        FakeEnv cancelEnv = new FakeEnv(root);
        cancelEnv.replyResult = ReviewQueue.ReplyResult.retryableFailure("daemon busy");
        ReviewQueue cancelQueue = new ReviewQueue(cancelEnv);
        JsonObject cancelEvent = request("cancel-failed-decline", 2L, 1);
        assertTrue(cancelQueue.handle(cancelEvent.toString()));
        cancelEnv.drain();
        cancelQueue.cancelAll();
        cancelEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.DECLINE), cancelEnv.responses);
        assertTrue("Cancelled prompt must not reopen webview", cancelEnv.fallbacks.isEmpty());
        assertEquals(List.of(ReviewQueue.OutcomeNotice.DECLINE_FAILED), cancelEnv.notices);

        // 3. User reject + failed decline: surfaces notice without offering approval again
        FakeEnv rejectEnv = new FakeEnv(root);
        rejectEnv.replyResult = ReviewQueue.ReplyResult.retryableFailure("transient write error");
        ReviewQueue rejectQueue = new ReviewQueue(rejectEnv);
        assertTrue(rejectQueue.handle(request("reject-failed-decline", 3L, 1).toString()));
        rejectEnv.drain();
        rejectEnv.buttons.get(0).accept(ReviewQueue.Decision.DECLINE);
        rejectEnv.drain();
        assertEquals(List.of(ReviewQueue.Decision.DECLINE), rejectEnv.responses);
        assertTrue("Failed user rejection must not reopen approval card", rejectEnv.fallbacks.isEmpty());
        assertEquals(List.of(ReviewQueue.OutcomeNotice.DECLINE_FAILED), rejectEnv.notices);

        // 4. Chat switched away (ownsSession=false) before failed reply: never falls back into new chat
        FakeEnv switchedEnv = new FakeEnv(root);
        switchedEnv.respondHandler = current -> {
            switchedEnv.ownsSession = false;
            return ReviewQueue.ReplyResult.retryableFailure("channel moved");
        };
        ReviewQueue switchedQueue = new ReviewQueue(switchedEnv);
        assertTrue(switchedQueue.handle(request("switched-chat", 4L, 1).toString()));
        switchedEnv.drain();
        switchedEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        switchedEnv.drain();
        assertTrue("Switched chat must not receive fallback card", switchedEnv.fallbacks.isEmpty());
    }

    @Test
    public void retryableAllowFailureFallsBackWithOriginalDeadlinePreserved() {
        FakeEnv env = new FakeEnv(root);
        env.replyResult = ReviewQueue.ReplyResult.retryableFailure("transient error");
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("retryable-allow", 3L, 1);

        long before = System.currentTimeMillis();
        assertTrue(queue.handle(event.toString()));
        env.drain();
        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        env.drain();

        assertEquals(List.of(ReviewQueue.Decision.ACCEPT), env.responses);
        assertEquals(1, env.fallbacks.size());
        JsonObject fallbackEvent = JsonParser.parseString(env.fallbacks.get(0)).getAsJsonObject();
        JsonObject params = fallbackEvent.getAsJsonObject("payload").getAsJsonObject("params");
        assertTrue("Fallback event must preserve original deadlineAt", params.has("deadlineAt"));
        long deadlineAt = params.get("deadlineAt").getAsLong();
        assertTrue(deadlineAt >= before + 170_000L && deadlineAt <= System.currentTimeMillis() + 185_000L);

        event.addProperty("dialogToken", "retry-token");
        assertFalse(queue.handle(event.toString()));
    }

    @Test
    public void rejectsWholeBatchWhenAnyFileIsDeclined() {
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env);
        queue.handle(request("reject-second", 1L, 2).toString());
        env.drain();

        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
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
            assertEquals(1, env.fallbacks.size());
            JsonObject fallback = JsonParser.parseString(env.fallbacks.get(0)).getAsJsonObject();
            assertTrue(fallback.getAsJsonObject("payload").getAsJsonObject("params").has("deadlineAt"));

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
                "codex.nativeDiff.kind.add",
                "codex.nativeDiff.kind.update",
                "codex.nativeDiff.kind.delete",
                "codex.nativeDiff.accept",
                "codex.nativeDiff.acceptAll",
                "codex.nativeDiff.acceptForSession",
                "codex.nativeDiff.acceptAllForSession",
                "codex.nativeDiff.nextFile",
                "codex.nativeDiff.reject",
                "codex.nativeDiff.rejectBatch",
                "codex.nativeDiff.before",
                "codex.nativeDiff.beforeNew",
                "codex.nativeDiff.after",
                "codex.nativeDiff.afterDeleted",
                "codex.nativeDiff.remainingTime",
                "codex.nativeDiff.unconfirmed",
                "codex.nativeDiff.declineFailed"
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
