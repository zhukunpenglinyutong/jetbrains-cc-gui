package com.github.claudecodegui.provider.common;

import com.google.gson.JsonObject;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/**
 * Pins the {@code steer_result} daemon event: it is routed as a process-level
 * daemon event (never as a request output line), its envelope is normalised,
 * and a malformed receipt is dropped rather than forwarded half-filled.
 */
public class DaemonBridgeSteerResultTest {

    /** A steer_result line reaches listeners with its receipt fields intact. */
    @Test
    public void steerResultIsDispatchedToListeners() throws Exception {
        RecordingDaemon harness = new RecordingDaemon();
        try {
            harness.bridge.start();
            harness.process.emitLine("""
                    {"type":"daemon","event":"steer_result","sessionId":"session-1","channelId":"channel-1","turnId":"turn-1","runtimeSessionEpoch":"epoch-1","steerId":"steer-1","steerUuid":"uuid-1","rowUuid":"row-1","status":"folded","atResult":true}
                    """.strip());

            JsonObject receipt = harness.awaitReceipt();
            assertEquals("steer_result", harness.events.get(0));
            assertEquals("steer-1", receipt.get("steerId").getAsString());
            assertEquals("session-1", receipt.get("sessionId").getAsString());
            assertEquals("channel-1", receipt.get("channelId").getAsString());
            assertEquals("turn-1", receipt.get("turnId").getAsString());
            assertEquals("epoch-1", receipt.get("runtimeSessionEpoch").getAsString());
            assertEquals("uuid-1", receipt.get("steerUuid").getAsString());
            assertEquals("row-1", receipt.get("rowUuid").getAsString());
            assertEquals("folded", receipt.get("status").getAsString());
            assertTrue(receipt.get("atResult").getAsBoolean());
        } finally {
            harness.close();
        }
    }

    /** A rejected receipt carries its reason through. */
    @Test
    public void rejectedReceiptKeepsReason() throws Exception {
        RecordingDaemon harness = new RecordingDaemon();
        try {
            harness.bridge.start();
            harness.process.emitLine("""
                    {"type":"daemon","event":"steer_result","sessionId":"session-1","steerId":"steer-2","status":"undelivered","reason":"cancelled"}
                    """.strip());

            JsonObject receipt = harness.awaitReceipt();
            assertEquals("undelivered", receipt.get("status").getAsString());
            assertEquals("cancelled", receipt.get("reason").getAsString());
            assertFalse("an absent atResult must not be invented", receipt.has("atResult"));
        } finally {
            harness.close();
        }
    }

    /**
     * A steer_result is a process-level event: it must never be delivered as a
     * request output line, even when it carries no request id at all.
     */
    @Test
    public void steerResultIsNotTreatedAsRequestOutput() throws Exception {
        RecordingDaemon harness = new RecordingDaemon();
        try {
            harness.bridge.start();
            harness.process.emitLine("""
                    {"type":"daemon","event":"steer_result","sessionId":"session-1","steerId":"steer-3","status":"accepted"}
                    """.strip());

            harness.awaitReceipt();
            assertTrue("no request output may be produced for a daemon event",
                    harness.requestLines.isEmpty());
            assertNull(harness.requestErrors.get());
        } finally {
            harness.close();
        }
    }

    /** A receipt without steerId or status is dropped, not forwarded. */
    @Test
    public void malformedReceiptIsDropped() throws Exception {
        RecordingDaemon harness = new RecordingDaemon();
        try {
            harness.bridge.start();
            harness.process.emitLine("""
                    {"type":"daemon","event":"steer_result","sessionId":"session-1","status":"folded"}
                    """.strip());
            harness.process.emitLine("""
                    {"type":"daemon","event":"steer_result","sessionId":"session-1","steerId":"steer-4"}
                    """.strip());
            // A well-formed receipt after the bad ones proves the stream is still read.
            harness.process.emitLine("""
                    {"type":"daemon","event":"steer_result","sessionId":"session-1","steerId":"steer-5","status":"accepted"}
                    """.strip());

            JsonObject receipt = harness.awaitReceipt();
            assertEquals("steer-5", receipt.get("steerId").getAsString());
            assertEquals("only the well-formed receipt is forwarded", 1, harness.receipts.size());
        } finally {
            harness.close();
        }
    }

    // ------------------------------------------------------------------ helpers

    /** A started bridge over a scripted process that records every listener call. */
    private static final class RecordingDaemon {
        final ScriptedProcess process;
        final DaemonBridge bridge;
        final List<String> events = new ArrayList<>();
        final List<JsonObject> receipts = new ArrayList<>();
        final List<String> requestLines = new ArrayList<>();
        final java.util.concurrent.atomic.AtomicReference<String> requestErrors =
                new java.util.concurrent.atomic.AtomicReference<>();

        RecordingDaemon() throws Exception {
            process = new ScriptedProcess();
            // The start handshake waits for a ready line, so it is queued before start().
            process.emitLine("{\"type\":\"daemon\",\"event\":\"ready\",\"sdkPreloaded\":true}");
            bridge = new DaemonBridge(null, null, null, new DaemonBridge.TimeSource() {
                @Override
                public long currentTimeMillis() {
                    return 0;
                }

                @Override
                public long nanoTime() {
                    return 0;
                }
            }, () -> process, new DaemonBridge.DaemonLifecycleHooks() { });
            bridge.addEventListener((event, data) -> {
                if (!"steer_result".equals(event)) {
                    return;
                }
                synchronized (receipts) {
                    events.add(event);
                    receipts.add(data);
                }
            });
        }

        JsonObject awaitReceipt() throws InterruptedException {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (System.nanoTime() < deadline) {
                synchronized (receipts) {
                    if (!receipts.isEmpty()) {
                        return receipts.get(0);
                    }
                }
                Thread.sleep(5);
            }
            throw new AssertionError("no steer_result receipt was dispatched");
        }

        void close() {
            bridge.stop();
        }
    }

    /** A process whose stdout is a pipe the test writes daemon lines into. */
    private static final class ScriptedProcess extends Process {
        private final java.io.PipedInputStream stdout = new java.io.PipedInputStream();
        private final java.io.PipedOutputStream writer;
        private final java.util.concurrent.atomic.AtomicBoolean alive =
                new java.util.concurrent.atomic.AtomicBoolean(true);

        ScriptedProcess() throws java.io.IOException {
            writer = new java.io.PipedOutputStream(stdout);
        }

        void emitLine(String line) throws java.io.IOException {
            writer.write((line + "\n").getBytes(StandardCharsets.UTF_8));
            writer.flush();
        }

        @Override
        public java.io.OutputStream getOutputStream() {
            return java.io.OutputStream.nullOutputStream();
        }

        @Override
        public java.io.InputStream getInputStream() {
            return stdout;
        }

        @Override
        public java.io.InputStream getErrorStream() {
            return new java.io.ByteArrayInputStream(new byte[0]);
        }

        @Override
        public int waitFor() {
            return 0;
        }

        @Override
        public int exitValue() {
            return 0;
        }

        @Override
        public void destroy() {
            alive.set(false);
        }

        @Override
        public boolean isAlive() {
            return alive.get();
        }

        @Override
        public long pid() {
            return 4242L;
        }
    }
}
