package com.github.claudecodegui.session;

import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import org.junit.Assert;
import org.junit.Test;

/**
 * Pins the three receipt paths of {@link SteerReceiptMapper}: the daemon
 * accepted the steer, the daemon refused it, and the call timed out so delivery
 * is still unknown.
 */
public class SteerReceiptMapperTest {

    @Test
    public void acceptedResultMapsToAcceptedAndConfirmed() {
        JsonObject result = new JsonObject();
        result.addProperty("accepted", true);
        result.addProperty("steerId", "attempt-1");
        result.addProperty("steerUuid", "uuid-1");

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);

        Assert.assertEquals(SteerReceiptMapper.ACCEPTED, outcome.getStatus());
        Assert.assertNull(outcome.getReason());
        Assert.assertFalse(outcome.isUnconfirmed());
    }

    @Test
    public void rejectedResultMapsToRejectedWithDaemonReason() {
        JsonObject result = new JsonObject();
        result.addProperty("accepted", false);
        result.addProperty("steerId", "attempt-2");
        result.addProperty("reason", "session_mismatch");

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);

        Assert.assertEquals(SteerReceiptMapper.REJECTED, outcome.getStatus());
        Assert.assertEquals("session_mismatch", outcome.getReason());
        Assert.assertFalse(outcome.isUnconfirmed());
    }

    @Test
    public void rejectedResultWithoutReasonFallsBackToNoActiveTurn() {
        JsonObject result = new JsonObject();
        result.addProperty("accepted", false);

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);

        Assert.assertEquals(SteerReceiptMapper.REJECTED, outcome.getStatus());
        Assert.assertEquals(SteerReceiptMapper.NO_ACTIVE_TURN, outcome.getReason());
        Assert.assertFalse(outcome.isUnconfirmed());
    }

    @Test
    public void rejectedResultWithBlankReasonFallsBackToNoActiveTurn() {
        JsonObject result = new JsonObject();
        result.addProperty("accepted", false);
        result.addProperty("reason", "");

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);

        Assert.assertEquals(SteerReceiptMapper.REJECTED, outcome.getStatus());
        Assert.assertEquals(SteerReceiptMapper.NO_ACTIVE_TURN, outcome.getReason());
    }

    @Test
    public void nullResultIsUnconfirmedAcceptedNotRejected() {
        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(null);

        // A timeout must not put the row back in the queue: the daemon request was
        // never cancelled, so the steer may still be on its way.
        Assert.assertEquals(SteerReceiptMapper.ACCEPTED, outcome.getStatus());
        Assert.assertTrue(outcome.isUnconfirmed());
        Assert.assertNull(outcome.getReason());
    }

    /**
     * An RPC error whose write state is unknown may already have written the
     * steer, so it stays an unconfirmed accept rather than a reject (review
     * item 4).
     */
    @Test
    public void rpcErrorIsUnconfirmedAcceptWhenWriteStateIsUnknown() {
        JsonObject rpcError = new JsonObject();
        rpcError.addProperty("errorCode", "RPC_ERROR");

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(rpcError);

        Assert.assertEquals(SteerReceiptMapper.ACCEPTED, outcome.getStatus());
        Assert.assertTrue(outcome.isUnconfirmed());
        Assert.assertNull(outcome.getReason());
    }

    @Test
    public void resultWithoutAcceptedFieldIsRejected() {
        JsonObject result = new JsonObject();
        result.addProperty("steerId", "attempt-3");

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);

        Assert.assertEquals(SteerReceiptMapper.REJECTED, outcome.getStatus());
        Assert.assertEquals(SteerReceiptMapper.NO_ACTIVE_TURN, outcome.getReason());
        Assert.assertFalse(outcome.isUnconfirmed());
    }

    @Test
    public void nonBooleanAcceptedValueIsTreatedAsNotAccepted() {
        JsonObject result = new JsonObject();
        result.addProperty("accepted", "true");

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);

        Assert.assertEquals(SteerReceiptMapper.REJECTED, outcome.getStatus());
        Assert.assertEquals(SteerReceiptMapper.NO_ACTIVE_TURN, outcome.getReason());
    }

    @Test
    public void nullAcceptedValueIsTreatedAsNotAccepted() {
        JsonObject result = new JsonObject();
        result.add("accepted", JsonNull.INSTANCE);

        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);

        Assert.assertEquals(SteerReceiptMapper.REJECTED, outcome.getStatus());
        Assert.assertEquals(SteerReceiptMapper.NO_ACTIVE_TURN, outcome.getReason());
    }
}
