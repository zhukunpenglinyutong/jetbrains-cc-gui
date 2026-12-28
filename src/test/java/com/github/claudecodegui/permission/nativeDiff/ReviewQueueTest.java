package com.github.claudecodegui.permission.nativeDiff;

import com.github.claudecodegui.provider.codex.CodexInteractionRegistry;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.Predicate;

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
        final List<Path> shownRoots = new ArrayList<>();
        final List<String> shownChatTitles = new ArrayList<>();
        final List<ReviewQueue.Decision> responses = new ArrayList<>();
        final List<String> tokens = new ArrayList<>();
        final List<String> fallbacks = new ArrayList<>();
        final List<ReviewQueue.OutcomeNotice> notices = new ArrayList<>();
        final List<String> noticeDetails = new ArrayList<>();
        Runnable timeout;
        boolean active = true;
        Runnable onActiveCheck;
        boolean ownsSession = true;
        boolean unchangedOverride = true;
        String chatTitle = "Tab 1";
        boolean deferUi;
        final ArrayDeque<Runnable> uiWork = new ArrayDeque<>();
        Predicate<FilePreview> unchangedHook;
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
        public String chatTitle() {
            return chatTitle;
        }

        @Override
        public boolean active() {
            if (onActiveCheck != null) {
                Runnable hook = onActiveCheck;
                onActiveCheck = null;
                hook.run();
            }
            return active;
        }

        @Override
        public boolean ownsSession(String channelId) {
            return ownsSession;
        }

        @Override
        public boolean unchanged(FilePreview file) {
            if (unchangedHook != null) {
                return unchangedHook.test(file);
            }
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
            if (deferUi) {
                uiWork.add(task);
            } else {
                task.run();
            }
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
                Path workingDirectory,
                String dialogChatTitle,
                int position,
                int total,
                boolean allowAcceptForSession,
                long deadlineMillis,
                Consumer<ReviewQueue.Decision> answer
        ) {
            assertTrue("Preview changed the source", file.unchanged());
            shownRoots.add(workingDirectory);
            shownChatTitles.add(dialogChatTitle);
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
            noticeDetails.add(detail);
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

        void drainUi() {
            while (!uiWork.isEmpty()) {
                uiWork.remove().run();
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
        // Delegated replay is re-forwarded with its original deadline preserved, without opening a native dialog.
        assertTrue(queue.handle(badOld.toString()));
        assertEquals(2, env.fallbacks.size());
        assertEquals(2, env.buttons.size());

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
                        ackError("Unknown or stale Codex interaction", CodexSDKBridge.STALE_DIALOG_TOKEN, false, null));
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

        // 4. Retired interaction ("Unknown or stale" WITHOUT STALE_DIALOG_TOKEN) closes immediately without waiting
        FakeEnv retiredEnv = new FakeEnv(root);
        ReviewQueue retiredQueue = new ReviewQueue(retiredEnv);
        JsonObject retiredEvent = request("retired-unknown", 4L, 1);
        retiredEnv.replyResult = ReviewQueue.ReplyResult.fromAcknowledgement(
                ackError("Unknown or stale Codex interaction", null, false, null));
        assertTrue(retiredQueue.handle(retiredEvent.toString()));
        retiredEnv.drain();
        retiredEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        retiredEnv.drain();
        assertEquals(1, retiredEnv.responses.size());
        assertTrue(retiredEnv.fallbacks.isEmpty());
        // Later refresh with a new token must NOT retry a retired interaction
        retiredEvent.addProperty("dialogToken", "later-token");
        assertTrue(retiredQueue.handle(retiredEvent.toString()));
        retiredEnv.drain();
        assertEquals(1, retiredEnv.responses.size());
    }

    @Test
    public void retainsDecisionAcrossPreDispatchTokenRotationUntilFreshTokenArrivesAndRetriesAtMostOnce()
            throws Exception {
        // Opposite order: queued Accept runs after bridge rotates token, BEFORE replay reaches ReviewQueue.handle.
        AtomicLong clock = new AtomicLong(1_000_000L);
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env, clock::get);
        JsonObject event = request("rotate-before-replay", 7L, 1);

        env.respondHandler = current -> {
            if ("first-token".equals(FilePreview.text(current, "dialogToken"))) {
                return ReviewQueue.ReplyResult.fromAcknowledgement(
                        ackError("Unknown or stale Codex interaction", CodexSDKBridge.STALE_DIALOG_TOKEN, false, null));
            }
            return ReviewQueue.ReplyResult.deliveredOk();
        };

        assertTrue(queue.handle(event.toString()));
        env.drain();
        env.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        env.drain();

        // Rejected before dispatch with no replacement token yet: retained, not completed, no fallback/notice.
        assertEquals(List.of("first-token"), env.tokens);
        assertTrue(env.fallbacks.isEmpty());
        assertTrue(env.notices.isEmpty());

        // Duplicate replay with the same stale token does not trigger a retry.
        assertTrue(queue.handle(event.toString()));
        env.drain();
        assertEquals(List.of("first-token"), env.tokens);

        // Fresh token arrives for the same key and sequence -> revalidates and retries once with retained decision.
        JsonObject freshReplay = event.deepCopy();
        freshReplay.addProperty("dialogToken", "second-token");
        assertTrue(queue.handle(freshReplay.toString()));
        env.drain();

        assertEquals(List.of("first-token", "second-token"), env.tokens);
        assertEquals(
                List.of(ReviewQueue.Decision.ACCEPT_FOR_SESSION, ReviewQueue.Decision.ACCEPT_FOR_SESSION),
                env.responses);
        assertTrue(env.fallbacks.isEmpty());
        assertTrue(env.notices.isEmpty());

        // Subsequent refresh after successful retry stays completed.
        JsonObject thirdReplay = event.deepCopy();
        thirdReplay.addProperty("dialogToken", "third-token");
        assertTrue(queue.handle(thirdReplay.toString()));
        env.drain();
        assertEquals(2, env.responses.size());

        // Verify at-most-once retry: if the single retry also gets STALE_DIALOG_TOKEN, do NOT retry a third time.
        FakeEnv maxOnceEnv = new FakeEnv(root);
        ReviewQueue maxOnceQueue = new ReviewQueue(maxOnceEnv, clock::get);
        JsonObject maxOnceEvent = request("rotate-twice", 8L, 1);
        maxOnceEnv.replyResult = ReviewQueue.ReplyResult.fromAcknowledgement(
                ackError("Unknown or stale Codex interaction", CodexSDKBridge.STALE_DIALOG_TOKEN, false, null));
        assertTrue(maxOnceQueue.handle(maxOnceEvent.toString()));
        maxOnceEnv.drain();
        maxOnceEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        maxOnceEnv.drain();
        assertEquals(1, maxOnceEnv.responses.size());

        JsonObject retryReplay = maxOnceEvent.deepCopy();
        retryReplay.addProperty("dialogToken", "second-token");
        assertTrue(maxOnceQueue.handle(retryReplay.toString()));
        maxOnceEnv.drain();
        assertEquals("Must retry at most once", 2, maxOnceEnv.responses.size());
        assertEquals(1, maxOnceEnv.fallbacks.size());

        // Verify real CodexSDKBridge distinguishes rotated token on pending entry from retired entry.
        CodexSDKBridge bridge = new CodexSDKBridge();
        Field registryField = CodexSDKBridge.class.getDeclaredField("interactionRegistry");
        registryField.setAccessible(true);
        CodexInteractionRegistry registry = (CodexInteractionRegistry) registryField.get(bridge);
        CodexInteractionRegistry.Entry registered = registry.register(
                new JsonPrimitive(42),
                "item/fileChange/requestApproval",
                "chat-1",
                "epoch-1",
                "1",
                "thread-1",
                "thread-1",
                "turn-1",
                "item-1",
                new JsonObject(),
                clock.get() + 60_000L);
        String oldToken = registry.pageToken(registered.interactionKey());
        String rotatedToken = registry.issuePageToken(registered.interactionKey());
        assertFalse(oldToken.equals(rotatedToken));

        JsonObject pendingMismatchAck = bridge.respondCodexInteraction(
                "chat-1", root.toString(), registered.interactionKey(), oldToken, new JsonObject());
        ReviewQueue.ReplyResult mismatchResult = ReviewQueue.ReplyResult.fromAcknowledgement(pendingMismatchAck);
        assertTrue("Pending entry with rotated token must be classified as stale before dispatch",
                mismatchResult.staleTokenBeforeDispatch());
        assertFalse(mismatchResult.retired());

        registry.resolve(registered.interactionKey());
        JsonObject retiredAck = bridge.respondCodexInteraction(
                "chat-1", root.toString(), registered.interactionKey(), rotatedToken, new JsonObject());
        ReviewQueue.ReplyResult retiredResult = ReviewQueue.ReplyResult.fromAcknowledgement(retiredAck);
        assertFalse("Retired entry must not be classified as stale token mismatch",
                retiredResult.staleTokenBeforeDispatch());
        assertTrue(retiredResult.retired());
    }

    @Test
    public void preservesOriginalDeadlineAcrossDelegatedWebviewReplaysAndDeclinesWhenExpired() throws IOException {
        Files.writeString(root.resolve("rename-src.txt"), "old\n");
        JsonObject renameChange = FilePreviewTest.change("rename-src.txt", "update", "@@ -1 +1 @@\n-old\n+new\n");
        JsonObject renameKind = new JsonObject();
        renameKind.addProperty("type", "update");
        renameKind.addProperty("move_path", "rename-dst.txt");
        renameChange.add("kind", renameKind);

        // 1. Rename fallback: reloading with 1s left preserves original deadline; reloading 1s past sends DECLINE.
        AtomicLong clock = new AtomicLong(1_000_000L);
        FakeEnv env = new FakeEnv(root);
        ReviewQueue queue = new ReviewQueue(env, clock::get);
        JsonObject renameEvent = request("rename-deadline", 1L, arrayOf(renameChange));
        long expectedDeadline = clock.get() + env.timeoutMillis();

        assertTrue(queue.handle(renameEvent.toString()));
        env.drain();
        assertEquals(1, env.fallbacks.size());
        assertEquals(expectedDeadline, deadlineOf(env.fallbacks.get(0)));

        // Reload 1 second before original deadline (replay omits deadlineAt): deadline must NOT reset to +180s.
        clock.set(expectedDeadline - 1_000L);
        JsonObject reloadBeforeExpiry = renameEvent.deepCopy();
        reloadBeforeExpiry.addProperty("dialogToken", "reload-1");
        assertTrue(queue.handle(reloadBeforeExpiry.toString()));
        assertEquals(2, env.fallbacks.size());
        assertEquals(expectedDeadline, deadlineOf(env.fallbacks.get(1)));
        assertEquals("reload-1", FilePreview.text(JsonParser.parseString(env.fallbacks.get(1)).getAsJsonObject(), "dialogToken"));
        assertTrue(env.responses.isEmpty());

        // Reload 1 second past original deadline: must NOT reopen web card; sends exactly one DECLINE.
        clock.set(expectedDeadline + 1_000L);
        JsonObject reloadAfterExpiry = renameEvent.deepCopy();
        reloadAfterExpiry.addProperty("dialogToken", "reload-expired");
        assertTrue(queue.handle(reloadAfterExpiry.toString()));
        env.drain();
        assertEquals("Expired replay must not forward to webview", 2, env.fallbacks.size());
        assertEquals(List.of(ReviewQueue.Decision.DECLINE), env.responses);
        assertEquals(List.of("reload-expired"), env.tokens);

        // 2. Retryable delivery failure fallback: reload preserves original deadline and declines after expiry.
        AtomicLong retryClock = new AtomicLong(2_000_000L);
        FakeEnv retryEnv = new FakeEnv(root);
        retryEnv.replyResult = ReviewQueue.ReplyResult.retryableFailure("transient");
        ReviewQueue retryQueue = new ReviewQueue(retryEnv, retryClock::get);
        JsonObject retryEvent = request("retry-deadline", 2L, 1);
        long retryDeadline = retryClock.get() + retryEnv.timeoutMillis();

        assertTrue(retryQueue.handle(retryEvent.toString()));
        retryEnv.drain();
        retryEnv.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        retryEnv.drain();
        assertEquals(1, retryEnv.fallbacks.size());
        assertEquals(retryDeadline, deadlineOf(retryEnv.fallbacks.get(0)));

        retryClock.set(retryDeadline - 1_000L);
        JsonObject retryReload = retryEvent.deepCopy();
        retryReload.addProperty("dialogToken", "retry-reload-1");
        assertTrue(retryQueue.handle(retryReload.toString()));
        assertEquals(2, retryEnv.fallbacks.size());
        assertEquals(retryDeadline, deadlineOf(retryEnv.fallbacks.get(1)));

        retryClock.set(retryDeadline + 1_000L);
        retryEnv.replyResult = ReviewQueue.ReplyResult.deliveredOk();
        JsonObject retryExpiredReload = retryEvent.deepCopy();
        retryExpiredReload.addProperty("dialogToken", "retry-reload-expired");
        assertTrue(retryQueue.handle(retryExpiredReload.toString()));
        retryEnv.drain();
        assertEquals(2, retryEnv.fallbacks.size());
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT, ReviewQueue.Decision.DECLINE), retryEnv.responses);
        assertEquals(List.of("first-token", "retry-reload-expired"), retryEnv.tokens);
    }

    @Test
    public void sendsSingleDeclineWhenPreviewFailsAtExpiryInEitherEventOrderAndKeepsResolvedClosed() {
        // Order A: missing preview data on an expired request -> fallback runs BEFORE timer.
        AtomicLong clockA = new AtomicLong(1_000_000L);
        FakeEnv envA = new FakeEnv(root);
        ReviewQueue queueA = new ReviewQueue(envA, clockA::get);
        JsonObject expiredEventA = request("expired-preview-a", 1L, new JsonArray());
        expiredEventA.getAsJsonObject("payload").getAsJsonObject("params")
                .addProperty("deadlineAt", clockA.get() - 50L);

        assertTrue(queueA.handle(expiredEventA.toString()));
        envA.drain();
        // Timer firing afterwards must not send a second decline.
        envA.timeout.run();
        envA.drain();

        assertEquals(List.of(ReviewQueue.Decision.DECLINE), envA.responses);
        assertTrue(envA.fallbacks.isEmpty());
        // Replay stays swallowed after decline completed.
        assertTrue(queueA.handle(expiredEventA.toString()));
        envA.drain();
        assertEquals(1, envA.responses.size());

        // Order B: timer runs BEFORE fallback (e.g. prepare throws after timer fires).
        AtomicLong clockB = new AtomicLong(1_000_000L);
        FakeEnv envB = new FakeEnv(root);
        ReviewQueue queueB = new ReviewQueue(envB, clockB::get);
        JsonObject expiredEventB = request("expired-preview-b", 2L, 1);
        long deadlineB = clockB.get() + envB.timeoutMillis();
        envB.unchangedHook = file -> {
            clockB.set(deadlineB + 50L);
            envB.timeout.run();
            return false;
        };
        assertTrue(queueB.handle(expiredEventB.toString()));
        envB.drain();
        assertEquals(List.of(ReviewQueue.Decision.DECLINE), envB.responses);
        assertTrue(envB.fallbacks.isEmpty());

        // Order C: already resolved request at expiry stays closed with zero declines.
        AtomicLong clockC = new AtomicLong(1_000_000L);
        FakeEnv envC = new FakeEnv(root);
        ReviewQueue queueC = new ReviewQueue(envC, clockC::get);
        JsonObject resolvedEvent = request("expired-resolved", 3L, new JsonArray());
        resolvedEvent.getAsJsonObject("payload").getAsJsonObject("params")
                .addProperty("deadlineAt", clockC.get() - 50L);
        assertTrue(queueC.handle(resolvedEvent.toString()));
        JsonObject resolvedNotice = resolvedEvent.deepCopy();
        resolvedNotice.addProperty("kind", "interactionResolved");
        assertFalse(queueC.handle(resolvedNotice.toString()));
        envC.drain();
        assertTrue(envC.responses.isEmpty());
        assertTrue(envC.fallbacks.isEmpty());
    }

    @Test
    public void rechecksDeadlineImmediatelyAfterValidationOnFirstAttemptAndRetry() {
        // 1. First attempt: clicked before deadline, final file validation finishes 50 ms past expiry -> DECLINE.
        AtomicLong clock1 = new AtomicLong(1_000_000L);
        FakeEnv env1 = new FakeEnv(root);
        ReviewQueue queue1 = new ReviewQueue(env1, clock1::get);
        JsonObject event1 = request("cutoff-first", 1L, 1);
        long deadline1 = clock1.get() + env1.timeoutMillis();

        assertTrue(queue1.handle(event1.toString()));
        env1.drain();
        clock1.set(deadline1 - 10L);
        env1.unchangedHook = file -> {
            clock1.set(deadline1 + 50L);
            return file.unchanged();
        };
        env1.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        env1.drain();
        assertEquals(List.of(ReviewQueue.Decision.DECLINE), env1.responses);

        // 2. Fresh-token retry: first attempt rejected with STALE_DIALOG_TOKEN before expiry;
        //    on retry, final file validation finishes 50 ms past expiry -> retry sends DECLINE.
        AtomicLong clock2 = new AtomicLong(2_000_000L);
        FakeEnv env2 = new FakeEnv(root);
        ReviewQueue queue2 = new ReviewQueue(env2, clock2::get);
        JsonObject event2 = request("cutoff-retry", 2L, 1);
        long deadline2 = clock2.get() + env2.timeoutMillis();
        env2.respondHandler = current -> {
            if ("first-token".equals(FilePreview.text(current, "dialogToken"))) {
                return ReviewQueue.ReplyResult.fromAcknowledgement(
                        ackError("Unknown or stale Codex interaction", CodexSDKBridge.STALE_DIALOG_TOKEN, false, null));
            }
            return ReviewQueue.ReplyResult.deliveredOk();
        };

        assertTrue(queue2.handle(event2.toString()));
        env2.drain();
        env2.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
        env2.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT_FOR_SESSION), env2.responses);

        clock2.set(deadline2 - 10L);
        env2.unchangedHook = file -> {
            clock2.set(deadline2 + 50L);
            return file.unchanged();
        };
        JsonObject fresh = event2.deepCopy();
        fresh.addProperty("dialogToken", "fresh-retry-token");
        assertTrue(queue2.handle(fresh.toString()));
        env2.drain();
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT_FOR_SESSION, ReviewQueue.Decision.DECLINE), env2.responses);
        assertEquals(List.of("first-token", "fresh-retry-token"), env2.tokens);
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
        assertTrue(queue.handle(event.toString()));
        assertEquals(2, env.fallbacks.size());
        assertEquals(deadlineAt, deadlineOf(env.fallbacks.get(1)));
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
            assertTrue("Replayed fallback key should forward with original deadline", queue.handle(event.toString()));
            assertEquals(2, env.fallbacks.size());
            assertEquals(deadlineOf(env.fallbacks.get(0)), deadlineOf(env.fallbacks.get(1)));
            assertTrue(env.buttons.isEmpty());
        }

        FakeEnv unsavedEnv = new FakeEnv(root);
        unsavedEnv.unchangedOverride = false;
        ReviewQueue unsavedQueue = new ReviewQueue(unsavedEnv);
        JsonObject unsavedEvent = request("fallback-unsaved", 10L, 1);
        assertTrue(unsavedQueue.handle(unsavedEvent.toString()));
        unsavedEnv.drain();
        assertTrue(unsavedEnv.responses.isEmpty());
        assertEquals(1, unsavedEnv.fallbacks.size());
        assertTrue(unsavedQueue.handle(unsavedEvent.toString()));
        assertEquals(2, unsavedEnv.fallbacks.size());
        assertEquals(deadlineOf(unsavedEnv.fallbacks.get(0)), deadlineOf(unsavedEnv.fallbacks.get(1)));
    }

    @Test
    public void atomicHandoffPreventsDuplicatePromptOrFreshDeadlineDuringReplay() {
        // Timing A (50 ms before expiry): replay during active() in finishDelivery must not open a second native dialog.
        AtomicLong clockA = new AtomicLong(1_000_000L);
        FakeEnv envA = new FakeEnv(root);
        ReviewQueue queueA = new ReviewQueue(envA, clockA::get);
        JsonObject eventA = request("handoff-before-expiry", 1L, 1);
        long deadlineA = clockA.get() + envA.timeoutMillis();

        assertTrue(queueA.handle(eventA.toString()));
        envA.drain();
        assertEquals(1, envA.buttons.size());

        JsonObject replayA = eventA.deepCopy();
        replayA.addProperty("dialogToken", "rotated-token-a");
        clockA.set(deadlineA - 50L);
        envA.respondHandler = current -> {
            envA.onActiveCheck = () -> queueA.handle(replayA.toString());
            return ReviewQueue.ReplyResult.retryableFailure("daemon reconnecting");
        };
        envA.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        envA.drain();

        assertEquals("Must not open a second native dialog during handoff", 1, envA.buttons.size());
        assertEquals("Should hand off to webview once with original deadline", 1, envA.fallbacks.size());
        assertEquals(deadlineA, deadlineOf(envA.fallbacks.get(0)));

        // Timing B (50 ms past expiry): replay during active() in finishDelivery must not grant a fresh 180s dialog.
        AtomicLong clockB = new AtomicLong(2_000_000L);
        FakeEnv envB = new FakeEnv(root);
        ReviewQueue queueB = new ReviewQueue(envB, clockB::get);
        JsonObject eventB = request("handoff-after-expiry", 2L, 1);
        long deadlineB = clockB.get() + envB.timeoutMillis();

        assertTrue(queueB.handle(eventB.toString()));
        envB.drain();
        assertEquals(1, envB.buttons.size());

        JsonObject replayB = eventB.deepCopy();
        replayB.addProperty("dialogToken", "rotated-token-b");
        clockB.set(deadlineB - 20L);
        envB.respondHandler = current -> {
            if (envB.responses.size() == 1) {
                clockB.set(deadlineB + 50L);
                envB.onActiveCheck = () -> queueB.handle(replayB.toString());
                return ReviewQueue.ReplyResult.retryableFailure("bridge disconnected");
            }
            return ReviewQueue.ReplyResult.deliveredOk();
        };
        envB.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        envB.drain();

        assertEquals("Must not open a second native dialog after expiry", 1, envB.buttons.size());
        assertTrue("Expired request must not fall back to webview", envB.fallbacks.isEmpty());
        assertEquals(List.of(ReviewQueue.Decision.ACCEPT, ReviewQueue.Decision.DECLINE), envB.responses);
        assertEquals("Expiry decline must use the latest rotated token",
                List.of("first-token", "rotated-token-b"), envB.tokens);

        // Queued UI dialog checks ownership before showing if request resolved while waiting for EDT.
        FakeEnv envC = new FakeEnv(root);
        envC.deferUi = true;
        ReviewQueue queueC = new ReviewQueue(envC);
        JsonObject eventC = request("queued-ui-resolved", 3L, 1);
        assertTrue(queueC.handle(eventC.toString()));
        envC.drain();
        assertEquals(0, envC.buttons.size());

        JsonObject resolvedC = eventC.deepCopy();
        resolvedC.addProperty("kind", "interactionResolved");
        assertFalse(queueC.handle(resolvedC.toString()));
        envC.drainUi();
        assertEquals("Queued dialog must not open after ownership is lost", 0, envC.buttons.size());
    }

    @Test
    public void confirmedPreDispatchFailureAfterExpiryAttemptsOneDecline() {
        // 1. Confirmed pre-dispatch failure returning 50 ms past expiry -> attempts one DECLINE.
        AtomicLong clock1 = new AtomicLong(1_000_000L);
        FakeEnv env1 = new FakeEnv(root);
        ReviewQueue queue1 = new ReviewQueue(env1, clock1::get);
        JsonObject event1 = request("expired-after-allow-fail", 1L, 1);
        long deadline1 = clock1.get() + env1.timeoutMillis();

        assertTrue(queue1.handle(event1.toString()));
        env1.drain();
        clock1.set(deadline1 - 50L);
        env1.respondHandler = current -> {
            if (env1.responses.size() == 1) {
                clock1.set(deadline1 + 50L);
                return ReviewQueue.ReplyResult.retryableFailure("no daemon connected");
            }
            return ReviewQueue.ReplyResult.deliveredOk();
        };
        env1.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        env1.drain();

        assertEquals(List.of(ReviewQueue.Decision.ACCEPT, ReviewQueue.Decision.DECLINE), env1.responses);
        assertTrue(env1.fallbacks.isEmpty());
        assertTrue(env1.notices.isEmpty());
        // Later replays stay closed with no extra decline or dialog.
        assertTrue(queue1.handle(event1.toString()));
        env1.drain();
        assertEquals(2, env1.responses.size());

        // 2. When that expiry decline also fails, surface DECLINE_FAILED without reopening approval.
        AtomicLong clock2 = new AtomicLong(2_000_000L);
        FakeEnv env2 = new FakeEnv(root);
        ReviewQueue queue2 = new ReviewQueue(env2, clock2::get);
        JsonObject event2 = request("expired-decline-also-fails", 2L, 1);
        long deadline2 = clock2.get() + env2.timeoutMillis();

        assertTrue(queue2.handle(event2.toString()));
        env2.drain();
        clock2.set(deadline2 - 50L);
        env2.respondHandler = current -> {
            clock2.set(deadline2 + 50L);
            return ReviewQueue.ReplyResult.retryableFailure("daemon still down");
        };
        env2.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        env2.drain();

        assertEquals(List.of(ReviewQueue.Decision.ACCEPT, ReviewQueue.Decision.DECLINE), env2.responses);
        assertTrue(env2.fallbacks.isEmpty());
        assertEquals(List.of(ReviewQueue.OutcomeNotice.DECLINE_FAILED), env2.notices);

        // 3. Uncertain delivery returning after expiry must NOT resubmit a decline.
        AtomicLong clock3 = new AtomicLong(3_000_000L);
        FakeEnv env3 = new FakeEnv(root);
        ReviewQueue queue3 = new ReviewQueue(env3, clock3::get);
        JsonObject event3 = request("unconfirmed-after-expiry", 3L, 1);
        long deadline3 = clock3.get() + env3.timeoutMillis();

        assertTrue(queue3.handle(event3.toString()));
        env3.drain();
        clock3.set(deadline3 - 50L);
        env3.respondHandler = current -> {
            clock3.set(deadline3 + 50L);
            return ReviewQueue.ReplyResult.fromAcknowledgement(
                    ackError("Delivery unconfirmed", "DELIVERY_UNCONFIRMED", false, true));
        };
        env3.buttons.get(0).accept(ReviewQueue.Decision.ACCEPT);
        env3.drain();

        assertEquals(List.of(ReviewQueue.Decision.ACCEPT), env3.responses);
        assertTrue(env3.fallbacks.isEmpty());
        assertEquals(List.of(ReviewQueue.OutcomeNotice.DELIVERY_UNCONFIRMED), env3.notices);
    }

    @Test
    public void declinesConflictingPhysicalFileAliasesAndAllowsDistinctCaseSensitiveAdditions() throws Exception {
        // Case-insensitive volume: two additions differing only in case decline with conflict warning (no dialog, no webview).
        FakeEnv ciEnv = new FakeEnv(root);
        ReviewQueue ciQueue = new ReviewQueue(ciEnv, System::currentTimeMillis, () -> true);
        JsonArray caseAdds = new JsonArray();
        caseAdds.add(FilePreviewTest.change("note.txt", "add", "first\n"));
        caseAdds.add(FilePreviewTest.change("NOTE.TXT", "add", "second\n"));
        assertTrue(ciQueue.handle(request("conflict-case-add", 1L, caseAdds).toString()));
        ciEnv.drain();

        assertTrue("Conflicting batch must not open native dialog", ciEnv.buttons.isEmpty());
        assertTrue("Conflicting batch must not fall back to webview approval", ciEnv.fallbacks.isEmpty());
        assertEquals(List.of(ReviewQueue.Decision.DECLINE), ciEnv.responses);
        assertEquals(List.of(ReviewQueue.OutcomeNotice.CONFLICTING_FILE_CHANGES), ciEnv.notices);
        assertTrue(ciEnv.noticeDetails.get(0).contains("note.txt"));
        assertTrue(ciEnv.noticeDetails.get(0).contains("NOTE.TXT"));

        // Case-sensitive volume: distinct additions differing in case remain valid.
        FakeEnv csEnv = new FakeEnv(root);
        ReviewQueue csQueue = new ReviewQueue(csEnv, System::currentTimeMillis, () -> false);
        assertTrue(csQueue.handle(request("valid-case-add", 2L, caseAdds).toString()));
        csEnv.drain();

        assertEquals(1, csEnv.buttons.size());
        assertTrue(csEnv.notices.isEmpty());
        assertTrue(csEnv.fallbacks.isEmpty());

        // Symlink alias updates in the same batch decline with conflict warning when OS supports symlinks.
        Path target = root.resolve("real.txt");
        Files.writeString(target, "old\n");
        Path link = root.resolve("alias.txt");
        boolean symlinkCreated = false;
        try {
            Files.createSymbolicLink(link, target);
            symlinkCreated = true;
        } catch (UnsupportedOperationException | IOException | SecurityException ignored) {
            // Symlink creation may require elevated privileges on Windows.
        }
        if (symlinkCreated) {
            FakeEnv symEnv = new FakeEnv(root);
            ReviewQueue symQueue = new ReviewQueue(symEnv);
            JsonArray symUpdates = new JsonArray();
            symUpdates.add(FilePreviewTest.change("real.txt", "update", "@@ -1 +1 @@\n-old\n+one\n"));
            symUpdates.add(FilePreviewTest.change("alias.txt", "update", "@@ -1 +1 @@\n-old\n+two\n"));
            assertTrue(symQueue.handle(request("conflict-symlink", 3L, symUpdates).toString()));
            symEnv.drain();

            assertTrue(symEnv.buttons.isEmpty());
            assertTrue(symEnv.fallbacks.isEmpty());
            assertEquals(List.of(ReviewQueue.Decision.DECLINE), symEnv.responses);
            assertEquals(List.of(ReviewQueue.OutcomeNotice.CONFLICTING_FILE_CHANGES), symEnv.notices);
        }
    }

    @Test
    public void identifiesOriginatingChatAndWorkingDirectoryInDialog() {
        FakeEnv env = new FakeEnv(root);
        env.chatTitle = "Backend Refactor";
        ReviewQueue queue = new ReviewQueue(env);
        assertTrue(queue.handle(request("origin-check", 1L, 1).toString()));
        env.drain();

        assertEquals(List.of(root), env.shownRoots);
        assertEquals(List.of("Backend Refactor"), env.shownChatTitles);
        assertEquals("[Backend Refactor] Base Title", ReviewDialog.formatWindowTitle("Backend Refactor", "Base Title"));
        assertTrue(ReviewDialog.formatOriginBanner("Backend Refactor", root).contains("Backend Refactor"));
        assertTrue(ReviewDialog.formatOriginBanner("Backend Refactor", root).contains(root.toString()));
        assertTrue(ReviewDialog.formatSessionScopeHint("Backend Refactor", root).contains("Backend Refactor"));
        assertTrue(ReviewDialog.formatSessionScopeHint("Backend Refactor", root).contains(root.toString()));
    }

    @Test
    public void missingRootFallbackEnforcesSessionOwnership() {
        FakeEnv env = new FakeEnv(null);
        env.ownsSession = false;
        ReviewQueue queue = new ReviewQueue(env);
        JsonObject event = request("missing-root-foreign", 1L, 1);

        assertTrue(queue.handle(event.toString()));
        env.drain();
        assertTrue("Foreign session must not receive missing-root fallback", env.fallbacks.isEmpty());
        assertTrue(env.responses.isEmpty());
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
                "codex.nativeDiff.declineFailed",
                "codex.nativeDiff.conflictDetected",
                "codex.nativeDiff.originBanner",
                "codex.nativeDiff.sessionScopeHint"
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

    private static long deadlineOf(String eventJson) {
        return JsonParser.parseString(eventJson).getAsJsonObject()
                .getAsJsonObject("payload")
                .getAsJsonObject("params")
                .get("deadlineAt").getAsLong();
    }

    private static JsonArray arrayOf(JsonObject change) {
        JsonArray array = new JsonArray();
        array.add(change);
        return array;
    }
}
