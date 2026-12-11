package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.CustomModelContextWindowProvider;
import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/**
 * Regression tests for usage-display invalidation across the WebView and IDE status bar.
 */
public class UsagePushServiceTest {

    @Rule
    public final TemporaryFolder temporaryFolder = new TemporaryFolder();

    @Test
    public void codexRecoveryAndSettingsRefreshKeepTheCustomWindowUntilItIsRemoved() throws Exception {
        Path config = temporaryFolder.newFile("config.json").toPath();
        Files.writeString(config, """
                {"customModelContextWindows":{"codex":{"custom-model":256000}}}
                """);
        CustomModelContextWindowProvider windows = CustomModelContextWindowProvider.createForTests(config);
        CustomModelContextWindowProvider.setInstanceForTests(windows);
        try {
            HandlerContext context = createContext();
            ClaudeSession session = new ClaudeSession(null, null, null, null);
            session.setProvider("codex");
            session.setModelVerbatim("custom-model");
            JsonObject raw = JsonParser.parseString("""
                    {"usage":{"input_tokens":139800,"model_context_window":475000}}
                    """).getAsJsonObject();
            session.getState().replaceMessages(List.of(
                    new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, "done", raw)));
            context.setSession(session);
            context.setCurrentProvider("codex");
            RecordingUsagePushService service = new RecordingUsagePushService(context);

            assertTrue(service.pushCurrentUsageIfAvailable(() -> 200_000));
            assertEquals(256_000, service.lastPayload.get("maxTokens").getAsInt());
            assertEquals(139_800, service.lastPayload.get("usedTokens").getAsInt());
            service.pushUsageUpdateAfterModelChange(200_000);
            assertEquals(256_000, service.lastPayload.get("maxTokens").getAsInt());

            Files.writeString(config, "{}");
            windows.invalidateCache();
            service.pushUsageUpdateAfterModelChange(200_000);
            assertEquals(475_000, service.lastPayload.get("maxTokens").getAsInt());
        } finally {
            CustomModelContextWindowProvider.setInstanceForTests(null);
        }
    }

    /**
     * Verifies clearing usage invokes the status-bar side effect and sends a WebView
     * payload that marks usage unknown without fabricating numerator or capacity values.
     */
    @Test
    public void clearUsageDisplayClearsStatusBarAndSendsUnknownWebviewPayload() {
        RecordingUsagePushService service = new RecordingUsagePushService(createContext());

        service.clearUsageDisplay();

        assertEquals(1, service.statusBarClearCount);
        assertEquals(1, service.payloadCount);
        assertNotNull(service.lastPayload);
        assertEquals(0, service.lastPayload.get("percentage").getAsInt());
        assertFalse(service.lastPayload.has("usedTokens"));
        assertFalse(service.lastPayload.has("maxTokens"));
        assertFalse(service.lastPayload.has("totalTokens"));
        assertFalse(service.lastPayload.has("limit"));
    }

    /**
     * Creates a minimal handler context; overridden sinks keep the test independent
     * from a running IntelliJ Application and JCEF browser.
     */
    private static HandlerContext createContext() {
        return new HandlerContext(null, null, null, null, new HandlerContext.JsCallback() {
            @Override
            public void callJavaScript(String functionName, String... args) {
                // No-op: the recording service intercepts the payload before JCEF.
            }

            @Override
            public String escapeJs(String str) {
                return str;
            }
        });
    }

    /**
     * Captures both display consumers invoked by the production clear orchestration.
     */
    private static final class RecordingUsagePushService extends UsagePushService {
        private int statusBarClearCount;
        private int payloadCount;
        private JsonObject lastPayload;

        /**
         * Creates a recorder backed by the supplied minimal handler context.
         */
        private RecordingUsagePushService(HandlerContext context) {
            super(context);
        }

        /**
         * Records the IDE status-bar invalidation side effect.
         */
        @Override
        void clearStatusBarUsage() {
            statusBarClearCount++;
        }

        /**
         * Records the exact payload that would be delivered to the WebView.
         */
        @Override
        void sendUsagePayload(JsonObject usageUpdate) {
            payloadCount++;
            lastPayload = usageUpdate.deepCopy();
        }
    }
}
