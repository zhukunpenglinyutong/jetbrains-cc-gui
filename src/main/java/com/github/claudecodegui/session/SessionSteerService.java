package com.github.claudecodegui.session;

import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.pi.PiCliBridge;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Consumer;

/**
 * Orchestrates one steer attempt for the bound session.
 *
 * <p>Holds the in-flight records keyed by the webview attempt id, dispatches to
 * the provider bridge and normalises the daemon answer through
 * {@link SteerReceiptMapper} before publishing a receipt. The receipt is the
 * only thing that settles the webview row, so every exit path publishes one.
 *
 * <p>The daemon {@code done} line is not a delivery confirmation: an accepted
 * steer stays recorded here until a later authoritative receipt arrives or the
 * session is replaced.
 */
public class SessionSteerService {

    private static final Logger LOG = Logger.getInstance(SessionSteerService.class);

    /** Provider ids that can inject a steer into a live turn. */
    private static final String CLAUDE_PROVIDER = "claude";
    private static final String CODEX_PROVIDER = "codex";
    private static final String PI_PROVIDER = "pi";

    private final ClaudeSDKBridge claudeSDKBridge;
    private final CodexSDKBridge codexSDKBridge;
    private final PiCliBridge piCliBridge;
    private final Consumer<JsonObject> receiptSink;

    /** In-flight attempts by webview attempt id. */
    private final Map<String, PendingSteer> pending = new ConcurrentHashMap<>();

    /** Each ClaudeSession owns one service. Only the dispatch call needs serialization. */
    private final Object dispatchLock = new Object();

    /**
     * One dispatched attempt. Kept after acceptance so a retry under the same id
     * cannot enqueue a second copy. A terminal receipt or session replacement retires it.
     */
    private record PendingSteer(
            String provider,
            String sessionId,
            String runtimeSessionEpoch,
            String threadId,
            String turnId
    ) {
        JsonObject scoped(JsonObject receipt) {
            if (threadId != null) {
                receipt.addProperty("threadId", threadId);
                receipt.addProperty("turnId", turnId);
                receipt.addProperty("runtimeSessionEpoch", runtimeSessionEpoch);
            } else if (PI_PROVIDER.equals(provider)) {
                receipt.addProperty("turnId", turnId);
                receipt.addProperty("runtimeSessionEpoch",
                        runtimeSessionEpoch != null ? runtimeSessionEpoch : "");
            }
            return receipt;
        }

        boolean matches(JsonObject receipt) {
            return (PI_PROVIDER.equals(provider) || (threadId != null && threadId.equals(stringField(receipt, "threadId"))))
                    && sessionId.equals(stringField(receipt, "sessionId"))
                    && turnId.equals(stringField(receipt, "turnId"))
                    && runtimeSessionEpoch.equals(stringField(receipt, "runtimeSessionEpoch"));
        }
    }

    public SessionSteerService(ClaudeSDKBridge claudeSDKBridge, Consumer<JsonObject> receiptSink) {
        this(claudeSDKBridge, null, null, receiptSink);
    }

    public SessionSteerService(
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            Consumer<JsonObject> receiptSink
    ) {
        this(claudeSDKBridge, codexSDKBridge, null, receiptSink);
    }

    public SessionSteerService(
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            PiCliBridge piCliBridge,
            Consumer<JsonObject> receiptSink
    ) {
        this.claudeSDKBridge = claudeSDKBridge;
        this.codexSDKBridge = codexSDKBridge;
        this.piCliBridge = piCliBridge;
        this.receiptSink = receiptSink;
    }

    /**
     * Inject a steer into the live turn of the bound session.
     *
     * @param provider            current session provider
     * @param sessionId           bound session id
     * @param runtimeSessionEpoch epoch the request was captured under
     * @param steerId             webview attempt id, echoed back unchanged
     * @param text                user text with references already resolved
     * @param attachments         optional attachments
     * @return completion of the dispatch attempt
     */
    public CompletableFuture<Void> steer(
            String provider,
            String sessionId,
            String runtimeSessionEpoch,
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments
    ) {
        return steer(provider, sessionId, runtimeSessionEpoch, steerId, text, attachments, null, null, null);
    }

    /**
     * Inject a steer carrying the selected Codex skill inputs.
     *
     * @param skills Codex skill identity entries ({@code {name, path}}), or null
     */
    public CompletableFuture<Void> steer(
            String provider,
            String sessionId,
            String runtimeSessionEpoch,
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            JsonArray skills
    ) {
        return steer(provider, sessionId, runtimeSessionEpoch, steerId, text, attachments, null, null, skills);
    }

    /**
     * Inject a steer aimed at the exact native turn the webview clicked.
     *
     * @param threadId native thread captured at click time, or null
     * @param turnId   native turn captured at click time, or null
     */
    public CompletableFuture<Void> steer(
            String provider,
            String sessionId,
            String runtimeSessionEpoch,
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            String threadId,
            String turnId
    ) {
        return steer(provider, sessionId, runtimeSessionEpoch, steerId, text, attachments,
                threadId, turnId, null);
    }

    /**
     * Inject a steer aimed at the exact native turn the webview clicked, with
     * the selected Codex skill inputs.
     */
    public CompletableFuture<Void> steer(
            String provider,
            String sessionId,
            String runtimeSessionEpoch,
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            String threadId,
            String turnId,
            JsonArray skills
    ) {
        if (!CLAUDE_PROVIDER.equals(provider)
                && !CODEX_PROVIDER.equals(provider)
                && !PI_PROVIDER.equals(provider)) {
            LOG.info("[SessionSteerService] Rejecting steer: provider=" + provider + " cannot steer");
            return CompletableFuture.completedFuture(
                    publish(rejected(sessionId, steerId, "unsupported_provider")));
        }
        if (sessionId == null || sessionId.isBlank()) {
            return CompletableFuture.completedFuture(
                    publish(rejected(sessionId, steerId, "invalid_session")));
        }
        boolean codex = CODEX_PROVIDER.equals(provider);
        boolean pi = PI_PROVIDER.equals(provider);
        PendingSteer attempt = new PendingSteer(
                provider, sessionId, runtimeSessionEpoch,
                codex ? threadId : null,
                codex || pi ? turnId : null);
        if (codex && (!sessionId.equals(threadId) || turnId == null || turnId.isBlank()
                || runtimeSessionEpoch == null || runtimeSessionEpoch.isBlank())) {
            return CompletableFuture.completedFuture(
                    publish(attempt.scoped(rejected(sessionId, steerId, "no_active_turn"))));
        }
        if (pi && (turnId == null || turnId.isBlank() || runtimeSessionEpoch == null || runtimeSessionEpoch.isBlank())) {
            return CompletableFuture.completedFuture(
                    publish(attempt.scoped(rejected(sessionId, steerId, "no_active_turn"))));
        }
        if ((!codex && !pi && claudeSDKBridge == null)
                || (codex && codexSDKBridge == null)
                || (pi && piCliBridge == null)) {
            LOG.info("[SessionSteerService] Rejecting steer: no live bridge for " + provider);
            return CompletableFuture.completedFuture(
                    publish(attempt.scoped(rejected(sessionId, steerId, "runtime_closed"))));
        }
        // Atomic claim: putIfAbsent closes the check-then-act window, so two
        // concurrent attempts under the same id cannot both be dispatched.
        PendingSteer claimed = pending.putIfAbsent(steerId, attempt);
        if (claimed != null) {
            // Same attempt id already dispatched for this session. Do NOT publish
            // a duplicate_steer_id reject: the webview would restore the row to
            // the queue and the idle dispatcher would then send it as a normal
            // message, running the prompt twice (review round 2, item 4). Keep
            // the original pending record: its own terminal receipt settles the
            // row exactly once, and a re-steer of a pending id is a no-op.
            LOG.info("[SessionSteerService] Duplicate steer attempt " + steerId
                    + " is already in flight; keeping the original pending");
            return CompletableFuture.completedFuture(null);
        }

        CompletableFuture<JsonObject> dispatch;
        synchronized (dispatchLock) {
            // While waiting for the lock the session can be replaced or the
            // epoch rotate, which drops the record. Re-check identity before
            // writing so a steer prepared against a retired turn is not pushed
            // into the daemon, and the next steer for this session is let
            // through instead of waiting behind a dead request (the earlier
            // image preparation either failed or was cancelled).
            if (pending.get(steerId) != attempt) {
                return CompletableFuture.completedFuture(
                        publish(attempt.scoped(rejected(sessionId, steerId, "runtime_closed"))));
            }
            dispatch = codex
                    ? codexSDKBridge.steerLive(
                            steerId, text, attachments, runtimeSessionEpoch, sessionId, threadId, turnId,
                            skills)
                    : pi
                    ? piCliBridge.steerLive(
                            steerId, text, attachments, runtimeSessionEpoch, sessionId, turnId)
                    : claudeSDKBridge.steerLive(
                            steerId, text, attachments, sessionId, runtimeSessionEpoch);
        }
        if (dispatch == null) {
            pending.remove(steerId, attempt);
            return CompletableFuture.completedFuture(
                    publish(attempt.scoped(rejected(sessionId, steerId, "runtime_closed"))));
        }
        return dispatch.handle((result, error) -> {
            if ((codex || pi) && pending.get(steerId) != attempt) {
                return null;
            }
            if (error != null && !codex && !pi) {
                LOG.warn("[SessionSteerService] steer dispatch failed: " + error.getMessage());
                pending.remove(steerId, attempt);
                publish(attempt.scoped(rejected(sessionId, steerId, "runtime_closed")));
                return null;
            }
            SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);
            if (SteerReceiptMapper.REJECTED.equals(outcome.getStatus())) {
                // A reject means the daemon never took it: drop the record so a
                // re-steer under the same id (R2-1) is dispatched normally.
                if (!pending.remove(steerId, attempt)) {
                    return null;
                }
            }
            if (outcome.isUnconfirmed()) {
                // The daemon call timed out or reported an RPC error whose write
                // state is unknown, so the steer may still be on its way. Keep the
                // record and report an unconfirmed accept: the row stays in the
                // steering state until an authoritative receipt or the turn end
                // settles it (review item 4).
                LOG.info("[SessionSteerService] steer " + steerId + " is unconfirmed");
            }
            JsonObject receipt = fromOutcome(sessionId, steerId, result, outcome);
            if ((codex || pi) && outcome.isUnconfirmed()) {
                receipt.addProperty("deliveryUnconfirmed", true);
            }
            publish(attempt.scoped(receipt));
            return null;
        });
    }

    /**
     * Release the in-flight record for an attempt that reached a terminal
     * receipt (folded / undelivered / rejected).
     *
     * <p>Without this an accepted attempt would stay recorded until the session
     * was replaced, so a long session accumulates one record per steer and a
     * later attempt under the same id is mistaken for a duplicate.
     *
     * @param steerId the attempt id named by the receipt, may be null
     */
    public void onTerminalReceipt(String steerId) {
        if (steerId == null || steerId.isEmpty()) {
            return;
        }
        PendingSteer attempt = pending.get(steerId);
        if (attempt != null && attempt.turnId == null && pending.remove(steerId, attempt)) {
            LOG.info("[SessionSteerService] Released settled steer " + steerId);
        }
    }

    /**
     * Forget every in-flight attempt. Called when the session is replaced: a
     * record must never outlive the session it was steered into.
     *
     * @param sessionId the newly bound session id, or null when clearing
     */
    public void onSessionReplaced(String sessionId) {
        pending.values().removeIf(attempt -> !attempt.sessionId.equals(sessionId));
    }

    /** A terminal Codex event can retire only the exact target captured at dispatch. */
    boolean settleCodexSteer(JsonObject receipt) {
        return settleNativeSteer(CODEX_PROVIDER, receipt);
    }

    boolean settlePiSteer(JsonObject receipt) {
        return settleNativeSteer(PI_PROVIDER, receipt);
    }

    private boolean settleNativeSteer(String provider, JsonObject receipt) {
        String id = stringField(receipt, "steerId");
        PendingSteer attempt = id == null ? null : pending.get(id);
        return attempt != null && provider.equals(attempt.provider) && attempt.matches(receipt) && pending.remove(id, attempt);
    }

    /** Number of in-flight attempts, for tests and diagnostics. */
    int pendingCount() {
        return pending.size();
    }

    private Void publish(JsonObject receipt) {
        try {
            receiptSink.accept(receipt);
        } catch (RuntimeException e) {
            LOG.warn("[SessionSteerService] Failed to publish steer receipt: " + e.getMessage());
        }
        return null;
    }

    /**
     * Build the receipt from a mapped outcome. A reject carries the daemon's
     * reason; an accept carries the assigned CLI uuid when the daemon named one.
     */
    private static JsonObject fromOutcome(
            String sessionId, String steerId, JsonObject result, SteerReceiptMapper.Outcome outcome) {
        JsonObject receipt = base(sessionId, steerId, outcome.getStatus());
        if (SteerReceiptMapper.REJECTED.equals(outcome.getStatus())) {
            receipt.addProperty("reason", outcome.getReason());
            return receipt;
        }
        // An RPC error that may already have written the steer is reported as an
        // unconfirmed accept, so the webview keeps the row steering instead of
        // requeuing a message that may already be running.
        if (outcome.isUnconfirmed() && result != null && result.has("errorCode")) {
            receipt.addProperty("deliveryUnconfirmed", true);
        }
        String steerUuid = stringField(result, "steerUuid");
        if (steerUuid != null && !steerUuid.isEmpty()) {
            receipt.addProperty("steerUuid", steerUuid);
        }
        return receipt;
    }

    private static JsonObject rejected(String sessionId, String steerId, String reason) {
        JsonObject receipt = base(sessionId, steerId, SteerReceiptMapper.REJECTED);
        receipt.addProperty("reason", reason);
        return receipt;
    }

    private static JsonObject base(String sessionId, String steerId, String status) {
        JsonObject receipt = new JsonObject();
        receipt.addProperty("steerId", steerId != null ? steerId : "");
        receipt.addProperty("sessionId", sessionId != null ? sessionId : "");
        receipt.addProperty("status", status);
        return receipt;
    }

    private static String stringField(JsonObject object, String name) {
        if (object == null || !object.has(name) || object.get(name).isJsonNull()
                || !object.get(name).isJsonPrimitive()) {
            return null;
        }
        return object.get(name).getAsString();
    }
}
