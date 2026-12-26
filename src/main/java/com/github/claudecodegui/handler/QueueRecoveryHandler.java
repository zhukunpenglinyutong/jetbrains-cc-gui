package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.queue.QueueRecoveryStore;
import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.application.PathManager;
import com.intellij.util.concurrency.AppExecutorUtil;

import java.io.IOException;
import java.nio.file.Path;
import java.util.Collection;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.function.BooleanSupplier;

/** Correlated, page-bound queue-cache requests. Disk work never runs on the EDT or JCEF thread. */
public final class QueueRecoveryHandler extends BaseMessageHandler {
    private final QueueRecoveryStore store;
    private final ExecutorService executor;
    // One handler belongs to one chat window. Its queue can outlive the current page's lease.
    private Binding binding;
    private volatile boolean disposed;

    private record Scope(ClaudeSession session, String provider, String epoch) { }
    private record Binding(String owner, String key, String sessionId, Scope scope) { }

    private static final class GlobalStore {
        private static final QueueRecoveryStore INSTANCE = new QueueRecoveryStore(Path.of(PathManager.getSystemPath(), "ccgui", "queue-recovery"));
    }

    public QueueRecoveryHandler(HandlerContext context) {
        this(context, GlobalStore.INSTANCE, AppExecutorUtil.createBoundedApplicationPoolExecutor("CC GUI queue recovery", 1));
    }

    QueueRecoveryHandler(HandlerContext context, QueueRecoveryStore store, ExecutorService executor) {
        super(context);
        this.store = store;
        this.executor = executor;
        context.setSessionChanged(this::retireReplacedSessions);
    }

    @Override
    public String[] getSupportedTypes() {
        return new String[]{"queue_recovery"};
    }

    @Override
    public synchronized boolean handle(String type, String content) {
        if (!"queue_recovery".equals(type)) {
            return false;
        }
        HandlerContext.JsSender reply = context.captureJavaScriptExecutor();
        ClaudeSession session = context.getSession();
        String provider = context.getCurrentProvider();
        Scope scope = new Scope(session, provider, session == null ? null : session.getRuntimeSessionEpoch());
        Object browser = context.getBrowser();
        if (disposed || context.isDisposed() || content == null) {
            return true;
        }
        BooleanSupplier alive = () -> !disposed && !context.isDisposed() && !context.getProject().isDisposed()
                && session != null && context.getSession() == session && context.getBrowser() == browser
                && Objects.equals(session.getRuntimeSessionEpoch(), scope.epoch())
                && Objects.equals(context.getCurrentProvider(), provider) && reply.send("void 0;");
        executor.execute(() -> process(content, scope, alive, reply));
        return true;
    }

    private void process(String content, Scope scope, BooleanSupplier alive, HandlerContext.JsSender reply) {
        JsonObject response = new JsonObject();
        try {
            JsonObject request = JsonParser.parseString(content).getAsJsonObject();
            String requestId = nullable(request, "requestId");
            if (requestId == null || !requestId.matches("[A-Za-z0-9._:-]{1,128}")) {
                throw new IllegalStateException("INVALID_REQUEST");
            }
            response.addProperty("requestId", requestId);
            if (content.length() > 64 * 1024 * 1024) {
                throw new IllegalStateException("QUEUE_QUOTA_EXCEEDED");
            }
            String requestedSession = nullable(request, "sessionId");
            if (!alive.getAsBoolean() || !Objects.equals(scope.provider(), nullable(request, "provider"))
                    || !Objects.equals(scope.session().getSessionId(), requestedSession)) {
                throw new IllegalStateException("STALE_BINDING");
            }
            String action = request.get("action").getAsString();
            String owner = nullable(request, "owner");
            String project = context.getProject().getBasePath();
            if (project == null) {
                throw new IllegalStateException("STALE_BINDING");
            }
            if ("bind".equals(action)) {
                BooleanSupplier boundAlive = () -> alive.getAsBoolean()
                        && (requestedSession == null || Objects.equals(scope.session().getSessionId(), requestedSession));
                binding = bind(project, scope, requestedSession, owner, boundAlive);
                owner = binding.owner();
                response.addProperty("owner", owner);
                response.addProperty("revision", store.revision(binding.key(), owner));
            } else {
                if (binding == null || !binding.owner().equals(owner) || !binding.scope().equals(scope)
                        || !Objects.equals(binding.sessionId(), requestedSession)) {
                    throw new IllegalStateException("STALE_BINDING");
                }
                switch (action) {
                    case "putAttachment" -> response.addProperty("blobHash",
                            store.putAttachment(binding.key(), owner, request.getAsJsonObject("attachment")));
                    case "write" -> store.write(binding.key(), owner, request.get("revision").getAsLong(), request.getAsJsonArray("items"));
                    case "markDispatch" -> store.markDispatch(binding.key(), owner, request.get("revision").getAsLong(),
                            request.get("itemId").getAsString());
                    case "restore", "retryItem" -> response.add("items", store.restore(binding.key(), owner,
                            request.get("revision").getAsLong(), request.getAsJsonArray("items"), sources(request),
                            "retryItem".equals(action) ? request.get("itemId").getAsString() : null,
                            request.getAsJsonArray("requestedIds")));
                    case "discard" -> store.discard(binding.key(), owner, sources(request), nullable(request, "itemId"));
                    case "list" -> {
                        response.add("items", store.currentItems(binding.key(), owner));
                        response.addProperty("revision", store.revision(binding.key(), owner));
                    }
                    default -> throw new IllegalStateException("INVALID_REQUEST");
                }
            }
            try {
                response.add("candidates", store.candidates(binding.key(), owner));
            } catch (IOException error) {
                // A failed refresh cannot undo an already committed restore.
                if (!response.has("items")) {
                    throw error;
                }
            }
            response.addProperty("ok", true);
        } catch (Exception error) {
            response.addProperty("ok", false);
            String message = error.getMessage();
            response.addProperty("error", message != null && message.matches("[A-Z_]{3,48}") ? message : "QUEUE_STORAGE_FAILED");
        }
        reply.send("window.dispatchEvent(new CustomEvent('queue-recovery-response',{detail:" + response + "}));");
    }

    private Binding bind(String project, Scope scope, String sessionId, String requestedOwner,
                         BooleanSupplier alive) throws IOException {
        Binding previous = binding;
        boolean sameQueue = previous != null && previous.scope().equals(scope)
                && (previous.sessionId() == null || previous.sessionId().equals(sessionId));
        String key = sameQueue ? previous.key() : QueueRecoveryStore.sessionKey(project, scope.provider(),
                sessionId == null ? "provisional-" + UUID.randomUUID() : sessionId);
        // A replacement page shares the provisional key, never the retired page's write authority.
        boolean reuse = sameQueue && store.isAlive(previous.owner());
        if (reuse && requestedOwner != null && !previous.owner().equals(requestedOwner)) {
            throw new IllegalStateException("STALE_BINDING");
        }
        String owner = reuse ? previous.owner() : store.bind(key, alive);
        if (sameQueue && previous.sessionId() == null && sessionId != null) {
            String target = QueueRecoveryStore.sessionKey(project, scope.provider(), sessionId);
            try {
                store.migrate(owner, key, target, alive);
            } catch (IOException | RuntimeException failure) {
                if (!reuse) {
                    store.release(owner);
                }
                throw failure;
            }
            key = target;
        }
        if (!reuse && previous != null) {
            store.release(previous.owner());
        }
        return new Binding(owner, key, sessionId, scope);
    }

    private static JsonArray sources(JsonObject request) {
        JsonArray sources = request.getAsJsonArray("sourceOwners");
        return sources == null ? new JsonArray() : sources;
    }

    public static void clearDeleted(String project, String provider, Collection<String> sessionIds) {
        if (project == null || provider == null) {
            return;
        }
        for (String sessionId : sessionIds) {
            try {
                GlobalStore.INSTANCE.clearSession(QueueRecoveryStore.sessionKey(project, provider, sessionId));
            } catch (IOException error) {
                com.intellij.openapi.diagnostic.Logger.getInstance(QueueRecoveryHandler.class)
                        .warn("Could not clear deleted session queue cache", error);
            }
        }
    }

    private static String nullable(JsonObject request, String name) {
        return request.has(name) && !request.get(name).isJsonNull() ? request.get(name).getAsString() : null;
    }

    private synchronized void retireReplacedSessions() {
        if (disposed) {
            return;
        }
        executor.execute(() -> {
            if (binding != null && binding.scope().session() != context.getSession()) {
                releaseBinding();
            }
        });
    }

    private void releaseBinding() {
        if (binding != null) {
            store.release(binding.owner());
            binding = null;
        }
    }

    public synchronized void dispose() {
        if (disposed) {
            return;
        }
        disposed = true;
        context.setSessionChanged(null);
        executor.execute(this::releaseBinding);
        executor.shutdown();
    }
}
