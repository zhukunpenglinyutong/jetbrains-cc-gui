package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.handler.CodexInteractionHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/** Holds the real bridge at daemon startup so the page can invalidate a pending command. */
public class CodexControlStartupTest {
    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    @Test
    public void rechecksOwnershipAfterStartingDaemon() throws Exception {
        for (String command : List.of("codex_compact", "codex_review", "execute_codex_plan")) {
            for (String change : List.of("none", "stop", "thread", "model", "supplier")) {
                verify(command, change);
            }
        }
    }

    private void verify(String command, String change) throws Exception {
        Path root = temporary.newFolder().toPath();
        Gate daemon = new Gate();
        CodemossSettingsService settings = new CodemossSettingsService() {
            @Override
            public String getCodexRuntimeAccessMode() { return CODEX_RUNTIME_ACCESS_CLI_LOGIN; }

            @Override
            public JsonObject getActiveCodexProvider() { return new JsonObject(); }
        };
        CodexSDKBridge bridge = new CodexSDKBridge(root, settings, () -> daemon, root.toString());
        ClaudeSession session = new ClaudeSession(null, null, bridge, null);
        session.setProvider("codex");
        session.setSessionInfo("first", root.toString());
        session.getState().setSupplierId("codex", null);
        session.setModelVerbatim("fixture-model");
        bridge.setSessionSupplierResolver(() -> session.getState().getRuntimeSupplierId("codex"));
        var replies = new LinkedBlockingQueue<JsonObject>();
        HandlerContext context = new HandlerContext(null, null, bridge, settings, new HandlerContext.JsCallback() {
            @Override
            public void callJavaScript(String name, String... args) {
                if ("onCodexInteractionResponse".equals(name)) {
                    replies.add(JsonParser.parseString(args[0]).getAsJsonObject());
                }
            }

            @Override
            public String escapeJs(String value) { return value; }
        });
        context.setSession(session);
        try {
            JsonObject request = new JsonObject();
            request.addProperty("threadId", "first");
            request.addProperty("requestId", "fixture");
            request.addProperty("planItemId", "plan");
            request.addProperty("planText", "Sample plan");
            new CodexInteractionHandler(context).handle(command, request.toString());
            String scenario = command + "/" + change;
            assertTrue(scenario, daemon.entered.await(5, TimeUnit.SECONDS));
            switch (change) {
                case "stop" -> session.interrupt().get(5, TimeUnit.SECONDS);
                case "thread" -> session.setSessionInfo("second", root.toString());
                case "model" -> session.setModelVerbatim("new-model");
                case "supplier" -> session.getState().setSupplierId("codex", "new-supplier");
                default -> { }
            }
            daemon.release.countDown();
            JsonObject result = replies.poll(5, TimeUnit.SECONDS);
            assertNotNull(scenario, result);
            assertEquals(scenario, "none".equals(change) ? 1 : 0, daemon.commands.get());
            if (!"none".equals(change)) {
                assertTrue(scenario, result.has("error"));
            }
        } finally {
            daemon.release.countDown();
            bridge.cleanupAllProcesses();
        }
    }

    private static final class Gate extends DaemonBridge {
        private final CountDownLatch entered = new CountDownLatch(1);
        private final CountDownLatch release = new CountDownLatch(1);
        private final AtomicInteger commands = new AtomicInteger();
        private volatile boolean alive;

        private Gate() { super(null, null, null); }

        @Override
        public boolean start() {
            entered.countDown();
            try {
                alive = release.await(10, TimeUnit.SECONDS);
                return alive;
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return false;
            }
        }

        @Override
        public boolean isAlive() { return alive; }

        @Override
        public void stop() { alive = false; }

        @Override
        public CompletableFuture<Boolean> sendCommand(String method, JsonObject params, DaemonOutputCallback callback) {
            if (List.of("codex.compact", "codex.review", "codex.executePlan").contains(method)) {
                commands.incrementAndGet();
            }
            return CompletableFuture.completedFuture(true);
        }
    }
}
