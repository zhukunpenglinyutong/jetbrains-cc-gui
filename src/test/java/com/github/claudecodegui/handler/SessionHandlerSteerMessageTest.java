package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/**
 * Host-side validation for {@code steer_message}: the handler must answer every
 * rejection with a {@code rejected} receipt carrying the same steerId, and must
 * hand a valid request to the bound session with the identity the webview
 * steered under.
 */
public class SessionHandlerSteerMessageTest {

    private static final String SESSION_ID = "session-1";

    /** The new type is routable and handled by this handler. */
    @Test
    public void handlesSteerMessageType() {
        Fixture fixture = new Fixture();

        assertTrue(fixture.handler.handle("steer_message", validPayload("steer-1", "hello")));
        assertTrue(List.of(fixture.handler.getSupportedTypes()).contains("steer_message"));
        assertTrue(List.of(fixture.handler.getSupportedTypes()).contains("steerCapabilitiesRequest"));
    }

    /** A malformed steerId is rejected and echoed back so the row can settle. */
    @Test
    public void malformedSteerIdIsRejectedWithSameSteerId() {
        Fixture fixture = new Fixture();
        String badId = "bad id\n";

        assertTrue(fixture.handler.handle("steer_message", validPayload(badId, "hello")));

        JsonObject receipt = fixture.singleReceipt();
        assertEquals(badId, receipt.get("steerId").getAsString());
        assertEquals("rejected", receipt.get("status").getAsString());
        assertEquals("invalid_steer_id", receipt.get("reason").getAsString());
        assertEquals(SESSION_ID, receipt.get("sessionId").getAsString());
        assertNull("a rejected steer must never reach the session", fixture.dispatched.get());
    }

    /** An empty steerId fails the pattern rather than reaching the daemon. */
    @Test
    public void emptySteerIdIsRejected() {
        Fixture fixture = new Fixture();

        assertTrue(fixture.handler.handle("steer_message", validPayload("", "hello")));

        assertEquals("invalid_steer_id", fixture.singleReceipt().get("reason").getAsString());
        assertNull(fixture.dispatched.get());
    }

    /** Prompts above the 200k character cap are refused before dispatch. */
    @Test
    public void oversizedTextIsRejected() {
        Fixture fixture = new Fixture();
        String text = "x".repeat(SessionHandler.MAX_STEER_TEXT_CHARS + 1);

        assertTrue(fixture.handler.handle("steer_message", validPayload("steer-2", text)));

        JsonObject receipt = fixture.singleReceipt();
        assertEquals("steer-2", receipt.get("steerId").getAsString());
        assertEquals("message_too_large", receipt.get("reason").getAsString());
        assertNull(fixture.dispatched.get());
    }

    /** Exactly the cap is still allowed. */
    @Test
    public void textAtCapIsDispatched() throws Exception {
        Fixture fixture = new Fixture();
        String text = "x".repeat(SessionHandler.MAX_STEER_TEXT_CHARS);

        fixture.handler.handle("steer_message", validPayload("steer-3", text));

        Dispatched request = fixture.awaitDispatch();
        assertEquals(SessionHandler.MAX_STEER_TEXT_CHARS, request.text.length());
        assertTrue(fixture.receipts.isEmpty());
    }

    /** More than ten attachments is refused, matching the daemon's own bound. */
    @Test
    public void tooManyAttachmentsIsRejected() {
        Fixture fixture = new Fixture();
        JsonObject payload = validPayloadObject("steer-4", "hello");
        payload.add("attachments", attachments(SessionHandler.MAX_STEER_ATTACHMENTS + 1));

        assertTrue(fixture.handler.handle("steer_message", payload.toString()));

        JsonObject receipt = fixture.singleReceipt();
        assertEquals("steer-4", receipt.get("steerId").getAsString());
        assertEquals("attachment_limit", receipt.get("reason").getAsString());
        assertNull(fixture.dispatched.get());
    }

    @Test
    public void malformedAttachmentBlocksTheWholeRequest() {
        Fixture fixture = new Fixture();
        JsonObject payload = validPayloadObject("steer-bad-file", "use both files");
        JsonArray files = attachments(1);
        files.add("malformed");
        payload.add("attachments", files);

        assertTrue(fixture.handler.handle("steer_message", payload.toString()));

        assertEquals("attachment_failed", fixture.singleReceipt().get("reason").getAsString());
        assertNull(fixture.dispatched.get());
    }

    /** Without a bound session there is nothing to steer. */
    @Test
    public void missingSessionIsRejected() {
        Fixture fixture = new Fixture();
        fixture.context.setSession(null);

        assertTrue(fixture.handler.handle("steer_message", validPayload("steer-5", "hello")));

        assertEquals("invalid_session", fixture.singleReceipt().get("reason").getAsString());
        assertNull(fixture.dispatched.get());
    }

    /**
     * The identity the webview steered under is what reaches the dispatch, even
     * when the session was rebound in the meantime. Otherwise the daemon's
     * idsMatch check would pass against the wrong turn.
     */
    @Test
    public void payloadIdentityWinsOverTheReboundSession() throws Exception {
        Fixture fixture = new Fixture();
        JsonObject payload = validPayloadObject("steer-6", "use the other file");
        payload.addProperty("sessionId", "session-steered-under");
        payload.addProperty("runtimeSessionEpoch", "epoch-steered-under");

        fixture.handler.handle("steer_message", payload.toString());

        Dispatched request = fixture.awaitDispatch();
        assertEquals("session-steered-under", request.sessionId);
        assertEquals("epoch-steered-under", request.epoch);
    }

    /**
     * The native turn the webview clicked into is forwarded unchanged so the
     * daemon can validate the steer against its active turn.
     */
    @Test
    public void payloadTurnIdentityIsForwardedToTheSession() throws Exception {
        Fixture fixture = new Fixture();
        JsonObject payload = validPayloadObject("steer-turn", "use the other file");
        payload.addProperty("threadId", "thread-click");
        payload.addProperty("turnId", "turn-click");

        fixture.handler.handle("steer_message", payload.toString());

        Dispatched request = fixture.awaitDispatch();
        assertEquals("thread-click", request.threadId);
        assertEquals("turn-click", request.turnId);
    }

    /** A payload without identity falls back to the bound session's. */
    @Test
    public void payloadWithoutIdentityFallsBackToTheBoundSession() throws Exception {
        Fixture fixture = new Fixture();
        JsonObject payload = new JsonObject();
        payload.addProperty("steerId", "steer-7");
        payload.addProperty("text", "hello");

        fixture.handler.handle("steer_message", payload.toString());

        Dispatched request = fixture.awaitDispatch();
        assertEquals(SESSION_ID, request.sessionId);
        assertEquals("epoch-bound", request.epoch);
    }

    /** PI requires the webview's captured identity; the host must not fill it in. */
    @Test
    public void piPayloadWithoutIdentityIsRejectedAtTheHost() {
        Fixture fixture = new Fixture("pi");
        JsonObject payload = new JsonObject();
        payload.addProperty("steerId", "steer-pi-no-identity");
        payload.addProperty("text", "hello");
        payload.addProperty("provider", "pi");

        fixture.handler.handle("steer_message", payload.toString());

        JsonObject receipt = fixture.singleReceipt();
        assertEquals("steer-pi-no-identity", receipt.get("steerId").getAsString());
        assertEquals("rejected", receipt.get("status").getAsString());
        assertEquals("no_active_turn", receipt.get("reason").getAsString());
        assertNull("PI identity must not fall back to the bound session", fixture.dispatched.get());
    }

    /** A valid request reaches the session with its text and attachments. */
    @Test
    public void validPayloadIsHandedToSession() throws Exception {
        Fixture fixture = new Fixture();
        JsonObject payload = validPayloadObject("steer-8", "  use the other file  ");
        payload.add("attachments", attachments(2));

        assertTrue(fixture.handler.handle("steer_message", payload.toString()));

        Dispatched request = fixture.awaitDispatch();
        assertEquals("steer-8", request.steerId);
        assertEquals("  use the other file  ", request.text);
        assertNotNull(request.attachments);
        assertEquals(2, request.attachments.size());
        assertEquals("file-0", request.attachments.get(0).fileName);
        assertTrue("the handler itself must not emit a receipt for a dispatched steer",
                fixture.receipts.isEmpty());
    }

    /** No attachments in the payload means a null attachment list, not an empty one. */
    @Test
    public void noAttachmentsBecomesNullList() throws Exception {
        Fixture fixture = new Fixture();

        fixture.handler.handle("steer_message", validPayload("steer-9", "hello"));

        assertNull(fixture.awaitDispatch().attachments);
    }

    /** Unparseable JSON is still settled with the extracted steerId. */
    @Test
    public void invalidJsonIsRejectedWithExtractedSteerId() {
        Fixture fixture = new Fixture();

        assertTrue(fixture.handler.handle("steer_message", "{\"steerId\":\"steer-10\",\"text\":"));

        JsonObject receipt = fixture.singleReceipt();
        assertEquals("steer-10", receipt.get("steerId").getAsString());
        assertEquals("rejected", receipt.get("status").getAsString());
        assertEquals("invalid_steer_id", receipt.get("reason").getAsString());
    }

    /** A session-side failure is settled here so the row cannot stay steering forever. */
    @Test
    public void sessionFailureIsReportedAsRejected() throws Exception {
        Fixture fixture = new Fixture();
        fixture.failNextSteer.set(new IllegalStateException("daemon gone"));

        fixture.handler.handle("steer_message", validPayload("steer-11", "hello"));

        JsonObject receipt = fixture.awaitReceipt();
        assertEquals("steer-11", receipt.get("steerId").getAsString());
        assertEquals("rejected", receipt.get("status").getAsString());
        assertEquals("runtime_closed", receipt.get("reason").getAsString());
    }

    /** Dispatch is asynchronous: the session is not called on the JCEF thread. */
    @Test
    public void dispatchDoesNotRunOnTheCallingThread() throws Exception {
        Fixture fixture = new Fixture();
        Thread caller = Thread.currentThread();

        fixture.handler.handle("steer_message", validPayload("steer-12", "hello"));
        fixture.awaitDispatch();

        assertTrue(fixture.receipts.isEmpty());
        assertFalse("dispatch must not block the JCEF UI thread",
                fixture.dispatchedThread.get() == caller);
    }

    /** A slow image steer must not let a later text steer reach the daemon first.
     *  The handler dispatches asynchronously and the session serializes per session,
     *  so with A still preparing its images the daemon must see A before B. */
    @Test
    public void imagePreparationDoesNotReorderTextSteer() throws Exception {
        List<String> order = new ArrayList<>();
        CountDownLatch aEntered = new CountDownLatch(1);
        CountDownLatch releaseA = new CountDownLatch(1);
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            @Override
            public CompletableFuture<JsonObject> steerLive(
                    String steerId, String text, List<ClaudeSession.Attachment> attachments,
                    String sessionId, String runtimeSessionEpoch) {
                order.add(steerId);
                if ("steer-A".equals(steerId)) {
                    aEntered.countDown();
                    try {
                        // Simulate the slow image preparation while holding the write.
                        releaseA.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                }
                JsonObject accepted = new JsonObject();
                accepted.addProperty("accepted", true);
                return CompletableFuture.completedFuture(accepted);
            }
        };
        HandlerContext context = new HandlerContext(null, bridge, null, null, new HandlerContext.JsCallback() {
            @Override
            public void callJavaScript(String functionName, String... args) { }
            @Override
            public String escapeJs(String str) { return str; }
        });
        ClaudeSession session = new ClaudeSession(null, bridge, null, null);
        session.getState().setProvider("claude");
        session.getState().setSessionId(SESSION_ID);
        session.getState().setRuntimeSessionEpoch("epoch-bound");
        context.setSession(session);
        SessionHandler handler = new SessionHandler(context);

        handler.handle("steer_message", validPayload("steer-A", "image steer"));
        assertTrue("A must reach the daemon first", aEntered.await(5, TimeUnit.SECONDS));
        handler.handle("steer_message", validPayload("steer-B", "text steer"));
        // Give B a chance to (incorrectly) overtake A before A releases the lock.
        Thread.sleep(200);
        assertEquals("B must not overtake a still-preparing A", List.of("steer-A"), new ArrayList<>(order));
        releaseA.countDown();

        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (order.size() < 2 && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }
        assertEquals("the daemon must receive A before B", List.of("steer-A", "steer-B"), new ArrayList<>(order));
    }
    /**
     * Steer requests for one session are ordered at the handler entry: a slow
     * first steer must not let a later steer reach the session first, so the
     * daemon receives them in arrival order 0,1,2,3,4 (review item 6).
     */
    @Test
    public void handlerOrdersSteersByArrival() throws Exception {
        checkQueuedSteers(false);
    }

    @Test
    public void pendingSteersStopBeforeDispatchAfterSessionDisposal() throws Exception {
        checkQueuedSteers(true);
    }

    private void checkQueuedSteers(boolean dispose) throws Exception {
        List<String> order = new java.util.concurrent.CopyOnWriteArrayList<>();
        CountDownLatch refused = new CountDownLatch(4);
        CountDownLatch firstEntered = new CountDownLatch(1);
        CountDownLatch releaseFirst = new CountDownLatch(1);
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            @Override
            public CompletableFuture<JsonObject> steerLive(
                    String steerId, String text, List<ClaudeSession.Attachment> attachments,
                    String sessionId, String runtimeSessionEpoch) {
                order.add(steerId);
                if (order.size() == 1) {
                    firstEntered.countDown();
                    try {
                        releaseFirst.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                }
                JsonObject accepted = new JsonObject();
                accepted.addProperty("accepted", true);
                return CompletableFuture.completedFuture(accepted);
            }
        };
        HandlerContext context = new HandlerContext(null, bridge, null, null, new HandlerContext.JsCallback() {
            @Override
            public void callJavaScript(String functionName, String... args) {
                if ("onSteerReceipt".equals(functionName)) refused.countDown();
            }
            @Override
            public String escapeJs(String str) { return str; }
        });
        ClaudeSession session = new ClaudeSession(null, bridge, null, null);
        session.getState().setProvider("claude");
        session.getState().setSessionId(SESSION_ID);
        session.getState().setRuntimeSessionEpoch("epoch-bound");
        context.setSession(session);
        SessionHandler handler = new SessionHandler(context);

        handler.handle("steer_message", validPayload("steer-0", "slow"));
        assertTrue("the first steer must reach the session first", firstEntered.await(5, TimeUnit.SECONDS));
        for (int i = 1; i < 5; i++) {
            handler.handle("steer_message", validPayload("steer-" + i, "quick " + i));
        }
        Thread.sleep(200);
        assertEquals("later steers must not overtake a still-preparing first steer",
                List.of("steer-0"), new ArrayList<>(order));
        if (dispose) context.setSession(null);
        releaseFirst.countDown();
        if (dispose) {
            assertTrue(refused.await(5, TimeUnit.SECONDS));
            assertEquals(List.of("steer-0"), order);
            return;
        }
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (order.size() < 5 && System.nanoTime() < deadline) {
            Thread.sleep(10);
        }
        assertEquals("the daemon must receive steers in arrival order",
                List.of("steer-0", "steer-1", "steer-2", "steer-3", "steer-4"), new ArrayList<>(order));
    }

    /** A capability probe is routable and answers through the session callback. */
    @Test
    public void capabilityRequestIsAnswered() throws Exception {
        Fixture fixture = new Fixture();

        assertTrue(fixture.handler.handle("steerCapabilitiesRequest", ""));

        JsonObject capabilities = fixture.awaitCapabilities();
        assertEquals(SESSION_ID, capabilities.get("sessionId").getAsString());
        // No bridge is wired in this fixture, so no live runtime can steer.
        assertFalse(capabilities.get("steer").getAsBoolean());
    }

    // ------------------------------------------------------------------ helpers

    private static String validPayload(String steerId, String text) {
        return validPayloadObject(steerId, text).toString();
    }

    private static JsonObject validPayloadObject(String steerId, String text) {
        JsonObject payload = new JsonObject();
        payload.addProperty("steerId", steerId);
        payload.addProperty("text", text);
        payload.addProperty("sessionId", SESSION_ID);
        payload.addProperty("runtimeSessionEpoch", "epoch-bound");
        return payload;
    }

    private static JsonArray attachments(int count) {
        JsonArray array = new JsonArray();
        for (int i = 0; i < count; i++) {
            JsonObject attachment = new JsonObject();
            attachment.addProperty("fileName", "file-" + i);
            attachment.addProperty("mediaType", "image/png");
            attachment.addProperty("data", "AAAA");
            array.add(attachment);
        }
        return array;
    }

    /** One steer as it reached the session. */
    private static final class Dispatched {
        final String steerId;
        final String text;
        final List<ClaudeSession.Attachment> attachments;
        final String sessionId;
        final String epoch;
        final String threadId;
        final String turnId;
        final com.google.gson.JsonArray skills;

        Dispatched(String steerId, String text, List<ClaudeSession.Attachment> attachments,
                   String sessionId, String epoch) {
            this(steerId, text, attachments, sessionId, epoch, null, null, null);
        }

        Dispatched(String steerId, String text, List<ClaudeSession.Attachment> attachments,
                   String sessionId, String epoch, String threadId, String turnId) {
            this(steerId, text, attachments, sessionId, epoch, threadId, turnId, null);
        }

        Dispatched(String steerId, String text, List<ClaudeSession.Attachment> attachments,
                   String sessionId, String epoch, String threadId, String turnId,
                   com.google.gson.JsonArray skills) {
            this.steerId = steerId;
            this.text = text;
            this.attachments = attachments;
            this.sessionId = sessionId;
            this.epoch = epoch;
            this.threadId = threadId;
            this.turnId = turnId;
            this.skills = skills;
        }
    }

    /** Context, session and recording callbacks for one test. */
    private static final class Fixture {
        final List<String> receipts = new ArrayList<>();
        final List<JsonObject> capabilities = new ArrayList<>();
        final AtomicReference<Dispatched> dispatched = new AtomicReference<>();
        final AtomicReference<Thread> dispatchedThread = new AtomicReference<>();
        final AtomicReference<Throwable> failNextSteer = new AtomicReference<>();
        final List<String> dispatchOrder = new ArrayList<>();
        volatile java.util.function.BiConsumer<String, String> sessionOverride = (a, b) -> { };
        final HandlerContext context;
        final SessionHandler handler;
        private final CountDownLatch dispatchLatch = new CountDownLatch(1);
        private final CountDownLatch capabilitiesLatch = new CountDownLatch(1);

        Fixture() {
            this("claude");
        }

        Fixture(String provider) {
            context = new HandlerContext(null, null, null, null, new HandlerContext.JsCallback() {
                @Override
                public void callJavaScript(String functionName, String... args) {
                    if ("onSteerReceipt".equals(functionName)) {
                        synchronized (receipts) {
                            receipts.add(args.length > 0 ? args[0] : "");
                        }
                    }
                }

                @Override
                public String escapeJs(String str) {
                    return str;
                }
            });
            ClaudeSession session = new ClaudeSession(null, null, null, null) {
                @Override
                public CompletableFuture<Void> steer(
                        String steerId, String text, List<Attachment> attachments,
                        List<String> fileTagPaths,
                        String payloadSessionId, String payloadEpoch,
                        String threadId, String turnId) {
                    return steer(steerId, text, attachments, fileTagPaths, payloadSessionId,
                            payloadEpoch, threadId, turnId, null);
                }

                @Override
                public CompletableFuture<Void> steer(
                        String steerId, String text, List<Attachment> attachments,
                        List<String> fileTagPaths,
                        String payloadSessionId, String payloadEpoch,
                        String threadId, String turnId, com.google.gson.JsonArray skills) {
                    dispatchedThread.set(Thread.currentThread());
                    dispatched.set(new Dispatched(steerId, text, attachments, payloadSessionId, payloadEpoch, threadId, turnId, skills));
                    dispatchLatch.countDown();
                    Throwable failure = failNextSteer.getAndSet(null);
                    if (failure != null) {
                        CompletableFuture<Void> failed = new CompletableFuture<>();
                        failed.completeExceptionally(failure);
                        return failed;
                    }
                    return CompletableFuture.completedFuture(null);
                }
            };
            session.getState().setProvider(provider);
            session.getState().setSessionId(SESSION_ID);
            session.getState().setRuntimeSessionEpoch("epoch-bound");
            // Host-side rejections and capability answers travel the bound
            // session's callback chain, not a direct callJavaScript.
            session.setCallback(new ClaudeSession.SessionCallback() {
                @Override
                public void onMessageUpdate(List<ClaudeSession.Message> messages) {
                }

                @Override
                public void onStateChange(boolean busy, boolean loading, String error) {
                }

                @Override
                public void onSessionIdReceived(String sessionId) {
                }

                @Override
                public void onPermissionRequested(
                        com.github.claudecodegui.permission.PermissionRequest request) {
                }

                @Override
                public void onThinkingStatusChanged(boolean isThinking) {
                }

                @Override
                public void onSlashCommandsReceived(List<String> slashCommands) {
                }

                @Override
                public void onNodeLog(String log) {
                }

                @Override
                public void onSummaryReceived(String summary) {
                }

                @Override
                public void onSteerReceipt(JsonObject receipt) {
                    synchronized (receipts) {
                        receipts.add(receipt.toString());
                    }
                }

                @Override
                public void onSteerCapabilities(JsonObject answer) {
                    synchronized (capabilities) {
                        capabilities.add(answer);
                    }
                    capabilitiesLatch.countDown();
                }
            });
            context.setSession(session);

            handler = new SessionHandler(context);
        }

        JsonObject singleReceipt() {
            JsonObject receipt = awaitReceipt();
            synchronized (receipts) {
                assertEquals("expected exactly one receipt, got " + receipts, 1, receipts.size());
            }
            return receipt;
        }

        JsonObject awaitReceipt() {
            // Rejections are recorded synchronously, but a session failure is
            // reported from a completion callback, so poll instead of assuming
            // the receipt already landed.
            String raw = null;
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (System.nanoTime() < deadline) {
                synchronized (receipts) {
                    if (!receipts.isEmpty()) {
                        raw = receipts.get(0);
                        break;
                    }
                }
                try {
                    Thread.sleep(5);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            assertNotNull("expected a receipt", raw);
            return JsonParser.parseString(raw).getAsJsonObject();
        }

        Dispatched awaitDispatch() throws Exception {
            assertTrue("session steer was not called", dispatchLatch.await(5, TimeUnit.SECONDS));
            return dispatched.get();
        }

        JsonObject awaitCapabilities() throws Exception {
            assertTrue("capability answer never arrived", capabilitiesLatch.await(5, TimeUnit.SECONDS));
            synchronized (capabilities) {
                return capabilities.get(0);
            }
        }
    }
}
