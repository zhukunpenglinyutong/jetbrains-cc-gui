package com.github.claudecodegui.handler.queue;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class QueueRecoveryStoreTest {
    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    private static final String KEY = QueueRecoveryStore.sessionKey("project", "codex", "session");

    @Test
    public void missingItemsInAnotherProjectDoesNotPreventQueueBackup() throws Exception {
        QueueRecoveryStore store = store();
        String key = QueueRecoveryStore.sessionKey("other-project", "claude", "broken");
        Path directory = Files.createDirectories(temporary.getRoot().toPath().resolve(key));
        Files.writeString(directory.resolve("manifest.json"), """
                {"version":1,"owners":{"previous":{"revision":1,"savedAt":123}}}
                """);

        String owner = store.bind(KEY, () -> true);
        store.write(KEY, owner, 1, items("a"));
        store.release(owner);
        String next = store.bind(KEY, () -> true);
        assertEquals(1, store.candidates(KEY, next).size());
        assertEquals("INVALID_SNAPSHOT", assertThrows(IOException.class, () -> store.bind(key, () -> true)).getMessage());
        assertTrue(Files.exists(directory.resolve("manifest.json")));
    }

    @Test
    public void emptyQueuesAreRemovedOnReleaseAndGlobalSweepsAreThrottled() throws Exception {
        Path root = temporary.getRoot().toPath();
        Clock now = Clock.fixed(Instant.parse("2026-12-02T00:00:00Z"), ZoneOffset.UTC);
        QueueRecoveryStore store = new QueueRecoveryStore(root, now);
        String first = store.bind(KEY, () -> true);
        Path unrelated = root.resolve(QueueRecoveryStore.sessionKey("other", "claude", "expired"));
        Files.createDirectories(unrelated);
        Files.writeString(unrelated.resolve("manifest.json"), """
                {"version":1,"owners":{}}
                """);
        String second = store.bind(KEY, () -> true);
        assertTrue("Another bind should not scan all sessions", Files.exists(unrelated));
        store.release(first);
        assertEquals(0, store.revision(KEY, second));
        store.release(second);
        assertFalse(Files.exists(root.resolve(KEY)));
        new QueueRecoveryStore(root, now).bind(KEY, () -> true);
        assertFalse("A fresh store should collect old empty directories", Files.exists(unrelated));
    }

    @Test
    public void newPageCannotEraseOldQueueAndRestoringTwiceKeepsOrderAndStableIds() throws Exception {
        QueueRecoveryStore store = store();
        String old = store.bind(KEY, () -> true);
        store.write(KEY, old, 1, items("a", "b"));
        store.release(old);
        String current = store.bind(KEY, () -> true);
        store.write(KEY, current, 1, items("c"));
        assertEquals(1, store.candidates(KEY, current).size());
        JsonArray merged = store.restore(KEY, current, 2, items("c"), sources(old), null);
        assertEquals("c", merged.get(0).getAsJsonObject().get("id").getAsString());
        assertEquals("a", merged.get(1).getAsJsonObject().get("id").getAsString());
        assertEquals("b", merged.get(2).getAsJsonObject().get("id").getAsString());
        assertEquals(3, store.restore(KEY, current, 3, merged, sources(old), null).size());
        assertTrue(store.candidates(KEY, current).isEmpty());
        store.release(current);
        QueueRecoveryStore restarted = store();
        String reloaded = restarted.bind(KEY, () -> true);
        assertEquals(3, restarted.candidates(KEY, reloaded).get(0).getAsJsonObject().getAsJsonArray("items").size());
    }

    @Test
    public void snapshotKeepsMixedContentAndAttachmentBytesAfterRestart() throws Exception {
        QueueRecoveryStore store = store();
        String owner = store.bind(KEY, () -> true);
        JsonArray queue = items("image", "file");
        JsonObject first = queue.get(0).getAsJsonObject();
        first.addProperty("content", "中文\n  code\n@src/my file.ts#L2-L8");
        JsonObject quotes = new JsonObject();
        quotes.addProperty("q1", "the original quoted text");
        first.add("quotes", quotes);
        first.add("attachments", attachments("same.png", new byte[]{1, 2, 3}));
        queue.get(1).getAsJsonObject().add("attachments", attachments("same.png", new byte[]{4, 5, 6}));
        store.write(KEY, owner, 1, queue);
        QueueRecoveryStore restarted = store();
        String current = restarted.bind(KEY, () -> true);
        JsonObject candidate = restarted.candidates(KEY, current).get(0).getAsJsonObject();
        assertFalse(candidate.getAsJsonArray("items").get(0).getAsJsonObject().getAsJsonArray("attachments").get(0).getAsJsonObject().has("data"));
        assertEquals(queue, restarted.restore(KEY, current, 1, new JsonArray(), sources(owner), null));
    }

    @Test
    public void fileSpansMustMatchNonOverlappingOccurrencesInTheEditableDraft() throws Exception {
        QueueRecoveryStore store = store();
        String owner = store.bind(KEY, () -> true);
        JsonArray queue = items("files");
        JsonObject item = queue.get(0).getAsJsonObject();
        item.addProperty("content", "see @/one/app.ts and @/two/app.ts");
        item.addProperty("draftContent", "see @app.ts and @app.ts");
        JsonObject first = new JsonObject();
        first.addProperty("offset", 4);
        first.addProperty("displayPath", "app.ts");
        first.addProperty("absolutePath", "/one/app.ts");
        JsonObject second = first.deepCopy();
        second.addProperty("offset", 16);
        second.addProperty("absolutePath", "/two/app.ts");
        JsonArray spans = new JsonArray();
        spans.add(first);
        spans.add(second);
        item.add("draftFileSpans", spans);
        store.write(KEY, owner, 1, queue);
        JsonArray saved = queue.deepCopy();
        for (double invalid : new double[]{-1, 4, 12, 16.5, 80}) {
            second.addProperty("offset", invalid);
            assertEquals("INVALID_SNAPSHOT", assertThrows(IOException.class, () -> store.write(KEY, owner, 2, queue)).getMessage());
        }
        store.release(owner);
        String current = store.bind(KEY, () -> true);
        assertEquals(saved, store.restore(KEY, current, 1, new JsonArray(), sources(owner), null));
    }

    @Test
    public void uncertainDispatchRequiresExplicitRetryAndCompletedItemsStayGone() throws Exception {
        QueueRecoveryStore store = store();
        String old = store.bind(KEY, () -> true);
        JsonArray queue = items("possibly-sent", "waiting");
        queue.get(0).getAsJsonObject().addProperty("dispatching", true);
        queue.get(0).getAsJsonObject().addProperty("status", "steering");
        queue.get(0).getAsJsonObject().addProperty("steerReason", "cancelled");
        queue.get(0).getAsJsonObject().addProperty("steerAttemptId", "old");
        store.write(KEY, old, 1, queue);
        store.release(old);
        String current = store.bind(KEY, () -> true);
        JsonArray merged = store.restore(KEY, current, 1, new JsonArray(), sources(old), null);
        assertEquals(1, merged.size());
        assertEquals("waiting", merged.get(0).getAsJsonObject().get("id").getAsString());
        merged = store.restore(KEY, current, 2, merged, sources(old), "possibly-sent");
        assertEquals(2, merged.size());
        for (String field : java.util.List.of("dispatching", "status", "steerReason", "steerAttemptId")) {
            assertFalse(merged.get(1).getAsJsonObject().has(field));
        }
        store.write(KEY, current, 3, new JsonArray());
        store.release(current);
        String reloaded = store.bind(KEY, () -> true);
        assertTrue(store.candidates(KEY, reloaded).isEmpty());
    }

    @Test
    public void corruptAttachmentBlocksOnlyItsTaskAndPreservesGoodTasks() throws Exception {
        QueueRecoveryStore store = store();
        String old = store.bind(KEY, () -> true);
        JsonArray queue = items("bad", "good");
        queue.get(0).getAsJsonObject().add("attachments", attachments("picture.png", new byte[]{7, 8, 9}));
        store.write(KEY, old, 1, queue);
        Path blobs = temporary.getRoot().toPath().resolve(KEY).resolve("blobs");
        try (var paths = Files.list(blobs)) {
            Files.write(paths.findFirst().orElseThrow(), new byte[]{0});
        }
        store.release(old);
        String current = store.bind(KEY, () -> true);
        JsonArray merged = store.restore(KEY, current, 1, new JsonArray(), sources(old), null);
        assertEquals(1, merged.size());
        JsonObject remaining = store.candidates(KEY, current).get(0).getAsJsonObject().getAsJsonArray("items").get(0).getAsJsonObject();
        assertEquals("INVALID_ATTACHMENT", remaining.get("error").getAsString());
        store.discard(KEY, current, sources(old), "bad");
        assertTrue(store.candidates(KEY, current).isEmpty());
    }

    @Test
    public void failedWritesCannotReplaceLastAcknowledgedSnapshot() throws Exception {
        QueueRecoveryStore store = store();
        String owner = store.bind(KEY, () -> true);
        store.write(KEY, owner, 1, items("safe"));
        assertEquals("STALE_REVISION", assertThrows(IOException.class, () -> store.write(KEY, owner, 1, items("stale"))).getMessage());
        JsonArray malformed = items("bad");
        JsonArray attachments = attachments("bad.png", new byte[]{0});
        attachments.get(0).getAsJsonObject().addProperty("data", "invalid-base64!");
        malformed.get(0).getAsJsonObject().add("attachments", attachments);
        assertThrows(IOException.class, () -> store.write(KEY, owner, 2, malformed));
        store.release(owner);
        String next = store.bind(KEY, () -> true);
        JsonArray recovered = store.candidates(KEY, next).get(0).getAsJsonObject().getAsJsonArray("items");
        assertEquals("safe", recovered.get(0).getAsJsonObject().get("id").getAsString());
    }

    @Test
    public void livePageCannotBeTakenOverAndStaleBindingsCannotWrite() throws Exception {
        QueueRecoveryStore store = store();
        AtomicBoolean alive = new AtomicBoolean(true);
        String old = store.bind(KEY, alive::get);
        store.write(KEY, old, 1, items("live"));
        String next = store.bind(KEY, () -> true);
        assertTrue(store.candidates(KEY, next).isEmpty());
        assertThrows(IOException.class, () -> store.restore(KEY, next, 1, new JsonArray(), sources(old), null));
        alive.set(false);
        assertEquals(1, store.candidates(KEY, next).size());
        assertThrows(IOException.class, () -> store.write(KEY, old, 2, new JsonArray()));
    }

    @Test
    public void provisionalOwnerMigratesAttachmentsAndRevisionWithoutASecondCopy() throws Exception {
        QueueRecoveryStore store = store();
        String provisionalKey = QueueRecoveryStore.sessionKey("project", "codex", "provisional");
        String owner = store.bind(provisionalKey, () -> true);
        JsonArray queue = items("a");
        queue.get(0).getAsJsonObject().add("attachments", attachments("p.png", new byte[]{1, 2}));
        store.write(provisionalKey, owner, 4, queue);
        store.migrate(owner, provisionalKey, KEY, () -> true);
        assertEquals(4, store.revision(KEY, owner));
        assertFalse(Files.exists(temporary.getRoot().toPath().resolve(provisionalKey)));
        store.release(owner);
        String current = store.bind(KEY, () -> true);
        assertEquals(queue, store.restore(KEY, current, 1, new JsonArray(), sources(owner), null));
        String previous = store.bind(provisionalKey, () -> true);
        assertTrue(store.candidates(provisionalKey, previous).isEmpty());
    }

    @Test
    public void rebindOnlyTakesOverMatchingIdsFromRetiredOwners() throws Exception {
        QueueRecoveryStore store = store();
        String old = store.bind(KEY, () -> true);
        store.write(KEY, old, 1, items("sent", "unrelated"));
        store.release(old);
        String live = store.bind(KEY, () -> true);
        store.write(KEY, live, 1, items("live"));
        String replacement = store.bind(KEY, () -> true);
        store.write(KEY, replacement, 1, items("sent"));
        store.markDispatch(KEY, replacement, 2, "sent");
        store.write(KEY, replacement, 3, new JsonArray());
        store.release(replacement);
        String reopened = store.bind(KEY, () -> true);
        assertEquals(items("unrelated"), store.restore(KEY, reopened, 1, new JsonArray(), sources(old), null));
        assertEquals(items("live"), store.currentItems(KEY, live));
    }

    @Test
    public void dispatchAfterRebindProtectsRetiredRowEvenIfReplacementWriteFailed() throws Exception {
        QueueRecoveryStore store = store();
        String old = store.bind(KEY, () -> true);
        store.write(KEY, old, 1, items("sent", "other"));
        store.release(old);
        String current = store.bind(KEY, () -> true);
        store.markDispatch(KEY, current, 2, "sent");
        assertEquals(items("other"), store.restore(KEY, current, 3, new JsonArray(), sources(old), null));
        JsonArray remaining = store.candidates(KEY, current).get(0).getAsJsonObject().getAsJsonArray("items");
        assertTrue(remaining.get(0).getAsJsonObject().get("dispatching").getAsBoolean());
    }

    @Test
    public void projectProviderIsolationExpiryAndConfirmedDeletion() throws Exception {
        Instant now = Instant.parse("2026-12-02T00:00:00Z");
        QueueRecoveryStore store = new QueueRecoveryStore(temporary.getRoot().toPath(), Clock.fixed(now, ZoneOffset.UTC));
        String old = store.bind(KEY, () -> true);
        store.write(KEY, old, 1, items("a"));
        store.release(old);
        String other = QueueRecoveryStore.sessionKey("other", "codex", "session");
        String owner = store.bind(other, () -> true);
        assertTrue(store.candidates(other, owner).isEmpty());
        QueueRecoveryStore later = new QueueRecoveryStore(temporary.getRoot().toPath(), Clock.fixed(now.plus(Duration.ofDays(8)), ZoneOffset.UTC));
        String expired = later.bind(KEY, () -> true);
        assertTrue(later.candidates(KEY, expired).isEmpty());
        later.write(KEY, expired, 1, items("delete"));
        later.clearSession(KEY);
        String fresh = later.bind(KEY, () -> true);
        assertTrue(later.candidates(KEY, fresh).isEmpty());
        assertThrows(IOException.class, () -> later.write(KEY, expired, 2, items("revive")));
    }

    @Test
    public void cachedAttachmentReferencesSurviveReorderAndAreRemovedOnlyAfterLastReference() throws Exception {
        QueueRecoveryStore store = store();
        String owner = store.bind(KEY, () -> true);
        JsonArray queue = items("first", "second");
        JsonArray attachment = attachments("shared.png", new byte[]{1, 2, 3});
        queue.get(0).getAsJsonObject().add("attachments", attachment.deepCopy());
        queue.get(1).getAsJsonObject().add("attachments", attachment.deepCopy());
        store.write(KEY, owner, 1, queue);
        Path blobs = temporary.getRoot().toPath().resolve(KEY).resolve("blobs");
        String hash;
        try (var paths = Files.list(blobs)) {
            hash = paths.findFirst().orElseThrow().getFileName().toString();
        }
        JsonObject reference = attachment.get(0).getAsJsonObject();
        reference.remove("data");
        reference.addProperty("blobHash", hash);
        JsonArray reduced = items("second");
        reduced.get(0).getAsJsonObject().add("attachments", attachment);
        store.write(KEY, owner, 2, reduced);
        assertTrue(Files.exists(blobs.resolve(hash)));
        assertTrue(store.currentItems(KEY, owner).get(0).getAsJsonObject().getAsJsonArray("attachments").get(0).getAsJsonObject().has("data"));
        store.write(KEY, owner, 3, new JsonArray());
        assertFalse(Files.exists(blobs.resolve(hash)));
        assertThrows(IOException.class, () -> store.write(KEY, owner, 4, reduced));
    }

    @Test
    public void emptyNewPageAndDiscardDoNotConsumeAnotherPagesLiveWork() throws Exception {
        QueueRecoveryStore store = store();
        String old = store.bind(KEY, () -> true);
        store.write(KEY, old, 1, items("old"));
        store.release(old);
        String current = store.bind(KEY, () -> true);
        store.write(KEY, current, 1, new JsonArray());
        assertEquals(1, store.candidates(KEY, current).size());
        store.write(KEY, current, 2, items("new"));
        store.discard(KEY, current, sources(old), null);
        assertTrue(store.candidates(KEY, current).isEmpty());
        assertEquals("new", store.currentItems(KEY, current).get(0).getAsJsonObject().get("id").getAsString());
        String other = store.bind(KEY, () -> true);
        assertThrows(IOException.class, () -> store.discard(KEY, other, sources(current), null));
    }

    @Test
    public void stagedAttachmentsSurviveUnrelatedGcUntilTheOwnerCommits() throws Exception {
        QueueRecoveryStore store = store();
        String owner = store.bind(KEY, () -> true);
        JsonObject uploaded = attachments("picture.png", new byte[]{3, 4, 5}).get(0).getAsJsonObject();
        String hash = store.putAttachment(KEY, owner, uploaded);
        Path blob = temporary.getRoot().toPath().resolve(KEY).resolve("blobs").resolve(hash);
        String other = store.bind(KEY, () -> true);
        store.write(KEY, other, 1, new JsonArray());
        assertTrue(Files.exists(blob));
        JsonArray queue = items("one");
        uploaded.remove("data");
        uploaded.addProperty("blobHash", hash);
        JsonArray references = new JsonArray();
        references.add(uploaded);
        queue.get(0).getAsJsonObject().add("attachments", references);
        store.write(KEY, owner, 1, queue);
        assertTrue(store.currentItems(KEY, owner).get(0).getAsJsonObject().getAsJsonArray("attachments").get(0).getAsJsonObject().has("data"));
        store.write(KEY, owner, 2, new JsonArray());
        assertFalse(Files.exists(blob));
    }

    @Test
    public void abandonedUploadsAreCollectedWithoutDeletingAnotherOwnersStaging() throws Exception {
        QueueRecoveryStore store = store();
        String owner = store.bind(KEY, () -> true);
        String kept = store.putAttachment(KEY, owner, attachments("kept.png", new byte[]{1}).get(0).getAsJsonObject());
        String retired = store.bind(KEY, () -> true);
        String abandoned = store.putAttachment(KEY, retired, attachments("unused.png", new byte[]{2}).get(0).getAsJsonObject());
        store.release(retired);
        store.bind(KEY, () -> true);
        Path blobs = temporary.getRoot().toPath().resolve(KEY).resolve("blobs");
        assertTrue(Files.exists(blobs.resolve(kept)));
        assertFalse(Files.exists(blobs.resolve(abandoned)));
        store.write(KEY, owner, 1, new JsonArray());
        assertFalse(Files.exists(blobs.resolve(kept)));
        assertThrows(IOException.class, () -> store.putAttachment(KEY, retired,
                attachments("stale.png", new byte[]{3}).get(0).getAsJsonObject()));
    }

    private QueueRecoveryStore store() {
        return new QueueRecoveryStore(temporary.getRoot().toPath());
    }

    private static JsonArray items(String... ids) {
        JsonArray result = new JsonArray();
        for (String id : ids) {
            JsonObject item = new JsonObject();
            item.addProperty("id", id);
            item.addProperty("content", "same text");
            item.addProperty("queuedAt", 1234);
            result.add(item);
        }
        return result;
    }

    private static JsonArray attachments(String name, byte[] bytes) {
        JsonObject attachment = new JsonObject();
        attachment.addProperty("id", "image");
        attachment.addProperty("fileName", name);
        attachment.addProperty("mediaType", "image/png");
        attachment.addProperty("data", Base64.getEncoder().encodeToString(bytes));
        JsonArray result = new JsonArray();
        result.add(attachment);
        return result;
    }

    private static JsonArray sources(String owner) {
        JsonArray result = new JsonArray();
        result.add(owner);
        return result;
    }
}
