package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class CodexMcpServerHandlerCallbackTest {

    @Test
    public void codexToolsUseProviderSpecificCallbackContract() {
        assertEquals(
                "window.updateCodexMcpServerTools",
                CodexMcpServerHandler.CODEX_MCP_TOOLS_CALLBACK);
    }

    private static final class CatalogFixture implements AutoCloseable {
        final CountDownLatch started = new CountDownLatch(2);
        final CompletableFuture<JsonObject> pending = new CompletableFuture<>();
        final List<String> replies = new CopyOnWriteArrayList<>();
        final CodexSDKBridge bridge = new CodexSDKBridge() {
            @Override
            public CompletableFuture<JsonObject> readCodexMcpStatus(String channelId, String cwd, String threadId) {
                started.countDown();
                return pending;
            }
        };
        final HandlerContext context = new HandlerContext(null, null, bridge, new CodemossSettingsService() {
            @Override public boolean isCodexConfigManagementAllowed() { return true; }
            @Override public String getEffectiveWorkingDirectory(String projectPath) { return "/project"; }
        }, new HandlerContext.JsCallback() {
            @Override public void callJavaScript(String name, String... args) { replies.add(name); }
            @Override public String escapeJs(String str) { return str; }
            @Override public HandlerContext.JsSender captureJavaScriptExecutor() { return replies::add; }
        });
        final CodexMcpServerHandler handler = new CodexMcpServerHandler(context, null);

        CatalogFixture() {
            context.setSession(new ClaudeSession(null, null, bridge, null));
        }

        CompletableFuture<Void> loadCatalog() {
            return CompletableFuture.allOf(handler.handleGetMcpServerStatus(),
                    handler.handleGetMcpServerTools("{\"serverId\":\"example\"}"));
        }

        @Override
        public void close() {
            pending.cancel(false);
            bridge.cleanupAllProcesses();
        }
    }

    @Test
    public void releaseCancelsTheOldCatalogReadsBeforeTheSessionIsReplaced() throws Exception {
        try (var fixture = new CatalogFixture()) {
            CompletableFuture<Void> read = fixture.loadCatalog();
            assertTrue(fixture.started.await(5, TimeUnit.SECONDS));

            // releaseThread closes the client before the replacement session is installed.
            fixture.context.beginSessionTransition();
            JsonObject closed = new JsonObject();
            closed.addProperty("error", "java.lang.RuntimeException: codex app-server client closed");
            fixture.pending.complete(closed);
            read.get(5, TimeUnit.SECONDS);
            assertTrue(fixture.replies.isEmpty());
        }
    }

    @Test
    public void lateResultsAreDroppedAndTheReplacementCanRefresh() throws Exception {
        try (var fixture = new CatalogFixture()) {
            CompletableFuture<Void> read = fixture.loadCatalog();
            assertTrue(fixture.started.await(5, TimeUnit.SECONDS));
            long transition = fixture.context.beginSessionTransition();
            fixture.context.setSession(new ClaudeSession(null, null, fixture.bridge, null));
            fixture.context.finishSessionTransition(transition);

            fixture.pending.complete(JsonParser.parseString("""
                    {"data":[{"name":"example","runtimeStatus":"connected","tools":{"lookup":{}}}]}
                    """).getAsJsonObject());
            read.get(5, TimeUnit.SECONDS);
            assertTrue(fixture.replies.isEmpty());

            fixture.loadCatalog().get(5, TimeUnit.SECONDS);
            assertEquals(2, fixture.replies.size());
            assertTrue(fixture.replies.stream().anyMatch(js -> js.contains("window.updateCodexMcpServerStatus") && js.contains("connected")));
            assertTrue(fixture.replies.stream().anyMatch(js -> js.contains("window.updateCodexMcpServerTools") && js.contains("lookup")));
        }
    }

    @Test
    public void toolsKeepTheErrorCodeOfTheCatalog() throws Exception {
        try (var fixture = new CatalogFixture()) {
            fixture.pending.complete(JsonParser.parseString("{\"error\":\"late\",\"errorCode\":\"timeout\"}").getAsJsonObject());
            JsonObject result = fixture.bridge.getMcpServerTools("example", null, "/project", null).get(5, TimeUnit.SECONDS);
            assertEquals("timeout", result.get("errorCode").getAsString());
        }
    }

    @Test
    public void currentCatalogErrorsStillSurface() {
        JsonObject failure = JsonParser.parseString("{\"error\":\"access denied\"}").getAsJsonObject();
        assertEquals("access denied", assertThrows(IllegalStateException.class,
                () -> CodexMcpServerHandler.projectNativeStatus(failure)).getMessage());
    }
}
