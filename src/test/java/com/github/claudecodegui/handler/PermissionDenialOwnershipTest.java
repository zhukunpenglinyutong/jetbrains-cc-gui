package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.permission.PermissionRequest;
import com.github.claudecodegui.permission.PermissionService;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionExecutionOwnership;
import com.github.claudecodegui.session.SessionExecutionState;
import com.github.claudecodegui.session.SessionInteractionScope;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.After;
import org.junit.Test;

import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.*;

public class PermissionDenialOwnershipTest {
    private static final int DENY = PermissionService.PermissionResponse.DENY.getValue();

    private final Fixture fixture = new Fixture();

    @After
    public void retireTestSessions() {
        fixture.handler.clearPendingRequests();
        retire(fixture.session);
        if (fixture.context.getSession() != fixture.session) {
            retire(fixture.context.getSession());
        }
    }

    private static void retire(ClaudeSession session) {
        session.getState().setBusy(false);
        session.getState().getExecutionState().rebind();
    }

    private static final class Fixture implements HandlerContext.JsCallback {
        final HandlerContext context = new HandlerContext(null, null, null, null, this);
        final ClaudeSession session = new ClaudeSession(null, null, null, Map.of());
        final PermissionHandler handler = new PermissionHandler(context, (task, seconds) -> () -> { },
                Runnable::run, () -> { }, () -> { });
        JsonObject dialog;
        int interrupts;
        int decisions;
        boolean locked;

        Fixture() {
            context.setSession(session);
            session.getState().beginTurn();
            handler.setPermissionDeniedCallback(() -> {
                interrupts++;
                locked = Thread.holdsLock(session.getState().getMessageStateLock());
            });
        }

        @Override
        public void callJavaScript(String name, String... args) { }

        @Override
        public String escapeJs(String value) {
            if (value.startsWith("{") && value.contains("\"toolName\"")) {
                dialog = JsonParser.parseString(value).getAsJsonObject();
            }
            return value;
        }

        CompletableFuture<Integer> show() {
            return handler.showFrontendPermissionDialog("Bash", new JsonObject(), "tool");
        }

        PermissionRequest legacy() {
            PermissionRequest request = session.getPermissionManager().createRequest(
                    "channel", "Bash", Map.of(), null, null);
            handler.showPermissionDialog(request);
            return request;
        }

        void deny() {
            assertNotNull(dialog);
            dialog.addProperty("allow", false);
            dialog.addProperty("remember", false);
            dialog.addProperty("rejectMessage", "stop this tool");
            assertTrue(handler.handle("permission_decision", dialog.toString()));
            decisions++;
        }

        CompletableFuture<Integer> fromFile(SessionExecutionOwnership correlation) {
            String scope = correlation == null ? "" :
                    correlation.turn().bindingEpoch() + "/" + correlation.turn().turnId();
            return SessionInteractionScope.forFileRequest(scope, session.getState().currentExecutionOwnership(), this::show);
        }
    }

    @Test
    public void exactFileOwnerIsInterruptedOnceUnderTheTurnLock() {
        CompletableFuture<Integer> decision = fixture.fromFile(fixture.session.getState().currentExecutionOwnership());
        fixture.deny();
        fixture.deny();
        assertEquals(DENY, decision.join().intValue());
        assertEquals(1, fixture.interrupts);
        assertTrue(fixture.locked);
    }

    @Test
    public void previousPopupCanAnswerItsOwnRequestWithoutStoppingANewTurn() {
        CompletableFuture<Integer> decision = fixture.show();
        fixture.session.getState().beginTurn();
        fixture.deny();
        assertEquals(DENY, decision.join().intValue());
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void completingTheDecisionCanSynchronouslyBeginTheNextTurn() {
        CompletableFuture<Integer> decision = fixture.show();
        CompletableFuture<Void> next = decision.thenRun(fixture.session.getState()::beginTurn);
        fixture.deny();
        next.join();
        assertEquals(DENY, decision.join().intValue());
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void completingTheDecisionCanReplaceTheSession() {
        ClaudeSession replacement = new ClaudeSession(null, null, null, Map.of());
        replacement.getState().beginTurn();
        CompletableFuture<Void> replaced = fixture.show().thenRun(() -> fixture.context.setSession(replacement));
        fixture.deny();
        replaced.join();
        assertSame(replacement, fixture.context.getSession());
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void cancellationWinsEvenIfThePageRepliesBeforeCancellationCleanup() {
        CompletableFuture<Integer> decision = fixture.show();
        // Re-enter while completion callbacks are draining, before pending cleanup finishes.
        CompletableFuture<Integer> replied = decision.whenComplete((value, error) -> fixture.deny());
        assertTrue(decision.cancel(false));
        assertTrue(replied.isCompletedExceptionally());
        assertEquals(1, fixture.decisions);
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void anOldFileRequestCannotClaimANewExecutionAtShowTime() {
        SessionExecutionOwnership old = fixture.session.getState().currentExecutionOwnership();
        fixture.session.getState().beginTurn();
        CompletableFuture<Integer> decision = fixture.fromFile(old);
        fixture.deny();
        assertEquals(DENY, decision.join().intValue());
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void aFileWithoutCorrelationStillGetsItsReply() {
        CompletableFuture<Integer> decision = fixture.fromFile(null);
        fixture.deny();
        assertEquals(DENY, decision.join().intValue());
        assertEquals(0, fixture.interrupts);
    }

    private void checkUnscopedFile(String provider, int expectedInterrupts) {
        fixture.session.setProvider(provider);
        fixture.session.getState().beginTurn();
        SessionExecutionOwnership claimed = fixture.session.getState().currentExecutionOwnership();
        // An idle runtime can emit an unscoped file after the successor has started.
        CompletableFuture<Integer> decision = SessionInteractionScope.forFileRequest(
                "", claimed, CompletableFuture.completedFuture(claimed), fixture::show);
        fixture.deny();
        assertEquals(DENY, decision.join().intValue());
        assertEquals(provider, expectedInterrupts, fixture.interrupts);
    }

    @Test
    public void aFreshTimestampCannotReplaceARequiredScope() {
        for (String provider : new String[]{"claude", "gemini", "codex", "zcode", "opencode"}) {
            checkUnscopedFile(provider, 0);
        }
    }

    @Test
    public void knownUnscopedProvidersCanStillInterruptTheirOwnTurn() {
        checkUnscopedFile("dsh", 1);
        checkUnscopedFile("grok", 2);
        checkUnscopedFile("omp", 3);
    }

    @Test
    public void queuedDeliveryCannotTransferToAnUnscopedProvider() {
        SessionExecutionOwnership old = fixture.session.getState().currentExecutionOwnership();
        CompletableFuture<SessionExecutionOwnership> delivered = new CompletableFuture<>();
        CompletableFuture<Integer> decision = SessionInteractionScope.forFileRequest("", old, delivered, fixture::show);
        fixture.deny();
        fixture.session.setProvider("grok");
        fixture.session.getState().beginTurn();
        delivered.complete(old);
        assertEquals(DENY, decision.join().intValue());
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void denialAfterStopDoesNotIssueASecondInterrupt() {
        CompletableFuture<Integer> decision = fixture.show();
        SessionExecutionOwnership owner = fixture.session.getState().currentExecutionOwnership();
        owner.state().activity(owner.turn(), SessionExecutionState.Phase.STOPPING);
        fixture.deny();
        assertEquals(DENY, decision.join().intValue());
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void legacyPermissionResolvesTheOriginalRequestAndInterruptsOnce() {
        PermissionRequest request = fixture.legacy();
        fixture.deny();
        fixture.deny();
        PermissionRequest.PermissionResult result = request.getResultFuture().join();
        assertEquals(PermissionRequest.PermissionResult.Behavior.DENY, result.getBehavior());
        assertEquals("stop this tool", result.getMessage());
        assertTrue(result.isInterrupt());
        assertEquals(1, fixture.interrupts);
        assertTrue(fixture.locked);
    }

    @Test
    public void legacyCompletionCannotInterruptASynchronouslyStartedSuccessor() {
        PermissionRequest request = fixture.legacy();
        CompletableFuture<Void> next = request.getResultFuture().thenRun(fixture.session.getState()::beginTurn);
        fixture.deny();
        next.join();
        assertTrue(request.getResultFuture().join().isInterrupt());
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void legacyCancellationAlsoWinsWhileItsCallbacksAreDraining() {
        PermissionRequest request = fixture.legacy();
        request.getResultFuture().whenComplete((value, error) -> fixture.deny());
        assertTrue(request.getResultFuture().cancel(false));
        assertEquals(1, fixture.decisions);
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void aSupersededLegacyChannelCannotInterruptItsReplacement() {
        PermissionRequest old = fixture.legacy();
        PermissionRequest current = fixture.session.getPermissionManager().createRequest("channel", "Bash", Map.of(), null, null);
        fixture.deny();
        assertTrue(old.getResultFuture().join().isInterrupt());
        assertFalse(current.getResultFuture().isDone());
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void theWindowReceivesTheValidatedSession() {
        AtomicReference<ClaudeSession> received = new AtomicReference<>();
        fixture.handler.setSessionPermissionDeniedCallback(received::set);
        CompletableFuture<Integer> decision = fixture.show();
        fixture.deny();
        assertEquals(DENY, decision.join().intValue());
        assertSame(fixture.session, received.get());
    }

    @Test
    public void anEdtQueuedLegacyDialogKeepsItsOriginalTurn() {
        PermissionRequest request = fixture.session.getPermissionManager().createRequest(
                "channel", "Bash", Map.of(), null, null);
        Runnable show = fixture.handler.preparePermissionDialog(request);
        fixture.session.getState().beginTurn();
        show.run();
        fixture.deny();
        assertTrue(request.getResultFuture().join().isInterrupt());
        assertEquals(0, fixture.interrupts);
        assertEquals(0, fixture.session.getState().getExecutionSnapshot().pendingInteractionCount());
    }

    @Test
    public void approvalStillResolvesAndRemembersTheCurrentLegacyTool() {
        PermissionRequest request = fixture.legacy();
        fixture.dialog.addProperty("allow", true);
        fixture.dialog.addProperty("remember", true);
        assertTrue(fixture.handler.handle("permission_decision", fixture.dialog.toString()));
        assertEquals(PermissionRequest.PermissionResult.Behavior.ALLOW, request.getResultFuture().join().getBehavior());
        PermissionRequest next = fixture.session.getPermissionManager().createRequest(
                "another", "Bash", Map.of("different", true), null, null);
        assertTrue(next.getResultFuture().isDone());
        assertEquals(PermissionRequest.PermissionResult.Behavior.ALLOW, next.getResultFuture().join().getBehavior());
        assertEquals(0, fixture.interrupts);
    }

    @Test
    public void aFinishedExecutionCannotBeInterruptedAgain() {
        CompletableFuture<Integer> decision = fixture.show();
        SessionExecutionOwnership execution = fixture.session.getState().currentExecutionOwnership();
        execution.state().finish(execution.turn(), SessionExecutionState.Outcome.CANCELLED);
        fixture.deny();
        assertEquals(DENY, decision.join().intValue());
        assertEquals(0, fixture.interrupts);
    }
}
