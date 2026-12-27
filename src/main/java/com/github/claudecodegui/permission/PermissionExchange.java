package com.github.claudecodegui.permission;

import com.github.claudecodegui.session.SessionExecutionOwnership;
import com.github.claudecodegui.session.SessionExecutionState;
import com.github.claudecodegui.session.SessionInteractionScope;
import com.intellij.openapi.diagnostic.Logger;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.DateTimeException;
import java.time.Instant;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.function.BiConsumer;

/**
 * A claimed request lives until Node consumes or cancels it. Only Node can
 * rename .pending to .accepted, so an approval racing Stop cannot grant
 * permission to subsequent calls. Legacy senders have no pending file.
 */
final class PermissionExchange {
    private static final Logger LOG = Logger.getInstance(PermissionExchange.class);
    private final Path pending;
    private final Path accepted;
    private final Path response;
    private final long started = System.currentTimeMillis();
    private final SessionExecutionOwnership owner;
    private final SessionExecutionOwnership denialOwner;
    private final CompletableFuture<SessionExecutionOwnership> delivered = new CompletableFuture<>();
    private volatile CompletableFuture<?> dialog;
    private Runnable onAccepted;
    private boolean discarded;

    PermissionExchange(Path request, boolean acknowledge, SessionExecutionOwnership current,
                       String scope, String timestamp) throws IOException {
        owner = SessionInteractionScope.matches(scope, current) ? current : null;
        denialOwner = isFreshLegacyRequest(acknowledge, scope, timestamp, current, started) ? current : owner;
        String name = request.getFileName().toString();
        pending = acknowledge ? request.resolveSibling(name + ".pending") : null;
        accepted = request.resolveSibling(name + ".accepted");
        response = request.resolveSibling(name.replaceFirst("^(request|ask-user-question|plan-approval)-",
                name.startsWith("request-") ? "response-" : "$1-response-"));
        if (acknowledge) {
            Files.move(request, pending);
        } else {
            Files.delete(request);
        }
    }

    // DSH, Grok and OMP can omit the scope. Keep only the owner captured by this window at claim.
    // The timestamp bounds a legacy denial. It never grants approval or establishes a wait.
    static boolean isFreshLegacyRequest(boolean acknowledge, String scope, String timestamp,
                                        SessionExecutionOwnership current, long receivedAt) {
        if (!acknowledge || !"".equals(scope) || timestamp == null || current == null) {
            return false;
        }
        try {
            long sentAt = Instant.parse(timestamp).toEpochMilli();
            return sentAt > current.state().snapshot().startedAt() && sentAt <= receivedAt;
        } catch (DateTimeException | ArithmeticException invalid) {
            return false;
        }
    }

    CompletionStage<SessionExecutionOwnership> denialTarget() {
        return delivered;
    }

    <T> void watch(CompletableFuture<T> future, BiConsumer<T, Throwable> reply) {
        dialog = future;
        // A decision can arrive even before watch() runs. Publish outside the exchange lock,
        // only after the still-pending request has reached the response writer.
        future.whenComplete((value, error) -> delivered.complete(replyIfPending(value, error, reply)));
    }

    private synchronized <T> SessionExecutionOwnership replyIfPending(T value, Throwable error,
                                                                      BiConsumer<T, Throwable> reply) {
        if (pending != null && !Files.exists(pending)) {
            return null;
        }
        if (stopped()) {
            reply.accept(null, new java.util.concurrent.CancellationException());
            return null;
        }
        reply.accept(value, error);
        return denialOwner;
    }

    synchronized void discardDecision() {
        discarded = true;
        onAccepted = null;
    }

    synchronized void afterAcceptance(Runnable action) {
        if (discarded) {
            return;
        }
        if (pending == null) {
            action.run();
        } else {
            onAccepted = action;
        }
    }

    private boolean stopped() {
        return owner != null && (owner.state().currentTurn() != owner.turn()
                || owner.state().isStopRequested(owner.turn())
                || owner.state().snapshot().outcome() == SessionExecutionState.Outcome.CANCELLED);
    }

    synchronized boolean finished() {
        if (stopped()) {
            discardDecision();
            if (dialog != null) {
                dialog.cancel(false);
            }
        }
        if (Files.exists(pending)
                && System.currentTimeMillis() - started < PermissionRequestWatcher.STALE_SESSION_FILE_MAX_AGE_MS) {
            return false;
        }
        try {
            if (Files.deleteIfExists(accepted) && onAccepted != null) {
                onAccepted.run();
            }
        } catch (IOException e) {
            LOG.warn("Could not consume permission acknowledgement", e);
        } finally {
            close();
        }
        return true;
    }

    synchronized void close() {
        onAccepted = null;
        try {
            Files.deleteIfExists(pending);
            Files.deleteIfExists(accepted);
            Files.deleteIfExists(response);
        } catch (IOException e) {
            LOG.warn("Could not clean up permission exchange", e);
        }
        if (dialog != null) {
            dialog.cancel(false);
        }
    }
}
