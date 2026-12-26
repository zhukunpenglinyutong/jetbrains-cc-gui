package com.github.claudecodegui.ui.toolwindow;

import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonObject;
import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * Pins the steer receipt session filter: it compares the session id only, so a
 * receipt emitted at a turn boundary (where the runtime epoch may already have
 * been reset) still reaches the session it belongs to.
 */
public class SteerResultSessionFilterTest {

    /** Same session, different epoch: the receipt must still be delivered. */
    @Test
    public void epochMismatchStillBelongsToTheSession() {
        ClaudeSession session = claudeSession("session-1", "epoch-current");

        assertTrue(ClaudeChatWindow.isSteerResultForSession(session, receipt("session-1", "epoch-reset")));
    }

    /** The runtime-epoch filter is stricter and would drop the same receipt. */
    @Test
    public void runtimeEpochFilterWouldDropItWhichIsWhyItIsNotUsed() {
        ClaudeSession session = claudeSession("session-1", "epoch-current");

        assertFalse(ClaudeChatWindow.isClaudeRuntimeEventForSession(session, receipt("session-1", "epoch-reset")));
    }

    /** A receipt for another session is dropped. */
    @Test
    public void otherSessionIsRejected() {
        ClaudeSession session = claudeSession("session-1", "epoch-1");

        assertFalse(ClaudeChatWindow.isSteerResultForSession(session, receipt("session-2", "epoch-1")));
    }

    /** A receipt with no epoch still matches on the session id. */
    @Test
    public void missingEpochIsIrrelevant() {
        ClaudeSession session = claudeSession("session-1", "epoch-1");
        JsonObject receipt = new JsonObject();
        receipt.addProperty("steerId", "steer-1");
        receipt.addProperty("status", "folded");
        receipt.addProperty("sessionId", "session-1");

        assertTrue(ClaudeChatWindow.isSteerResultForSession(session, receipt));
    }

    /** A missing or non-string sessionId is not attributable to any session. */
    @Test
    public void missingOrNonStringSessionIdIsRejected() {
        ClaudeSession session = claudeSession("session-1", "epoch-1");

        JsonObject missing = new JsonObject();
        missing.addProperty("steerId", "steer-1");
        missing.addProperty("status", "folded");
        assertFalse(ClaudeChatWindow.isSteerResultForSession(session, missing));

        JsonObject numeric = new JsonObject();
        numeric.addProperty("sessionId", 42);
        assertFalse(ClaudeChatWindow.isSteerResultForSession(session, numeric));
    }

    /** A steer-capable Codex session receives the same session-scoped filter. */
    @Test
    public void codexProviderBelongsToTheSession() {
        ClaudeSession session = claudeSession("session-1", "epoch-1");
        session.getState().setProvider("codex");

        assertTrue(ClaudeChatWindow.isSteerResultForSession(session, receipt("session-1", "epoch-reset")));
        assertFalse(ClaudeChatWindow.isSteerResultForSession(session, receipt("session-2", "epoch-1")));
    }

    /** An unsupported provider cannot receive steer receipts. */
    @Test
    public void nonSteerableProviderIsRejected() {
        ClaudeSession session = claudeSession("session-1", "epoch-1");
        session.getState().setProvider("grok");

        assertFalse(ClaudeChatWindow.isSteerResultForSession(session, receipt("session-1", "epoch-1")));
    }

    /** No session, or no payload, means nothing to route. */
    @Test
    public void nullInputsAreRejected() {
        assertFalse(ClaudeChatWindow.isSteerResultForSession(null, receipt("session-1", "epoch-1")));
        assertFalse(ClaudeChatWindow.isSteerResultForSession(claudeSession("session-1", "epoch-1"), null));
    }

    /** A session that has not been assigned an id yet cannot match. */
    @Test
    public void sessionWithoutIdIsRejected() {
        ClaudeSession session = new ClaudeSession(null, null, null, null);

        assertFalse(ClaudeChatWindow.isSteerResultForSession(session, receipt("session-1", "epoch-1")));
    }

    /** Only settled statuses release the host-side in-flight record. */
    @Test
    public void terminalStatusesAreFoldedUndeliveredAndRejected() {
        for (String status : new String[]{"folded", "undelivered", "rejected"}) {
            assertTrue(status, ClaudeChatWindow.isTerminalSteerStatus(status(status)));
        }
        for (String status : new String[]{"accepted", "unknown", ""}) {
            assertFalse(status, ClaudeChatWindow.isTerminalSteerStatus(status(status)));
        }
        assertFalse(ClaudeChatWindow.isTerminalSteerStatus(null));
        assertFalse(ClaudeChatWindow.isTerminalSteerStatus(new JsonObject()));
    }

    // ------------------------------------------------------------------ helpers

    private static JsonObject status(String status) {
        JsonObject receipt = new JsonObject();
        receipt.addProperty("steerId", "steer-1");
        receipt.addProperty("status", status);
        return receipt;
    }

    private static ClaudeSession claudeSession(String sessionId, String epoch) {
        ClaudeSession session = new ClaudeSession(null, null, null, null);
        session.getState().setProvider("claude");
        session.getState().setSessionId(sessionId);
        session.getState().setRuntimeSessionEpoch(epoch);
        return session;
    }

    private static JsonObject receipt(String sessionId, String epoch) {
        JsonObject receipt = new JsonObject();
        receipt.addProperty("steerId", "steer-1");
        receipt.addProperty("status", "folded");
        receipt.addProperty("sessionId", sessionId);
        receipt.addProperty("runtimeSessionEpoch", epoch);
        return receipt;
    }
}
