package com.github.claudecodegui.permission;

import com.github.claudecodegui.session.SessionExecutionOwnership;
import com.github.claudecodegui.session.SessionExecutionState;
import com.intellij.openapi.diagnostic.Logger;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.CompletableFuture;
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
    private volatile CompletableFuture<?> dialog;
    private Runnable onAccepted;
    private boolean discarded;

    PermissionExchange(Path request, boolean acknowledge, SessionExecutionOwnership owner) throws IOException {
        this.owner = owner;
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

    <T> void watch(CompletableFuture<T> future, BiConsumer<T, Throwable> reply) {
        dialog = future;
        future.whenComplete((value, error) -> {
            synchronized (this) {
                if (pending != null && !Files.exists(pending)) {
                    return;
                }
                if (stopped()) {
                    reply.accept(null, new java.util.concurrent.CancellationException());
                } else {
                    reply.accept(value, error);
                }
            }
        });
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
