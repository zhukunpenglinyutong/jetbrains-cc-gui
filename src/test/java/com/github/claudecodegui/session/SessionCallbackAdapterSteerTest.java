package com.github.claudecodegui.session;

import com.google.gson.JsonObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

/**
 * Pins the steer callback pass-through: receipts and capability answers reach
 * the webview, and a payload for a session this adapter no longer owns is
 * dropped instead of settling a row in the newly selected session.
 */
public class SessionCallbackAdapterSteerTest {

    /** A receipt for the bound session is forwarded as JSON. */
    @Test
    public void receiptForBoundSessionIsForwarded() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSessionIdReceived("session-1");

            adapter.onSteerReceipt(receipt("session-1", "steer-1", "accepted"));

            assertEquals(List.of("onSteerReceipt"), target.steerNames());
            JsonObject forwarded = target.lastJson();
            assertEquals("steer-1", forwarded.get("steerId").getAsString());
            assertEquals("accepted", forwarded.get("status").getAsString());
        } finally {
            adapter.dispose();
        }
    }

    /**
     * A terminal receipt must not overtake content that the adapter is still
     * holding in its streaming throttle.
     */
    @Test
    public void receiptFlushesPendingContentDeltasBeforeForwarding() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSessionIdReceived("session-1");
            adapter.onContentDelta("tail before receipt");

            adapter.onSteerReceipt(receipt("session-1", "steer-tail", "folded"));

            List<String> streamAndReceipt = target.forwardedNames().stream()
                    .filter(name -> "onContentDelta".equals(name) || "onSteerReceipt".equals(name))
                    .toList();
            assertEquals(List.of("onContentDelta", "onSteerReceipt"), streamAndReceipt);
        } finally {
            adapter.dispose();
        }
    }

    /** A receipt for another session must not land in this one. */
    @Test
    public void receiptForAnotherSessionIsDropped() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSessionIdReceived("session-1");

            adapter.onSteerReceipt(receipt("session-2", "steer-2", "rejected"));

            assertTrue(target.steerNames().isEmpty());
        } finally {
            adapter.dispose();
        }
    }

    /** Before any session id is published there is nothing to compare against. */
    @Test
    public void receiptBeforeAnySessionIdIsForwarded() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSteerReceipt(receipt("session-1", "steer-3", "accepted"));

            assertEquals(List.of("onSteerReceipt"), target.steerNames());
        } finally {
            adapter.dispose();
        }
    }

    /** Once a session is bound, a receipt with no id cannot be attributed. */
    @Test
    public void receiptWithoutSessionIdIsDroppedOnceBound() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSessionIdReceived("session-1");
            JsonObject anonymous = new JsonObject();
            anonymous.addProperty("steerId", "steer-anon");
            anonymous.addProperty("status", "undelivered");

            adapter.onSteerReceipt(anonymous);

            // Matches ClaudeChatWindow.isSteerResultForSession: both filters must
            // agree, or a receipt could pass one and be discarded by the other.
            assertTrue(target.steerNames().isEmpty());
        } finally {
            adapter.dispose();
        }
    }

    /** A deactivated adapter forwards nothing. */
    @Test
    public void inactiveAdapterDropsReceipts() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSessionIdReceived("session-1");
            adapter.deactivate();

            adapter.onSteerReceipt(receipt("session-1", "steer-4", "accepted"));

            assertTrue(target.steerNames().isEmpty());
        } finally {
            adapter.dispose();
        }
    }

    /** A null receipt is ignored rather than serialized into "null". */
    @Test
    public void nullReceiptIsIgnored() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSteerReceipt(null);

            assertTrue(target.steerNames().isEmpty());
        } finally {
            adapter.dispose();
        }
    }

    /** Capabilities for the bound session are forwarded. */
    @Test
    public void capabilitiesForBoundSessionAreForwarded() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSessionIdReceived("session-1");

            adapter.onSteerCapabilities(capabilities("session-1", true));

            assertEquals(List.of("onSteerCapabilities"), target.steerNames());
            assertTrue(target.lastJson().get("steer").getAsBoolean());
        } finally {
            adapter.dispose();
        }
    }

    /**
     * A first-turn probe carries an empty session id because the runtime has not
     * published one yet. It must still reach the webview or the steer button
     * never appears on the turn that needs it.
     */
    @Test
    public void capabilitiesWithUnboundSessionAreForwarded() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSessionIdReceived("session-1");

            adapter.onSteerCapabilities(capabilities("", true));

            assertEquals(List.of("onSteerCapabilities"), target.steerNames());
            assertTrue(target.lastJson().get("steer").getAsBoolean());
        } finally {
            adapter.dispose();
        }
    }

    /**
     * Capability answers are live booleans, not session-bound receipts: they
     * are forwarded even when the probing session id differs from the adapter's
     * bound id. The webview clears capabilities on every session switch and
     * re-probes each turn, so a late answer cannot leak into another session.
     */
    @Test
    public void capabilitiesForAnotherSessionAreForwarded() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            adapter.onSessionIdReceived("session-1");

            adapter.onSteerCapabilities(capabilities("session-2", true));

            assertEquals(List.of("onSteerCapabilities"), target.steerNames());
            assertTrue(target.lastJson().get("steer").getAsBoolean());
        } finally {
            adapter.dispose();
        }
    }

    /** The receipt survives JSON escaping intact. */
    @Test
    public void receiptJsonSurvivesEscaping() {
        RecordingTarget target = new RecordingTarget();
        SessionCallbackAdapter adapter = newAdapter(target);
        try {
            JsonObject receipt = receipt("session-1", "steer-5", "rejected");
            receipt.addProperty("reason", "no_active_turn");

            adapter.onSteerReceipt(receipt);

            assertEquals("no_active_turn", target.lastJson().get("reason").getAsString());
        } finally {
            adapter.dispose();
        }
    }

    // ------------------------------------------------------------------ helpers

    private static SessionCallbackAdapter newAdapter(RecordingTarget target) {
        return new SessionCallbackAdapter(null, target, null, () -> true, null);
    }

    private static JsonObject receipt(String sessionId, String steerId, String status) {
        JsonObject receipt = new JsonObject();
        receipt.addProperty("steerId", steerId);
        receipt.addProperty("sessionId", sessionId);
        receipt.addProperty("status", status);
        return receipt;
    }

    private static JsonObject capabilities(String sessionId, boolean steer) {
        JsonObject capabilities = new JsonObject();
        capabilities.addProperty("sessionId", sessionId);
        capabilities.addProperty("steer", steer);
        return capabilities;
    }

    /** Records the forwarded function names and the last JSON argument. */
    private static final class RecordingTarget implements SessionCallbackAdapter.JsTarget {
        final List<String> names = new ArrayList<>();
        private final List<String> args = new ArrayList<>();

        @Override
        public void callJavaScript(String functionName, String... values) {
            names.add(functionName);
            args.clear();
            for (String value : values) {
                args.add(value);
            }
        }

        List<String> forwardedNames() {
            return List.copyOf(names);
        }

        /** Steer callbacks only, so session-id publishing does not pollute the assertions. */
        List<String> steerNames() {
            List<String> steer = new ArrayList<>();
            for (String name : names) {
                if (name.startsWith("onSteer")) {
                    steer.add(name);
                }
            }
            return steer;
        }

        /** The last steer argument, unescaped back into parseable JSON. */
        JsonObject lastJson() {
            String raw = args.get(0);
            String unescaped = raw.replace("\\\\", "\\").replace("\\\"", "\"");
            return com.google.gson.JsonParser.parseString(unescaped).getAsJsonObject();
        }
    }
}
