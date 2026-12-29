package com.github.claudecodegui.permission;

import com.github.claudecodegui.session.SessionExecutionOwnership;
import com.github.claudecodegui.session.SessionExecutionState;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.*;

public class PermissionExchangeDenialTest {
    @Rule public TemporaryFolder directory = new TemporaryFolder();
    private final SessionExecutionState state = new SessionExecutionState();
    private final SessionExecutionOwnership turn = new SessionExecutionOwnership(state, state.beginTurn());
    private final String scope = turn.turn().bindingEpoch() + "/" + turn.turn().turnId();

    private PermissionExchange open(String scope) throws IOException {
        Path file = directory.newFile("request-demo-1.json").toPath();
        return new PermissionExchange(file, true, turn, scope, null);
    }

    @Test
    public void exactScopeCanAnswerBeforeTheWatcherAttaches() throws Exception {
        PermissionExchange exchange = open(scope);
        var published = exchange.denialTarget().thenApply(owner -> {
            assertFalse(Thread.holdsLock(exchange));
            return owner;
        });
        assertFalse(published.toCompletableFuture().isDone());
        exchange.watch(CompletableFuture.completedFuture(7), (value, error) -> assertEquals(7, value.intValue()));
        assertSame(turn, published.toCompletableFuture().getNow(null));
    }

    @Test
    public void aWithdrawnFileCannotAbortAnotherToolOfTheSameTurn() throws Exception {
        PermissionExchange exchange = open(scope);
        CompletableFuture<Integer> decision = new CompletableFuture<>();
        AtomicInteger replies = new AtomicInteger();
        exchange.watch(decision, (value, error) -> replies.incrementAndGet());
        Files.delete(directory.getRoot().toPath().resolve("request-demo-1.json.pending"));

        assertTrue(decision.complete(7));
        assertEquals(0, replies.get());
        assertNull(exchange.denialTarget().toCompletableFuture().getNow(turn));
        assertTrue(state.hasLiveTurn());
    }

    @Test
    public void aMismatchedScopeStillRepliesWithoutAnInterruptTarget() throws Exception {
        PermissionExchange exchange = open("other");
        AtomicInteger replies = new AtomicInteger();
        exchange.watch(CompletableFuture.completedFuture(7), (value, error) -> replies.incrementAndGet());
        assertEquals(1, replies.get());
        assertNull(exchange.denialTarget().toCompletableFuture().getNow(turn));
    }

    @Test
    public void aFreshUnscopedRequestNeedsAcknowledgementAndAnUnambiguousStartTime() {
        long start = state.snapshot().startedAt();
        long received = start + 300;
        String fresh = Instant.ofEpochMilli(received - 1).toString();
        assertTrue(PermissionExchange.isFreshLegacyRequest(true, "", fresh, turn, received));
        assertFalse(PermissionExchange.isFreshLegacyRequest(false, "", fresh, turn, received));
        assertFalse(PermissionExchange.isFreshLegacyRequest(true, "obsolete", fresh, turn, received));
        assertFalse(PermissionExchange.isFreshLegacyRequest(true, null, fresh, turn, received));
        assertFalse(PermissionExchange.isFreshLegacyRequest(true, "", fresh, null, received));
        for (String ambiguous : new String[]{null, "unknown", Instant.ofEpochMilli(start - 1).toString(),
                Instant.ofEpochMilli(start).toString(), Instant.ofEpochMilli(received + 1).toString()}) {
            assertFalse(PermissionExchange.isFreshLegacyRequest(true, "", ambiguous, turn, received));
        }
    }
}
