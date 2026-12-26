package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.provider.common.CodexFixtureDaemon;
import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * End-to-end coverage for the Codex steer path.
 *
 * <p>Unlike the layer tests, this drives the production chain: the Java
 * session service hands the steer to {@link CodexSDKBridge}, the bridge calls
 * {@code codex.steer} on a real {@code daemon.js} process, the daemon routes it
 * to the Codex service, the service sends {@code turn/steer} to the native
 * peer, and the native turn's terminal produces the receipt that travels back
 * to the Java listener.
 *
 * <p>The native peer is the repository's stdio test double, so no real Codex
 * account or network access is involved.
 */
public class CodexSteerTransportIntegrationTest {
    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    /**
     * A steer into a running turn reaches the native peer and comes back as a
     * folded receipt that names the steered attempt.
     */
    @Test
    public void steerIntoARunningTurnIsFoldedAndReportedBack() throws Exception {
        try (Fixture fixture = this.fixture("steer-turn")) {
            CompletableFuture<SDKResult> send = fixture.send();
            fixture.awaitEvent("turnStarted");
            assertFalse(send.isDone());

            JsonObject accepted = fixture.steer("steer-1", "Use B").get(20, TimeUnit.SECONDS);
            assertTrue(accepted.toString(), accepted.get("accepted").getAsBoolean());

            JsonObject receipt = fixture.awaitSteerReceipt();
            assertEquals("steer-1", receipt.get("steerId").getAsString());
            assertEquals("folded", receipt.get("status").getAsString());
            assertEquals("th-test-root-0001", receipt.get("sessionId").getAsString());

            // The native peer really received the steer.
            assertNotNull(fixture.trace().stream()
                    .filter(event -> "client_message".equals(string(event, "kind"))
                            && "turn/steer".equals(string(event, "method")))
                    .findFirst().orElseThrow());
            // The steered text was echoed back by the native turn.
            assertTrue(fixture.callback.messages.stream()
                    .anyMatch(message -> message.contains("Steered: Use B")));
            assertTrue(send.get(20, TimeUnit.SECONDS).success);
        }
    }

    /**
     * A turn that fails after the steer was acknowledged still counts as
     * delivered: the acknowledgement proves the runtime took the message.
     */
    @Test
    public void steerIntoAFailingTurnIsReportedFolded() throws Exception {
        try (Fixture fixture = this.fixture("steer-turn")) {
            CompletableFuture<SDKResult> send = fixture.send();
            fixture.awaitEvent("turnStarted");

            JsonObject result = fixture.steer("steer-fail-1", "FAIL_TURN please").get(20, TimeUnit.SECONDS);
            assertTrue(result.toString(), result.get("accepted").getAsBoolean());

            JsonObject receipt = fixture.awaitSteerReceipt();
            assertEquals("steer-fail-1", receipt.get("steerId").getAsString());
            assertEquals("folded", receipt.get("status").getAsString());
            assertFalse(send.get(20, TimeUnit.SECONDS).success);
        }
    }

    /**
     * A steer aimed at a turn that already ended is refused instead of being
     * injected into a later turn.
     */
    @Test
    public void steerAfterTheTurnEndedIsRejectedWithoutTouchingThePeer() throws Exception {
        try (Fixture fixture = this.fixture("steer-turn")) {
            CompletableFuture<SDKResult> send = fixture.send();
            fixture.awaitEvent("turnStarted");

            // Finish the turn first, then steer: the native turn id is stale.
            fixture.bridge.abortCodexTurn("fixture", fixture.cwd.toString());
            send.get(20, TimeUnit.SECONDS);

            JsonObject result = fixture.steer("steer-late-1", "too late").get(20, TimeUnit.SECONDS);
            assertFalse(result.toString(), result.get("accepted").getAsBoolean());
            assertEquals("no_active_turn", result.get("reason").getAsString());
            assertFalse(fixture.trace().stream()
                    .anyMatch(event -> "turn/steer".equals(string(event, "method"))));
        }
    }

    @Test
    public void selectedFilesAndSkillReachTheNativeInput() throws Exception {
        try (Fixture fixture = this.fixture("steer-turn")) {
            CompletableFuture<SDKResult> send = fixture.send();
            fixture.awaitEvent("turnStarted");
            String id = "th-test-root-0001";
            JsonObject caps = fixture.bridge.getCapabilities(id).get(10, TimeUnit.SECONDS);
            ClaudeSession session = new ClaudeSession(null, null, fixture.bridge, null);
            session.getState().setProvider("codex");
            session.getState().setSessionId(id);
            session.steer("steer-files", "$check @code.ts, then @code.ts.", null,
                    List.of("/one/code.ts", "/two with spaces/code.ts"), id, string(caps, "runtimeSessionEpoch"),
                    id, string(caps, "turnId"), JsonParser.parseString("""
                            [{"name":"check","path":"/one/SKILL.md"}]
                            """).getAsJsonArray()).get(20, TimeUnit.SECONDS);
            assertTrue(send.get(20, TimeUnit.SECONDS).success);
            assertTrue(fixture.callback.messages.stream().anyMatch(message -> message.contains("Steered: $check")
                    && message.contains("/one/code.ts") && message.contains("/two with spaces/code.ts")
                    && message.contains("/one/SKILL.md")));
        }
    }

    @Test
    public void interruptedAcknowledgementHasNoInsertionProof() throws Exception {
        try (Fixture fixture = fixture("steer-turn")) {
            CompletableFuture<SDKResult> send = fixture.send();
            fixture.awaitEvent("turnStarted");
            assertTrue(fixture.steer("steer-ack", "ACK_ONLY").get(10, TimeUnit.SECONDS).get("accepted").getAsBoolean());
            fixture.bridge.abortCodexTurn("fixture", fixture.cwd.toString());
            send.get(20, TimeUnit.SECONDS);
            assertEquals("delivery_unknown", string(fixture.awaitSteerReceipt(), "reason"));
            assertEquals(1, fixture.receipts.size());
        }
    }

    @Test
    public void disconnectAfterPeerWriteLeavesDeliveryUnknown() throws Exception {
        try (Fixture fixture = fixture("steer-turn")) {
            fixture.send();
            fixture.awaitEvent("turnStarted");
            JsonObject stale = fixture.bridge.steerLive("stale", "old", null, "expired", "old", null, null)
                    .get(5, TimeUnit.SECONDS);
            assertFalse(stale.get("accepted").getAsBoolean());
            CompletableFuture<JsonObject> pending = fixture.steer("steer-held", "HOLD_REPLY");
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (fixture.trace().stream().noneMatch(event -> "turn/steer".equals(string(event, "method")))
                    && System.nanoTime() < deadline) Thread.sleep(10);
            assertEquals(1, fixture.trace().stream().filter(event -> "turn/steer".equals(string(event, "method"))).count());
            fixture.daemon.stop();
            assertTrue(pending.get(5, TimeUnit.SECONDS) == null);
        }
    }

    private Fixture fixture(String scenario) throws Exception {
        Path root = Files.createTempDirectory(this.folder.getRoot().toPath(), scenario + "-");
        Path cwd = Files.createDirectory(root.resolve("workspace"));
        Path trace = root.resolve("trace.ndjson");
        AtomicReference<Process> process = new AtomicReference<>();
        CodexFixtureDaemon daemon = new CodexFixtureDaemon(
                Path.of(System.getProperty("user.dir")), root, scenario, trace, process);
        CodexSDKBridge bridge = new CodexSDKBridge(root, new FixtureSettings(), () -> daemon, root.toString());
        bridge.setSteerChannelIdResolver(() -> "fixture");
        bridge.setSteerSessionIdResolver(() -> "th-test-root-0001");
        Fixture fixture = new Fixture(bridge, daemon, cwd, trace, process, root.toString());
        // The authoritative steer receipt travels through the bridge's steer
        // listener, not the runtime-event callback: the daemon emits it as a
        // process-level codex_event whose kind is steerResult.
        bridge.addSteerEventListener((event, data) -> fixture.receipts.add(data.deepCopy()));
        return fixture;
    }

    private static String string(JsonObject object, String field) {
        return object != null && object.has(field) && object.get(field).isJsonPrimitive()
                ? object.get(field).getAsString() : null;
    }

    private static final class FixtureSettings extends CodemossSettingsService {
        @Override
        public String getCodexRuntimeAccessMode() {
            return "cli_login";
        }

        @Override
        public JsonObject getActiveCodexProvider() {
            return new JsonObject();
        }
    }

    /** Records the provider events and messages the bridge delivers. */
    private static final class Callback implements com.github.claudecodegui.provider.common.MessageCallback {
        private final List<JsonObject> events = new CopyOnWriteArrayList<>();
        private final List<String> messages = new CopyOnWriteArrayList<>();

        @Override
        public void onMessage(String type, String content) {
            if ("codex_runtime_event".equals(type)) {
                this.events.add(JsonParser.parseString(content).getAsJsonObject());
            } else {
                this.messages.add(type + ":" + content);
            }
        }

        @Override
        public void onError(String error) {
            this.messages.add("error:" + error);
        }

        @Override
        public void onComplete(SDKResult result) {
            this.messages.add("complete:" + result.success);
        }
    }

    private static final class Fixture implements AutoCloseable {
        private final CodexSDKBridge bridge;
        private final CodexFixtureDaemon daemon;
        private final Path cwd;
        private final Path trace;
        private final AtomicReference<Process> process;
        private final String scope;
        private final Callback callback = new Callback();
        /** Authoritative steer receipts delivered by the bridge's steer listener. */
        private final List<JsonObject> receipts = new CopyOnWriteArrayList<>();

        private Fixture(CodexSDKBridge bridge, CodexFixtureDaemon daemon, Path cwd, Path trace,
                        AtomicReference<Process> process, String scope) {
            this.bridge = bridge;
            this.daemon = daemon;
            this.cwd = cwd;
            this.trace = trace;
            this.process = process;
            this.scope = scope;
        }

        private CompletableFuture<JsonObject> steer(String steerId, String text) throws Exception {
            String id = "th-test-root-0001";
            JsonObject caps = bridge.getCapabilities(id).get(10, TimeUnit.SECONDS);
            return bridge.steerLive(steerId, text, null, string(caps, "runtimeSessionEpoch"), id,
                    string(caps, "threadId"), string(caps, "turnId"));
        }

        private CompletableFuture<SDKResult> send() {
            return this.bridge.sendMessage("fixture", "fixture prompt", null, this.cwd.toString(),
                    List.of(), "default", "test-model", "", "medium", null, this.callback, "client", new JsonObject());
        }

        private List<JsonObject> trace() throws Exception {
            return Files.exists(this.trace) ? Files.readAllLines(this.trace).stream().filter(line -> !line.isBlank())
                    .map(JsonParser::parseString).map(element -> element.getAsJsonObject()).toList() : List.of();
        }

        private JsonObject awaitEvent(String kind) throws Exception {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
            while (System.nanoTime() < deadline) {
                JsonObject found = this.callback.events.stream()
                        .filter(event -> kind.equals(string(event, "kind"))).findFirst().orElse(null);
                if (found != null) {
                    return found;
                }
                Thread.sleep(20);
            }
            throw new AssertionError("missing provider event: " + kind);
        }

        /** Waits for the steer receipt the bridge normalizes for its listeners. */
        private JsonObject awaitSteerReceipt() throws Exception {
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
            while (System.nanoTime() < deadline) {
                for (JsonObject receipt : this.receipts) {
                    if (receipt.has("steerId")) {
                        return receipt;
                    }
                }
                Thread.sleep(20);
            }
            throw new AssertionError("missing steer receipt");
        }

        @Override
        public void close() throws Exception {
            Process child = this.process.get();
            List<ProcessHandle> descendants = child == null ? List.of() : child.descendants().toList();
            this.bridge.cleanupAllProcesses();
            this.daemon.stop();
            if (child != null) {
                child.waitFor(10, TimeUnit.SECONDS);
            }
            for (ProcessHandle descendant : descendants) {
                descendant.onExit().get(10, TimeUnit.SECONDS);
            }
        }
    }
}
