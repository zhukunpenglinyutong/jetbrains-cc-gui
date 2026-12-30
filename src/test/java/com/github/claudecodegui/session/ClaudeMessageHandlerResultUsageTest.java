package com.github.claudecodegui.session;

import com.github.claudecodegui.provider.CustomPricingProvider;
import com.github.claudecodegui.session.ClaudeSession.Message;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * Tests for {@link ClaudeMessageHandler}'s handleResult turnUsage stamping.
 *
 * <p>The result message's usage aggregates every API call of the turn
 * (SDKResultMessage.usage). handleResult must stamp it as the top-level
 * turnUsage field on the final assistant message for the per-turn token
 * display, without touching message.usage (the status-bar channel).</p>
 *
 * <p>handleResult is private and its fallback branch calls platform statics
 * (ClaudeNotifier), so these tests use reflection to seed
 * {@code currentAssistantMessage} and invoke the method directly — the same
 * pattern as {@link ClaudeMessageHandlerRawConsistencyTest}.</p>
 */
public class ClaudeMessageHandlerResultUsageTest {

    @Rule public TemporaryFolder temp = new TemporaryFolder();
    private ClaudeMessageHandler handler;
    private SessionState state;
    private RecordingCallback callback;

    @Before
    public void setUp() {
        CustomPricingProvider.setInstanceForTests(CustomPricingProvider.createForTests(temp.getRoot().toPath().resolve("config.json")));
        state = new SessionState();
        MessageParser messageParser = new MessageParser();
        MessageMerger messageMerger = new MessageMerger();
        Gson gson = new GsonBuilder().create();
        CallbackHandler callbackHandler = new CallbackHandler();
        callback = new RecordingCallback();
        callbackHandler.setCallback(callback);

        // No env mappings: pricing must stay on the built-in table, and must never read
        // the developer's real ~/.codemoss/config.json.
        handler = new ClaudeMessageHandler(
                null,
                state,
                callbackHandler,
                messageParser,
                messageMerger,
                gson,
                fakeSettings("{}")
        );
    }

    @After
    public void resetPricing() {
        CustomPricingProvider.setInstanceForTests(null);
    }

    @Test
    public void haikuPricesEachRequestOnceIncludingCacheButExcludingOutputFromTheThreshold() throws Exception {
        state.setModelVerbatim("claude-haiku-5.5[1m]");
        Message msg = newAssistantMessageWithUsage(1, 1);
        setCurrentAssistantMessage(msg);
        String first = """
                {"message_id":"first","input_tokens":100000,"output_tokens":10000}
                """;
        handler.onMessage("usage", first);
        handler.onMessage("usage", first);
        handler.onMessage("usage", """
                {"message_id":"second","input_tokens":50001,"cache_read_input_tokens":50000,"output_tokens":10000}
                """);
        invokeHandleResult("""
                {"type":"result","total_cost_usd":12,"usage":{"input_tokens":150001,"cache_read_input_tokens":50000,"output_tokens":20000}}
                """);
        // First request $0.015, second $0.0525005. The SDK dollar total includes previous turns.
        assertEquals(0.0675005, msg.raw.get("turnCostUsd").getAsDouble(), 1e-9);
    }

    @Test
    public void haikuOmitsAmbiguousLongTotalsButPricesShortTotals() throws Exception {
        state.setModelVerbatim("claude-haiku-5-5");
        Message msg = newAssistantMessageWithUsage(1, 1);
        setCurrentAssistantMessage(msg);
        invokeHandleResult("""
                {"type":"result","usage":{"input_tokens":100000}}
                """);
        assertEquals(0.01, msg.raw.get("turnCostUsd").getAsDouble(), 1e-9);
        invokeHandleResult("""
                {"type":"result","total_cost_usd":99,"usage":{"input_tokens":100001}}
                """);
        assertFalse(msg.raw.has("turnCostUsd"));
    }

    @Test
    public void fableUsesServedSpeedAndOneHourCacheWritesPerRequest() throws Exception {
        state.setModelVerbatim("claude-fable-5.2-fast");
        Message msg = newAssistantMessageWithUsage(1, 1);
        setCurrentAssistantMessage(msg);
        handler.onMessage("usage", """
                {"message_id":"a","speed":"standard","cache_creation_input_tokens":10000,"cache_creation":{"ephemeral_1h_input_tokens":5000}}
                """);
        handler.onMessage("usage", """
                {"message_id":"b","speed":"fast","input_tokens":10000}
                """);
        invokeHandleResult("""
                {"type":"result","usage":{"input_tokens":10000,"cache_creation_input_tokens":10000}}
                """);
        assertEquals(0.05 + 0.08 + 0.16, msg.raw.get("turnCostUsd").getAsDouble(), 1e-9);
    }

    @Test
    public void explicitPricesOverrideFastAndOneHourWriteRates() throws Exception {
        Files.writeString(temp.getRoot().toPath().resolve("config.json"), """
                {"customModelPricing":{"claude":{"claude-fable-5-2":{"inputCostPer1M":1,"cacheWriteCostPer1M":3}}}}
                """);
        state.setModelVerbatim("claude-fable-5-2");
        Message msg = newAssistantMessageWithUsage(1, 1);
        setCurrentAssistantMessage(msg);
        invokeHandleResult("""
                {"type":"result","usage":{"input_tokens":10000,"output_tokens":1000,"speed":"fast",
                "cache_creation_input_tokens":10000,"cache_creation":{"ephemeral_1h_input_tokens":5000}}}
                """);
        assertEquals(0.01 + 0.08 + 0.03, msg.raw.get("turnCostUsd").getAsDouble(), 1e-9);
    }

    /** Fake settings service returning a fixed claude settings JSON. */
    private static CodemossSettingsService fakeSettings(String settingsJson) {
        return new CodemossSettingsService() {
            @Override
            public JsonObject readClaudeSettings() throws IOException {
                return new Gson().fromJson(settingsJson, JsonObject.class);
            }
        };
    }

    /** A turn may stop at compaction before the next assistant starts. */
    @Test
    public void resultStampsLastAssistantWhenCompactionEndsTheTurn() throws Exception {
        Message msg = newAssistantMessageWithUsage(37, 353);
        this.state.addMessage(msg);
        this.setCurrentAssistantMessage(msg);
        this.handler.onMessage("system", """
                {"type":"system","subtype":"compact_boundary"}
                """);
        this.handler.onMessage("result", """
                {"type":"result","usage":{"output_tokens":4560}}
                """);
        assertTrue(msg.raw.has("turnUsage"));
        assertEquals(4560, msg.raw.getAsJsonObject("turnUsage").get("output_tokens").getAsInt());
    }

    /** A subsequent turn ending without an assistant row must not stamp onto an earlier closed row. */
    @Test
    public void resultAfterStreamEndDoesNotStampPreviousTurnClosedAssistant() throws Exception {
        Message msg = newAssistantMessageWithUsage(37, 353);
        this.state.addMessage(msg);
        this.setCurrentAssistantMessage(msg);
        this.handler.onMessage("system", """
                {"type":"system","subtype":"compact_boundary"}
                """);
        this.handler.onMessage("stream_end", "");
        this.handler.onMessage("result", """
                {"type":"result","usage":{"output_tokens":999}}
                """);
        assertTrue(!msg.raw.has("turnUsage"));
    }

    @Test
    public void resultStampsTurnUsageOnAssistantMessage() throws Exception {
        state.setModel("claude-sonnet-5-5");
        Message msg = newAssistantMessageWithUsage(37, 353);
        setCurrentAssistantMessage(msg);

        // Whole-turn aggregate from the result message: much larger than the
        // final call's usage because it sums every API call of the turn.
        invokeHandleResult("{\"type\":\"result\",\"subtype\":\"success\",\"usage\":{"
                + "\"input_tokens\":1200,\"cache_creation_input_tokens\":4096,"
                + "\"cache_read_input_tokens\":363100,\"output_tokens\":4560}}");

        assertTrue(msg.raw.has("turnUsage"));
        JsonObject turnUsage = msg.raw.getAsJsonObject("turnUsage");
        assertEquals(1200, turnUsage.get("input_tokens").getAsInt());
        assertEquals(4096, turnUsage.get("cache_creation_input_tokens").getAsInt());
        assertEquals(363100, turnUsage.get("cache_read_input_tokens").getAsInt());
        assertEquals(4560, turnUsage.get("output_tokens").getAsInt());
        // Sonnet 5.5 input, cache writes, cache reads and output, in USD per million.
        double expected = (1200 * 2 + 4096 * 2.5 + 363100 * 0.1 + 4560 * 10) / 1_000_000;
        assertEquals(expected, msg.raw.get("turnCostUsd").getAsDouble(), 0.000001);

        // The status-bar channel (message.usage = per-call context occupancy)
        // must keep the assistant message's own value, NOT the turn aggregate.
        JsonObject messageUsage = msg.raw.getAsJsonObject("message").getAsJsonObject("usage");
        assertEquals(37, messageUsage.get("input_tokens").getAsInt());
        assertEquals(353, messageUsage.get("output_tokens").getAsInt());
    }

    @Test
    public void billsTurnWithProviderMappedModelInsteadOfClaudeSlotId() throws Exception {
        Path config = Files.createTempFile("pricing-test", ".json");
        Files.writeString(config, "{\"customModelPricing\":{\"claude\":{\"deepseek-v4-flash\":{"
                + "\"inputCostPer1M\":1.0,\"outputCostPer1M\":2.0,\"cacheReadCostPer1M\":0.02}}}}");
        CustomPricingProvider.setInstanceForTests(CustomPricingProvider.createForTests(config));
        try {
            // Session selected the claude-sonnet-4-6 slot, but the provider env maps it to
            // deepseek-v4-flash (as in ~/.codemoss config). The turn must be billed at the
            // custom deepseek rate, NOT the built-in sonnet rate.
            handler = new ClaudeMessageHandler(
                    null,
                    state,
                    new CallbackHandler(),
                    new MessageParser(),
                    new MessageMerger(),
                    new GsonBuilder().create(),
                    fakeSettings("{\"env\":{\"ANTHROPIC_DEFAULT_SONNET_MODEL\":\"deepseek-v4-flash\"}}")
            );

            Message msg = newAssistantMessageWithUsage(37, 353);
            setCurrentAssistantMessage(msg);
            invokeHandleResult("{\"type\":\"result\",\"subtype\":\"success\",\"usage\":{"
                    + "\"input_tokens\":1200,\"cache_creation_input_tokens\":4096,"
                    + "\"cache_read_input_tokens\":363100,\"output_tokens\":4560}}");

            // 1200*1 + 363100*0.02 + 4560*2 per 1M = 0.0012 + 0.007262 + 0.00912
            assertEquals(0.017582, msg.raw.get("turnCostUsd").getAsDouble(), 0.000001);
        } finally {
            CustomPricingProvider.setInstanceForTests(null);
            Files.deleteIfExists(config);
        }
    }

    @Test
    public void resultPushesMessageUpdateAfterStampingTurnUsage() throws Exception {
        Message msg = newAssistantMessageWithUsage(37, 353);
        setCurrentAssistantMessage(msg);
        addMessageToState(msg);

        invokeHandleResult("{\"type\":\"result\",\"subtype\":\"success\",\"usage\":{"
                + "\"input_tokens\":1200,\"cache_creation_input_tokens\":4096,"
                + "\"cache_read_input_tokens\":363100,\"output_tokens\":4560}}");

        assertEquals(1, callback.messageUpdateCount);
        assertEquals(1, callback.lastMessages.size());
        assertTrue(callback.lastMessages.get(0).raw.has("turnUsage"));
        assertTrue(callback.lastMessages.get(0).raw.has("turnCostUsd"));
    }

    @Test
    public void pendingSupplierChangeDoesNotAlterTheActiveTurnsMappedPricing() throws Exception {
        Path config = Files.createTempFile("session-supplier-pricing", ".json");
        Files.writeString(config, "{\"customModelPricing\":{\"claude\":{\"deepseek-v4-flash\":{"
                + "\"inputCostPer1M\":1.0,\"outputCostPer1M\":2.0,\"cacheReadCostPer1M\":0.02}}}}");
        CustomPricingProvider.setInstanceForTests(CustomPricingProvider.createForTests(config));
        try {
            state.setSupplierId("claude", "selected");
            state.beginTurn();
            state.setSupplierId("claude", "next-turn");
            CodemossSettingsService settings = new CodemossSettingsService() {
                @Override
                public JsonObject readClaudeSettings() {
                    throw new AssertionError("An explicitly bound supplier must not use global pricing mappings");
                }

                @Override
                public List<JsonObject> getClaudeProviders() {
                    return List.of(new Gson().fromJson("{\"id\":\"selected\",\"settingsConfig\":{\"env\":{"
                            + "\"ANTHROPIC_DEFAULT_SONNET_MODEL\":\"deepseek-v4-flash\"}}}", JsonObject.class));
                }
            };
            handler = new ClaudeMessageHandler(null, state, new CallbackHandler(), new MessageParser(), new MessageMerger(), new Gson(), settings);
            Message message = newAssistantMessageWithUsage(37, 353);
            setCurrentAssistantMessage(message);
            invokeHandleResult("{\"type\":\"result\",\"subtype\":\"success\",\"usage\":{"
                    + "\"input_tokens\":1200,\"cache_read_input_tokens\":363100,\"output_tokens\":4560}}");
            assertEquals(0.017582, message.raw.get("turnCostUsd").getAsDouble(), 0.000001);
        } finally {
            CustomPricingProvider.setInstanceForTests(null);
            Files.deleteIfExists(config);
        }
    }

    @Test
    public void resultWithoutUsageDoesNotStampTurnUsage() throws Exception {
        Message msg = newAssistantMessageWithUsage(37, 353);
        setCurrentAssistantMessage(msg);

        invokeHandleResult("{\"type\":\"result\",\"subtype\":\"success\"}");

        assertFalse(msg.raw.has("turnUsage"));
    }

    @Test
    public void resultWithoutAssistantMessageIsIgnored() throws Exception {
        setCurrentAssistantMessage(null);

        // Must not throw even though there is no message to stamp.
        invokeHandleResult("{\"type\":\"result\",\"subtype\":\"success\",\"usage\":{"
                + "\"input_tokens\":1200,\"output_tokens\":456}}");
    }

    @Test
    public void resultDoesNotStampTurnCostWhenModelHasNoPricing() throws Exception {
        state.setModel("custom-claude-without-pricing");
        Message msg = newAssistantMessageWithUsage(37, 353);
        setCurrentAssistantMessage(msg);

        invokeHandleResult("{\"type\":\"result\",\"subtype\":\"success\",\"usage\":{"
                + "\"input_tokens\":1200,\"output_tokens\":456}}");

        assertTrue(msg.raw.has("turnUsage"));
        assertFalse(msg.raw.has("turnCostUsd"));
    }

    // --- helpers -----------------------------------------------------------

    private Message newAssistantMessageWithUsage(int inputTokens, int outputTokens) {
        JsonObject textBlock = new JsonObject();
        textBlock.addProperty("type", "text");
        textBlock.addProperty("text", "Hello");

        JsonArray content = new JsonArray();
        content.add(textBlock);

        JsonObject usage = new JsonObject();
        usage.addProperty("input_tokens", inputTokens);
        usage.addProperty("output_tokens", outputTokens);

        JsonObject messageObj = new JsonObject();
        messageObj.add("content", content);
        messageObj.add("usage", usage);

        JsonObject raw = new JsonObject();
        raw.addProperty("type", "assistant");
        raw.add("message", messageObj);
        return new Message(Message.Type.ASSISTANT, "Hello", raw);
    }

    private void invokeHandleResult(String json) throws Exception {
        Method method = ClaudeMessageHandler.class.getDeclaredMethod("handleResult", String.class);
        method.setAccessible(true);
        method.invoke(handler, json);
    }

    private void setCurrentAssistantMessage(Message message) throws Exception {
        Field field = ClaudeMessageHandler.class.getDeclaredField("currentAssistantMessage");
        field.setAccessible(true);
        field.set(handler, message);
    }

    private void addMessageToState(Message message) throws Exception {
        Field field = ClaudeMessageHandler.class.getDeclaredField("state");
        field.setAccessible(true);
        SessionState state = (SessionState) field.get(handler);
        state.addMessage(message);
    }

    private static final class RecordingCallback implements ClaudeSession.SessionCallback {
        int messageUpdateCount = 0;
        List<Message> lastMessages = List.of();

        @Override
        public void onMessageUpdate(List<Message> messages) {
            messageUpdateCount++;
            lastMessages = List.copyOf(messages);
        }

        @Override
        public void onStateChange(boolean busy, boolean loading, String error) {
        }

        @Override
        public void onSessionIdReceived(String sessionId) {
        }

        @Override
        public void onPermissionRequested(com.github.claudecodegui.permission.PermissionRequest request) {
        }

        @Override
        public void onThinkingStatusChanged(boolean isThinking) {
        }

        @Override
        public void onSlashCommandsReceived(List<String> slashCommands) {
        }

        @Override
        public void onNodeLog(String log) {
        }

        @Override
        public void onSummaryReceived(String summary) {
        }
    }
}
