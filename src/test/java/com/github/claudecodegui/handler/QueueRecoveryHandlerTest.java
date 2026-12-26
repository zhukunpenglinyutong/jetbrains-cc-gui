package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.queue.QueueRecoveryStore;
import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonArray;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.project.Project;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.lang.reflect.Proxy;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.Queue;
import java.util.concurrent.AbstractExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

public class QueueRecoveryHandlerTest {
    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    @Test
    public void nullSessionIdentityMigratesToTheSameNativeThreadWithItsRevision() {
        Fixture fixture = fixture(null);
        String owner = fixture.bind(null).get("owner").getAsString();
        JsonObject write = fixture.request("write", owner);
        write.addProperty("revision", 4);
        write.add("items", items());
        assertTrue(fixture.send(write).get("ok").getAsBoolean());
        // The SDK's first ID preserves the runtime epoch. A history switch rotates it.
        fixture.session.getState().setSessionId("native-thread");
        JsonObject migrated = fixture.bind(owner);
        assertEquals(owner, migrated.get("owner").getAsString());
        assertEquals(4, migrated.get("revision").getAsInt());
        assertEquals(items(), fixture.send(fixture.request("list", owner)).get("items"));
    }

    @Test
    public void retrySkipsAnExpiredStoreLeaseEvenWhenThePageIsAlive() {
        QueueRecoveryStore store = new QueueRecoveryStore(temporary.getRoot().toPath());
        Fixture fixture = new Fixture(store, "native-thread");
        String old = fixture.bind(null).get("owner").getAsString();
        store.release(old);
        assertEquals("STALE_BINDING", fixture.send(fixture.request("list", old)).get("error").getAsString());
        JsonObject fresh = fixture.bind(null);
        assertTrue(fresh.get("ok").getAsBoolean());
        String owner = fresh.get("owner").getAsString();
        assertNotEquals(old, owner);
        assertTrue(fixture.send(fixture.request("list", owner)).get("ok").getAsBoolean());
    }

    @Test
    public void newPageOnTheSameHandlerRetiresTheOldPageAndKeepsItsTasks() {
        Fixture fixture = fixture("native-thread");
        String old = fixture.bind(null).get("owner").getAsString();
        JsonObject write = fixture.request("write", old);
        write.addProperty("revision", 1);
        write.add("items", items());
        fixture.send(write);
        assertEquals(old, fixture.bind(old).get("owner").getAsString());
        assertEquals(old, fixture.bind(null).get("owner").getAsString());
        fixture.page.incrementAndGet();
        JsonObject rebound = fixture.bind(old);
        assertNotEquals(old, rebound.get("owner").getAsString());
        assertEquals(1, rebound.getAsJsonArray("candidates").size());
        assertEquals("STALE_BINDING", fixture.send(write).get("error").getAsString());
    }

    @Test
    public void newPageKeepsProvisionalTasksWhenTheFirstIdArrivesBeforeRebinding() {
        verifyProvisionalRecovery(true);
    }

    @Test
    public void newPageKeepsProvisionalTasksWhenTheFirstIdArrivesAfterRebinding() {
        verifyProvisionalRecovery(false);
    }

    private void verifyProvisionalRecovery(boolean idBeforeBind) {
        Fixture fixture = fixture(null);
        String old = fixture.bind(null).get("owner").getAsString();
        JsonObject write = fixture.request("write", old);
        JsonArray saved = items();
        JsonObject task = saved.get(0).getAsJsonObject();
        task.addProperty("verifyPending", true);
        task.addProperty("dispatching", true);
        task.add("attachments", JsonParser.parseString(
                "[{\"id\":\"image\",\"fileName\":\"p.png\",\"mediaType\":\"image/png\",\"data\":\"AQI=\"}]"));
        write.addProperty("revision", 4);
        write.add("items", saved);
        assertTrue(fixture.send(write).get("ok").getAsBoolean());

        fixture.page.incrementAndGet();
        String current = null;
        if (!idBeforeBind) {
            JsonObject provisional = fixture.bind(null);
            current = provisional.get("owner").getAsString();
            assertNotEquals(old, current);
            assertEquals(1, provisional.getAsJsonArray("candidates").size());
            assertEquals("STALE_BINDING", fixture.send(write).get("error").getAsString());
        }
        fixture.session.getState().setSessionId("native-thread");
        JsonObject rebound = fixture.bind(current);
        String owner = rebound.get("owner").getAsString();
        assertNotEquals(old, owner);
        if (current != null) {
            assertEquals(current, owner);
        }
        assertEquals("STALE_BINDING", fixture.send(fixture.request("list", old)).get("error").getAsString());
        assertEquals(1, rebound.getAsJsonArray("candidates").size());
        JsonObject candidate = rebound.getAsJsonArray("candidates").get(0).getAsJsonObject();
        assertEquals(old, candidate.get("owner").getAsString());
        assertEquals(4, candidate.get("revision").getAsInt());
        JsonObject pending = candidate.getAsJsonArray("items").get(0).getAsJsonObject();
        assertTrue(pending.get("verifyPending").getAsBoolean());
        assertTrue(pending.get("dispatching").getAsBoolean());

        // A fresh handler can only find the saved record under the permanent session key.
        fixture.handler.dispose();
        fixture.executor.drain();
        Fixture reopened = fixture("native-thread");
        String newOwner = reopened.bind(null).get("owner").getAsString();
        verifyRetryWithAttachment(reopened, newOwner, old, saved);
    }

    private static void verifyRetryWithAttachment(Fixture fixture, String owner, String old, JsonArray saved) {
        JsonObject retry = fixture.request("retryItem", owner);
        JsonArray sources = new JsonArray();
        sources.add(old);
        retry.add("sourceOwners", sources);
        retry.add("items", new JsonArray());
        retry.addProperty("revision", 1);
        retry.addProperty("itemId", "task");
        saved.get(0).getAsJsonObject().remove("dispatching");
        assertEquals(saved, fixture.send(retry).getAsJsonArray("items"));
    }

    @Test
    public void aNewRuntimeCannotClaimThePreviousProvisionalQueue() {
        Fixture fixture = fixture(null);
        String old = fixture.bind(null).get("owner").getAsString();
        JsonObject write = fixture.request("write", old);
        write.addProperty("revision", 1);
        write.add("items", items());
        assertTrue(fixture.send(write).get("ok").getAsBoolean());
        fixture.page.incrementAndGet();
        fixture.session.setSessionInfo("another-thread", "/fixture");
        assertTrue(fixture.bind(old).getAsJsonArray("candidates").isEmpty());
    }

    @Test
    public void queuedWriteFromTheOldSessionCannotMutateTheNewSession() {
        Fixture fixture = fixture("old-thread");
        String owner = fixture.bind(null).get("owner").getAsString();
        JsonObject write = fixture.request("write", owner);
        write.addProperty("revision", 1);
        write.add("items", items());
        fixture.handler.handle("queue_recovery", write.toString());
        fixture.context.setSession(session("new-thread"));
        fixture.executor.drain();
        assertEquals("STALE_BINDING", fixture.last().get("error").getAsString());
        JsonObject request = fixture.request("bind", null);
        request.addProperty("sessionId", "new-thread");
        assertTrue(fixture.send(request).getAsJsonArray("candidates").isEmpty());
    }

    @Test
    public void sessionReplacementRetiresTheOldOwnerWithoutAnotherBridgeRequest() {
        Fixture fixture = fixture("old-thread");
        String owner = fixture.bind(null).get("owner").getAsString();
        JsonObject write = fixture.request("write", owner);
        write.addProperty("revision", 1);
        write.add("items", items());
        assertTrue(fixture.send(write).get("ok").getAsBoolean());

        fixture.context.setSession(session("other-thread"));
        fixture.executor.drain();
        // Reattaching the old object cannot revive its retired owner.
        fixture.context.setSession(fixture.session);
        JsonObject rebound = fixture.bind(owner);
        assertNotEquals(owner, rebound.get("owner").getAsString());
        JsonObject candidate = rebound.getAsJsonArray("candidates").get(0).getAsJsonObject();
        assertEquals(owner, candidate.get("owner").getAsString());
        assertEquals(items(), candidate.get("items"));
    }

    @Test
    public void dispatchMarkerUpdatesOnlyTheSavedRowEvenAfterAnUnwritableSnapshot() {
        Fixture fixture = fixture("native-thread");
        String owner = fixture.bind(null).get("owner").getAsString();
        JsonObject write = fixture.request("write", owner);
        write.addProperty("revision", 1);
        JsonArray saved = items();
        JsonObject other = saved.get(0).getAsJsonObject().deepCopy();
        other.addProperty("id", "other");
        saved.add(other);
        write.add("items", saved);
        assertTrue(fixture.send(write).get("ok").getAsBoolean());

        write.addProperty("revision", 2);
        write.add("items", JsonNull.INSTANCE);
        assertFalse(fixture.send(write).get("ok").getAsBoolean());
        JsonObject marker = fixture.request("markDispatch", owner);
        marker.addProperty("revision", 3);
        marker.addProperty("itemId", "task");
        assertTrue(fixture.send(marker).get("ok").getAsBoolean());
        write.add("items", saved);
        assertEquals("STALE_REVISION", fixture.send(write).get("error").getAsString());
        assertEquals("STALE_REVISION", fixture.send(marker).get("error").getAsString());

        fixture.page.incrementAndGet();
        JsonObject reopened = fixture.bind(null);
        JsonObject candidate = reopened.getAsJsonArray("candidates").get(0).getAsJsonObject();
        assertTrue(candidate.getAsJsonArray("items").get(0).getAsJsonObject().get("dispatching").getAsBoolean());
        JsonObject restore = fixture.request("restore", reopened.get("owner").getAsString());
        JsonArray sources = new JsonArray();
        sources.add(owner);
        restore.add("sourceOwners", sources);
        restore.add("items", new JsonArray());
        restore.addProperty("revision", 1);
        JsonArray restored = fixture.send(restore).getAsJsonArray("items");
        assertEquals(1, restored.size());
        assertEquals(other, restored.get(0));
    }

    @Test
    public void bulkRestoreLeavesRowsWithMissingClientConfirmationForExplicitRetry() {
        Fixture fixture = fixture("native-thread");
        String old = fixture.bind(null).get("owner").getAsString();
        JsonObject write = fixture.request("write", old);
        JsonArray saved = items();
        JsonObject pending = saved.get(0).getAsJsonObject().deepCopy();
        pending.addProperty("id", "pending");
        saved.add(pending);
        write.add("items", saved);
        write.addProperty("revision", 1);
        assertTrue(fixture.send(write).get("ok").getAsBoolean());
        fixture.page.incrementAndGet();
        String current = fixture.bind(null).get("owner").getAsString();
        JsonObject restore = fixture.request("restore", current);
        restore.addProperty("revision", 1);
        restore.add("items", new JsonArray());
        JsonArray owners = new JsonArray();
        owners.add(old);
        restore.add("sourceOwners", owners);
        JsonArray selection = new JsonArray();
        selection.add("pending");
        restore.add("requestedIds", selection);
        JsonObject reply = fixture.send(restore);
        JsonArray restored = reply.getAsJsonArray("items");
        assertEquals(1, restored.size());
        assertEquals(pending, restored.get(0));
        assertEquals(items(), reply.getAsJsonArray("candidates").get(0).getAsJsonObject().get("items"));
    }

    @Test
    public void invalidSnapshotsReturnCorrelatedErrorsAndDisposalIsIdempotent() {
        Fixture fixture = fixture("native-thread");
        String owner = fixture.bind(null).get("owner").getAsString();
        JsonObject write = fixture.request("write", owner);
        write.addProperty("revision", 1);
        write.add("items", JsonNull.INSTANCE);
        JsonObject response = fixture.send(write);
        assertFalse(response.get("ok").getAsBoolean());
        assertEquals(write.get("requestId"), response.get("requestId"));
        assertTrue(response.get("error").getAsString().matches("[A-Z_]+"));
        fixture.handler.dispose();
        fixture.handler.dispose();
        fixture.executor.drain();
        assertTrue(fixture.executor.isShutdown());
        assertTrue(fixture.handler.handle("queue_recovery", fixture.request("bind", null).toString()));
        assertFalse(fixture.handler.handle("unrelated", "{}"));
    }

    private Fixture fixture(String sessionId) {
        return new Fixture(new QueueRecoveryStore(temporary.getRoot().toPath()), sessionId);
    }

    private static ClaudeSession session(String id) {
        ClaudeSession session = new ClaudeSession(null, null, null, null);
        session.setProvider("codex");
        session.setSessionInfo(id, "/fixture");
        return session;
    }

    private static JsonArray items() {
        JsonObject item = new JsonObject();
        item.addProperty("id", "task");
        item.addProperty("content", "queued task");
        item.addProperty("queuedAt", 123);
        JsonArray items = new JsonArray();
        items.add(item);
        return items;
    }

    private static final class Fixture {
        private final AtomicInteger page = new AtomicInteger();
        private final List<String> scripts = new ArrayList<>();
        private final ManualExecutor executor = new ManualExecutor();
        private final HandlerContext context;
        private final ClaudeSession session;
        private final QueueRecoveryHandler handler;

        Fixture(QueueRecoveryStore store, String sessionId) {
            Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                    (proxy, method, arguments) -> switch (method.getName()) {
                        case "getBasePath" -> "/fixture";
                        case "isDisposed" -> false;
                        default -> null;
                    });
            context = new HandlerContext(project, null, null, null, new HandlerContext.JsCallback() {
                @Override
                public void callJavaScript(String name, String... args) {
                }

                @Override
                public String escapeJs(String value) {
                    return value;
                }

                @Override
                public HandlerContext.JsSender captureJavaScriptExecutor() {
                    int capturedPage = page.get();
                    return script -> {
                        if (capturedPage != page.get()) {
                            return false;
                        }
                        if (!"void 0;".equals(script)) {
                            scripts.add(script);
                        }
                        return true;
                    };
                }
            });
            session = session(sessionId);
            context.setSession(session);
            context.setCurrentProvider("codex");
            handler = new QueueRecoveryHandler(context, store, executor);
        }

        JsonObject request(String action, String owner) {
            JsonObject request = new JsonObject();
            request.addProperty("requestId", "request-" + scripts.size());
            request.addProperty("action", action);
            request.addProperty("provider", "codex");
            request.addProperty("sessionId", session.getSessionId());
            if (owner != null) {
                request.addProperty("owner", owner);
            }
            return request;
        }

        JsonObject bind(String owner) {
            return send(request("bind", owner));
        }

        JsonObject send(JsonObject request) {
            handler.handle("queue_recovery", request.toString());
            executor.drain();
            return last();
        }

        JsonObject last() {
            String script = scripts.get(scripts.size() - 1);
            return JsonParser.parseString(script.substring(script.indexOf("detail:") + 7, script.length() - 4)).getAsJsonObject();
        }
    }

    private static final class ManualExecutor extends AbstractExecutorService {
        private final Queue<Runnable> tasks = new ArrayDeque<>();
        private boolean shutdown;

        void drain() {
            while (!tasks.isEmpty()) {
                tasks.remove().run();
            }
        }

        @Override
        public void shutdown() {
            shutdown = true;
        }

        @Override
        public List<Runnable> shutdownNow() {
            shutdown();
            List<Runnable> queued = new ArrayList<>(tasks);
            tasks.clear();
            return queued;
        }

        @Override
        public boolean isShutdown() {
            return shutdown;
        }

        @Override
        public boolean isTerminated() {
            return shutdown && tasks.isEmpty();
        }

        @Override
        public boolean awaitTermination(long timeout, TimeUnit unit) {
            return isTerminated();
        }

        @Override
        public void execute(Runnable command) {
            tasks.add(command);
        }
    }
}
