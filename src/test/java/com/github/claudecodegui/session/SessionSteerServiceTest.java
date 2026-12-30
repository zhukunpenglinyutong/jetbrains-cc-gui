package com.github.claudecodegui.session;

import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.pi.PiCliBridge;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Pins the steer orchestration: every attempt settles exactly one receipt, a
 * reject releases the attempt id for a re-steer (R2-1), and a pending attempt
 * never outlives the session it was injected into.
 */
public class SessionSteerServiceTest {

    private static final String SESSION_ID = "session-1";

    /** An accepted daemon answer becomes an accepted receipt. */
    @Test
    public void acceptedDispatchPublishesAcceptedReceipt() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = accepted("steer-1", "uuid-1");
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", SESSION_ID, "epoch-1", "steer-1", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals(1, receipts.size());
        JsonObject receipt = receipts.get(0);
        assertEquals("steer-1", receipt.get("steerId").getAsString());
        assertEquals(SESSION_ID, receipt.get("sessionId").getAsString());
        assertEquals(SteerReceiptMapper.ACCEPTED, receipt.get("status").getAsString());
        assertEquals("uuid-1", receipt.get("steerUuid").getAsString());
        assertFalse(receipt.has("reason"));
    }

    /** The request reaches the bridge with the bound session identity. */
    @Test
    public void dispatchCarriesSessionIdentityAndSteerId() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = accepted("steer-2", "uuid-2");
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        List<ClaudeSession.Attachment> attachments = new ArrayList<>();
        attachments.add(new ClaudeSession.Attachment("a.png", "image/png", "AAAA"));

        service.steer("claude", SESSION_ID, "epoch-7", "steer-2", "use the other file", attachments)
                .get(5, TimeUnit.SECONDS);

        assertEquals("steer-2", bridge.steerId.get());
        assertEquals("use the other file", bridge.text.get());
        assertEquals(SESSION_ID, bridge.sessionId.get());
        assertEquals("epoch-7", bridge.epoch.get());
        assertEquals(1, bridge.attachments.get().size());
    }

    /**
     * A duplicate steer that arrives while the original is still pending must
     * publish no second receipt, so two paths total exactly one dispatch and
     * one final receipt (review item 4).
     */
    @Test
    public void duplicateWhilePendingPublishesNoSecondReceipt() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = null; // unconfirmed, stays pending
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);
        CountDownLatch firstDispatched = new CountDownLatch(1);
        CountDownLatch releaseFirst = new CountDownLatch(1);
        bridge.dispatchHook = () -> {
            firstDispatched.countDown();
            try {
                releaseFirst.await();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        };

        Thread first = new Thread(() -> service.steer("claude", SESSION_ID, "e", "steer-dup-pending", "a", null));
        first.start();
        assertTrue(firstDispatched.await(5, TimeUnit.SECONDS));
        service.steer("claude", SESSION_ID, "e", "steer-dup-pending", "b", null)
                .get(5, TimeUnit.SECONDS);
        releaseFirst.countDown();
        first.join(5_000);

        assertEquals("exactly one dispatch for two paths", 1, bridge.dispatchCount.get());
        assertEquals("exactly one terminal receipt for two paths", 1, receipts.size());
    }

    /** A daemon reject is published with its reason and frees the attempt id. */
    @Test
    public void rejectIsPublishedAndReleasesTheAttemptId() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        JsonObject rejected = new JsonObject();
        rejected.addProperty("accepted", false);
        rejected.addProperty("reason", "session_mismatch");
        bridge.answer = rejected;
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", SESSION_ID, "epoch-1", "steer-3", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals(SteerReceiptMapper.REJECTED, receipts.get(0).get("status").getAsString());
        assertEquals("session_mismatch", receipts.get(0).get("reason").getAsString());
        assertEquals("a reject must not keep the attempt id in flight", 0, service.pendingCount());

        // R2-1: the same id must be dispatchable again after a reject.
        bridge.answer = accepted("steer-3", "uuid-3");
        service.steer("claude", SESSION_ID, "epoch-1", "steer-3", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals(2, receipts.size());
        assertEquals(SteerReceiptMapper.ACCEPTED, receipts.get(1).get("status").getAsString());
    }

    /** A timeout is published as an unconfirmed accept and stays in flight. */
    @Test
    public void timeoutPublishesUnconfirmedAcceptAndKeepsTheRecord() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = null;
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", SESSION_ID, "epoch-1", "steer-4", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals(1, receipts.size());
        assertEquals(SteerReceiptMapper.ACCEPTED, receipts.get(0).get("status").getAsString());
        assertEquals("an unconfirmed accept must stay pending until a receipt settles it",
                1, service.pendingCount());
    }

    /** A duplicate attempt id for the same session is not dispatched twice. */
    @Test
    public void duplicateAttemptIsNotDispatchedTwice() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = accepted("steer-5", "uuid-5");
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", SESSION_ID, "epoch-1", "steer-5", "hello", null)
                .get(5, TimeUnit.SECONDS);
        service.steer("claude", SESSION_ID, "epoch-1", "steer-5", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals("a repeated attempt id must not enqueue a second copy", 1, bridge.dispatchCount.get());
        // A duplicate must NOT publish a second duplicate_steer_id reject: the
        // webview would restore the row and the idle dispatcher would re-send it
        // as a normal message (review item 4). Exactly one dispatch, one receipt.
        assertEquals("exactly one terminal receipt for two paths", 1, receipts.size());
        assertEquals(SteerReceiptMapper.ACCEPTED, receipts.get(0).get("status").getAsString());
    }

    /** A terminal receipt releases the attempt so a later steer is not a duplicate. */
    @Test
    public void terminalReceiptReleasesTheAttempt() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = accepted("steer-5b", "uuid-5b");
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", SESSION_ID, "epoch-1", "steer-5b", "hello", null)
                .get(5, TimeUnit.SECONDS);
        assertEquals(1, service.pendingCount());

        service.onTerminalReceipt("steer-5b");
        assertEquals("a settled attempt must not linger", 0, service.pendingCount());

        // Re-steering under the same id after settlement dispatches normally.
        service.steer("claude", SESSION_ID, "epoch-1", "steer-5b", "hello", null)
                .get(5, TimeUnit.SECONDS);
        assertEquals(2, bridge.dispatchCount.get());
    }

    /** An accepted attempt alone must not be released: the daemon still holds it. */
    @Test
    public void acceptedAttemptStaysInFlightUntilASettledReceipt() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = accepted("steer-5c", "uuid-5c");
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", SESSION_ID, "epoch-1", "steer-5c", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals(1, service.pendingCount());
    }

    /** A provider without a wired bridge is refused before any dispatch. */
    @Test
    public void nonSteerableProviderIsRejectedWithoutDispatch() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("grok", SESSION_ID, "epoch-1", "steer-6", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals(0, bridge.dispatchCount.get());
        assertEquals("unsupported_provider", receipts.get(0).get("reason").getAsString());
    }

    /** Codex uses its own bridge while preserving the session identity contract. */
    @Test
    public void codexDispatchUsesCodexBridgeAndPublishesAcceptedReceipt() throws Exception {
        RecordingCodexBridge bridge = new RecordingCodexBridge();
        bridge.answer = accepted("codex-steer-1", "codex-uuid-1");
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(null, bridge, receipts::add);

        List<ClaudeSession.Attachment> attachments = List.of(
                new ClaudeSession.Attachment("diagram.png", "image/png", "AAAA"));
        service.steer("codex", SESSION_ID, "codex-epoch-1", "codex-steer-1", "Use the diagram",
                attachments, SESSION_ID, "turn-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals(1, bridge.dispatchCount);
        assertEquals("codex-steer-1", bridge.steerId);
        assertEquals("Use the diagram", bridge.text);
        assertEquals(SESSION_ID, bridge.sessionId);
        assertEquals("codex-epoch-1", bridge.epoch);
        assertEquals(1, bridge.attachments.size());
        assertEquals(SteerReceiptMapper.ACCEPTED, receipts.get(0).get("status").getAsString());
        assertEquals("codex-uuid-1", receipts.get(0).get("steerUuid").getAsString());
        JsonObject terminal = receipts.get(0).deepCopy();
        terminal.addProperty("status", "folded");
        terminal.addProperty("turnId", "another-turn");
        assertFalse(service.settleCodexSteer(terminal));
        assertEquals(1, service.pendingCount());
        terminal.addProperty("turnId", "turn-1");
        assertTrue(service.settleCodexSteer(terminal));
        assertFalse(service.settleCodexSteer(terminal));
        assertEquals(0, service.pendingCount());
    }

    /** PI needs the epoch the webview captured; without it there is no turn to steer. */
    @Test
    public void piRequiresRuntimeSessionEpoch() throws Exception {
        RecordingPiBridge bridge = new RecordingPiBridge();
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(null, null, bridge, receipts::add);

        service.steer("pi", SESSION_ID, "  ", "pi-steer-0", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals(0, bridge.dispatchCount);
        assertEquals(SteerReceiptMapper.REJECTED, receipts.get(0).get("status").getAsString());
        assertEquals("no_active_turn", receipts.get(0).get("reason").getAsString());
        assertTrue("PI receipts are scoped by runtime epoch",
                receipts.get(0).has("runtimeSessionEpoch"));
    }

    /** PI uses its own bridge while preserving the session identity contract. */
    @Test
    public void piDispatchUsesPiBridgeAndPublishesAcceptedReceipt() throws Exception {
        RecordingPiBridge bridge = new RecordingPiBridge();
        bridge.answer = accepted("pi-steer-1", "pi-uuid-1");
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(null, null, bridge, receipts::add);

        List<ClaudeSession.Attachment> attachments = List.of(
                new ClaudeSession.Attachment("diagram.png", "image/png", "AAAA"));
        service.steer("pi", SESSION_ID, "pi-epoch-1", "pi-steer-1", "Use the diagram", attachments, null, "turn-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals(1, bridge.dispatchCount);
        assertEquals("pi-steer-1", bridge.steerId);
        assertEquals("Use the diagram", bridge.text);
        assertEquals(SESSION_ID, bridge.sessionId);
        assertEquals("pi-epoch-1", bridge.epoch);
        assertEquals(1, bridge.attachments.size());
        assertEquals(SteerReceiptMapper.ACCEPTED, receipts.get(0).get("status").getAsString());
        assertEquals("pi-uuid-1", receipts.get(0).get("steerUuid").getAsString());
        assertEquals("pi-epoch-1", receipts.get(0).get("runtimeSessionEpoch").getAsString());
        assertEquals(1, service.pendingCount());

        JsonObject terminal = receipts.get(0).deepCopy();
        assertEquals("turn-1", terminal.get("turnId").getAsString());
        terminal.addProperty("turnId", "other-turn");
        assertFalse(service.settlePiSteer(terminal));
        terminal.addProperty("turnId", "turn-1");
        assertTrue(service.settlePiSteer(terminal));
        assertEquals("a terminal PI receipt releases the attempt", 0, service.pendingCount());
    }

    /** A PI reject releases the attempt; an unconfirmed timeout keeps it pending. */
    @Test
    public void piRejectReleasesAndTimeoutStaysPending() throws Exception {
        RecordingPiBridge bridge = new RecordingPiBridge();
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(null, null, bridge, receipts::add);

        bridge.answer = rejectedWith("pi-steer-2", "no_active_turn");
        service.steer("pi", SESSION_ID, "pi-epoch-1", "pi-steer-2", "hello", null, null, "turn-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals(SteerReceiptMapper.REJECTED, receipts.get(0).get("status").getAsString());
        assertEquals("no_active_turn", receipts.get(0).get("reason").getAsString());
        assertEquals(0, service.pendingCount());

        bridge.answer = null; // timeout: delivery unknown
        service.steer("pi", SESSION_ID, "pi-epoch-1", "pi-steer-3", "hello", null, null, "turn-1")
                .get(5, TimeUnit.SECONDS);

        assertEquals(SteerReceiptMapper.ACCEPTED, receipts.get(1).get("status").getAsString());
        assertTrue(receipts.get(1).get("deliveryUnconfirmed").getAsBoolean());
        assertEquals("an unconfirmed PI accept stays pending", 1, service.pendingCount());
    }

    /** Without a session id there is nothing to steer into. */
    @Test
    public void missingSessionIsRejected() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", "  ", "epoch-1", "steer-7", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals(0, bridge.dispatchCount.get());
        assertEquals("invalid_session", receipts.get(0).get("reason").getAsString());
    }

    /** A bridge failure still settles the row as rejected. */
    @Test
    public void bridgeFailurePublishesRejected() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.failure = new IllegalStateException("daemon gone");
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", SESSION_ID, "epoch-1", "steer-8", "hello", null)
                .get(5, TimeUnit.SECONDS);

        assertEquals(1, receipts.size());
        assertEquals(SteerReceiptMapper.REJECTED, receipts.get(0).get("status").getAsString());
        assertEquals("runtime_closed", receipts.get(0).get("reason").getAsString());
        assertEquals(0, service.pendingCount());
    }

    /** Replacing the session drops the attempts that belonged to the old one. */
    @Test
    public void sessionReplacementDropsPendingAttempts() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = null; // unconfirmed, stays pending
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", SESSION_ID, "epoch-1", "steer-9", "hello", null)
                .get(5, TimeUnit.SECONDS);
        assertEquals(1, service.pendingCount());

        service.onSessionReplaced("session-2");

        assertEquals("a pending steer must not outlive its session", 0, service.pendingCount());
    }

    /** Keeping the same session keeps its pending attempts. */
    @Test
    public void sameSessionKeepsPendingAttempts() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = null;
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        service.steer("claude", SESSION_ID, "epoch-1", "steer-10", "hello", null)
                .get(5, TimeUnit.SECONDS);
        service.onSessionReplaced(SESSION_ID);

        assertEquals(1, service.pendingCount());
    }

    /** Every exit path publishes exactly one receipt. */
    @Test
    public void eachPathPublishesExactlyOneReceipt() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        List<JsonObject> receipts = new ArrayList<>();
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);

        bridge.answer = accepted("s-1", "u-1");
        service.steer("claude", SESSION_ID, "e", "s-1", "a", null).get(5, TimeUnit.SECONDS);
        bridge.answer = rejectedWith("s-2", "no_active_turn");
        service.steer("claude", SESSION_ID, "e", "s-2", "b", null).get(5, TimeUnit.SECONDS);
        bridge.answer = null;
        service.steer("claude", SESSION_ID, "e", "s-3", "c", null).get(5, TimeUnit.SECONDS);
        service.steer("grok", SESSION_ID, "e", "s-4", "d", null).get(5, TimeUnit.SECONDS);

        assertEquals(4, receipts.size());
        // Pin each receipt's own status/reason, not just the count: a path that
        // published the wrong outcome would still satisfy a bare count.
        assertEquals(SteerReceiptMapper.ACCEPTED, receipts.get(0).get("status").getAsString());
        assertEquals("u-1", receipts.get(0).get("steerUuid").getAsString());
        assertEquals(SteerReceiptMapper.REJECTED, receipts.get(1).get("status").getAsString());
        assertEquals("no_active_turn", receipts.get(1).get("reason").getAsString());
        assertEquals(SteerReceiptMapper.ACCEPTED, receipts.get(2).get("status").getAsString());
        assertEquals("s-3", receipts.get(2).get("steerId").getAsString());
        assertEquals(SteerReceiptMapper.REJECTED, receipts.get(3).get("status").getAsString());
        assertEquals("unsupported_provider", receipts.get(3).get("reason").getAsString());
        for (JsonObject receipt : receipts) {
            assertEquals(SESSION_ID, receipt.get("sessionId").getAsString());
        }
    }

    /** SessionContextService resolves references through the shared helper. */
    @Test
    public void resolveReferencesIsNullSafeAndLeavesPlainTextAlone() {
        SessionContextService contextService = new SessionContextService(null);

        assertEquals("", contextService.resolveReferences(null));
        assertEquals("use the other file", contextService.resolveReferences("use the other file"));
    }

    /** Two concurrent attempts under the same id are dispatched exactly once:
     *  the atomic claim answers the loser with duplicate_steer_id. */
    @Test
    public void concurrentDuplicateSteerIdIsDispatchedOnce() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = accepted("steer-dup", "uuid-dup");
        List<JsonObject> receipts = java.util.Collections.synchronizedList(new ArrayList<>());
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);
        CountDownLatch firstDispatched = new CountDownLatch(1);
        CountDownLatch releaseFirst = new CountDownLatch(1);
        // Hold the winner inside the dispatch so the loser races against a
        // genuinely in-flight attempt rather than a finished one.
        bridge.dispatchHook = () -> {
            firstDispatched.countDown();
            releaseFirst.await();
        };

        Thread first = new Thread(() -> service.steer("claude", SESSION_ID, "e", "steer-dup", "a", null));
        Thread second = new Thread(() -> service.steer("claude", SESSION_ID, "e", "steer-dup", "b", null));
        first.start();
        assertTrue("the winner must reach the dispatcher", firstDispatched.await(5, TimeUnit.SECONDS));
        second.start();
        second.join(5_000);

        // The loser is answered without ever dispatching: the claim is atomic,
        // so the same id cannot enqueue a second copy. The duplicate publishes
        // no reject (review item 4): the original attempt's own receipt settles
        // the row exactly once.
        assertEquals("exactly one attempt may be dispatched", 1, bridge.dispatchCount.get());
        releaseFirst.countDown();
        first.join(5_000);
        assertEquals(1, bridge.dispatchCount.get());
    }

    /** Steers for one session are serialized: a slow image steer blocks the
     *  later text steer until its daemon write completes, so the daemon
     *  receives them in click order. */
    @Test
    public void steersAreSerializedPerSession() throws Exception {
        RecordingBridge bridge = new RecordingBridge();
        bridge.answer = accepted("steer-a", "uuid-a");
        List<JsonObject> receipts = java.util.Collections.synchronizedList(new ArrayList<>());
        SessionSteerService service = new SessionSteerService(bridge, receipts::add);
        CountDownLatch firstDispatched = new CountDownLatch(1);
        CountDownLatch releaseFirst = new CountDownLatch(1);
        bridge.dispatchHook = () -> {
            if (firstDispatched.getCount() > 0) {
                firstDispatched.countDown();
                // A keeps the session write while its images are prepared.
                releaseFirst.await();
            }
        };

        Thread first = new Thread(() -> service.steer("claude", SESSION_ID, "e", "steer-a", "A image", null));
        first.start();
        assertTrue("A must dispatch first", firstDispatched.await(5, TimeUnit.SECONDS));
        Thread second = new Thread(() -> service.steer("claude", SESSION_ID, "e", "steer-b", "B text", null));
        second.start();
        // B is already waiting for the session lock while A is still writing.
        Thread.sleep(200);
        assertEquals("B must wait for A to finish writing", 1, bridge.dispatchCount.get());
        releaseFirst.countDown();
        first.join(5_000);
        second.join(5_000);

        assertEquals(2, bridge.dispatchCount.get());
        assertEquals("A before B", java.util.List.of("steer-a", "steer-b"), bridge.dispatchedIds);
    }

    // ------------------------------------------------------------------ helpers

    private static JsonObject accepted(String steerId, String steerUuid) {
        JsonObject result = new JsonObject();
        result.addProperty("accepted", true);
        result.addProperty("steerId", steerId);
        result.addProperty("steerUuid", steerUuid);
        return result;
    }

    private static JsonObject rejectedWith(String steerId, String reason) {
        JsonObject result = new JsonObject();
        result.addProperty("accepted", false);
        result.addProperty("steerId", steerId);
        result.addProperty("reason", reason);
        return result;
    }

    /** Grants CLI-login runtime access without touching real account configuration. */
    private static final class CodexTestSettings
            extends com.github.claudecodegui.settings.CodemossSettingsService {
        @Override
        public String getCodexRuntimeAccessMode() {
            return com.github.claudecodegui.settings.CodemossSettingsService
                    .CODEX_RUNTIME_ACCESS_CLI_LOGIN;
        }
    }

    /** Records a Codex request without starting a daemon. */
    private static final class RecordingCodexBridge extends CodexSDKBridge {
        volatile JsonObject answer;
        int dispatchCount;

        RecordingCodexBridge() {
            // Override the real account configuration so this bridge reports an
            // authorized runtime instead of resolving the user's actual settings.
            setTestSettingsService(new CodexTestSettings());
        }
        String steerId;
        String text;
        String sessionId;
        String epoch;
        List<ClaudeSession.Attachment> attachments;

        volatile String lastThreadId;
        volatile String lastTurnId;

        @Override
        public CompletableFuture<JsonObject> steerLive(
                String steerId,
                String text,
                List<ClaudeSession.Attachment> attachments,
                String sessionEpoch,
                String sessionId,
                String threadId,
                String turnId,
                com.google.gson.JsonArray skills
        ) {
            dispatchCount++;
            this.steerId = steerId;
            this.text = text;
            this.epoch = sessionEpoch;
            this.sessionId = sessionId;
            this.attachments = attachments;
            this.lastThreadId = threadId;
            this.lastTurnId = turnId;
            return CompletableFuture.completedFuture(answer);
        }
    }

    /** Records a PI request without starting a daemon. */
    private static final class RecordingPiBridge extends PiCliBridge {
        volatile JsonObject answer;
        int dispatchCount;
        String steerId;
        String text;
        String sessionId;
        String epoch;
        List<ClaudeSession.Attachment> attachments;

        @Override
        public CompletableFuture<JsonObject> steerLive(
                String steerId,
                String text,
                List<ClaudeSession.Attachment> attachments,
                String sessionEpoch,
                String sessionId,
                String turnId
        ) {
            dispatchCount++;
            this.steerId = steerId;
            this.text = text;
            this.epoch = sessionEpoch;
            this.sessionId = sessionId;
            this.attachments = attachments;
            return CompletableFuture.completedFuture(answer);
        }
    }

    /** Records the last request and answers with {@link #answer} (null = timeout). */
    /** Hook that can wait on a latch while a steer is dispatching. */
    interface SteerDispatchHook {
        void run() throws InterruptedException;
    }

    private static final class RecordingBridge extends ClaudeSDKBridge {
        volatile JsonObject answer;
        volatile Throwable failure;
        final java.util.concurrent.atomic.AtomicInteger dispatchCount =
                new java.util.concurrent.atomic.AtomicInteger();
        final java.util.concurrent.atomic.AtomicReference<String> steerId =
                new java.util.concurrent.atomic.AtomicReference<>();
        final java.util.concurrent.atomic.AtomicReference<String> text =
                new java.util.concurrent.atomic.AtomicReference<>();
        final java.util.concurrent.atomic.AtomicReference<String> sessionId =
                new java.util.concurrent.atomic.AtomicReference<>();
        final java.util.concurrent.atomic.AtomicReference<String> epoch =
                new java.util.concurrent.atomic.AtomicReference<>();
        final java.util.concurrent.atomic.AtomicReference<List<ClaudeSession.Attachment>> attachments =
                new java.util.concurrent.atomic.AtomicReference<>();
        volatile SteerDispatchHook dispatchHook;
        final List<String> dispatchedIds = java.util.Collections.synchronizedList(new ArrayList<>());

        @Override
        public CompletableFuture<JsonObject> steerLive(
                String steerId,
                String text,
                List<ClaudeSession.Attachment> attachments,
                String sessionId,
                String runtimeSessionEpoch
        ) {
            dispatchCount.incrementAndGet();
            dispatchedIds.add(steerId);
            SteerDispatchHook hook = dispatchHook;
            if (hook != null) {
                try {
                    hook.run();
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            this.steerId.set(steerId);
            this.text.set(text);
            this.sessionId.set(sessionId);
            this.epoch.set(runtimeSessionEpoch);
            this.attachments.set(attachments);
            if (failure != null) {
                CompletableFuture<JsonObject> failed = new CompletableFuture<>();
                failed.completeExceptionally(failure);
                return failed;
            }
            return CompletableFuture.completedFuture(answer);
        }
    }
}
