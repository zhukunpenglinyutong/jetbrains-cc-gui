package com.github.claudecodegui.session;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

/**
 * Maps the daemon's answer to a {@code claude.steer} request onto the receipt
 * the host shows to the webview.
 *
 * <p>Pure Java on purpose: no IntelliJ application is needed to test the
 * decision, and this is the only place that turns a timed-out daemon call into
 * something the UI acts on.
 */
public final class SteerReceiptMapper {

    /** Receipt status: the daemon accepted the injection, the CLI holds the steer. */
    public static final String ACCEPTED = "accepted";
    /** Receipt status: the daemon refused the steer before injecting it. */
    public static final String REJECTED = "rejected";
    /** Default reject reason when the daemon does not name one. */
    public static final String NO_ACTIVE_TURN = "no_active_turn";

    private SteerReceiptMapper() {
    }

    /**
     * Receipt status plus the reason, when there is one.
     */
    public static final class Outcome {
        private final String status;
        private final String reason;
        private final boolean unconfirmed;

        Outcome(String status, String reason, boolean unconfirmed) {
            this.status = status;
            this.reason = reason;
            this.unconfirmed = unconfirmed;
        }

        public String getStatus() {
            return status;
        }

        public String getReason() {
            return reason;
        }

        /**
         * Whether the daemon never answered, so delivery is still unknown.
         *
         * @return true when the outcome was inferred rather than reported
         */
        public boolean isUnconfirmed() {
            return unconfirmed;
        }
    }

    /**
     * Classify the daemon reply.
     *
     * <p>A timeout ({@code result == null}) is reported as {@link #ACCEPTED}
     * with {@link Outcome#isUnconfirmed()} set, never as a reject. The request
     * is not cancelled on the daemon side, so it can still inject the steer;
     * telling the webview it failed would put the row back in the queue while
     * the message is on its way, and the same prompt would then run twice.
     * Unconfirmed keeps the row in the {@code steering} state (visible but not
     * dispatchable) until an authoritative receipt or the turn end settles it.
     *
     * @param result daemon {@code done} result object, may be {@code null}
     * @return receipt to send to the webview
     */
    public static Outcome fromDaemonResult(JsonObject result) {
        if (result == null) {
            return new Outcome(ACCEPTED, null, true);
        }
        if (boolField(result, "accepted")) {
            return new Outcome(ACCEPTED, null, false);
        }
        return new Outcome(REJECTED, stringField(result, "reason", NO_ACTIVE_TURN), false);
    }

    private static boolean boolField(JsonObject result, String name) {
        JsonElement element = result.get(name);
        return element != null
                && !element.isJsonNull()
                && element.isJsonPrimitive()
                && element.getAsJsonPrimitive().isBoolean()
                && element.getAsBoolean();
    }

    private static String stringField(JsonObject result, String name, String fallback) {
        JsonElement element = result.get(name);
        if (element == null || element.isJsonNull() || !element.isJsonPrimitive()) {
            return fallback;
        }
        String value = element.getAsString();
        return value == null || value.isEmpty() ? fallback : value;
    }
}
