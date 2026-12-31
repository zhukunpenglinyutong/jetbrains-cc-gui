package com.github.claudecodegui.session;

import com.github.claudecodegui.provider.CustomPricingProvider;
import com.google.gson.JsonObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.nio.file.Files;

import static org.junit.Assert.*;

public class CodexTurnPricingTest {
    @Rule public TemporaryFolder temp = new TemporaryFolder();

    @Before
    public void isolatePricing() {
        CustomPricingProvider.setInstanceForTests(CustomPricingProvider.createForTests(temp.getRoot().toPath().resolve("config.json")));
    }

    @After
    public void resetPricing() {
        CustomPricingProvider.setInstanceForTests(null);
    }

    private final SessionState state = new SessionState();

    private CodexMessageHandler handler(String model, String tier) {
        state.setProvider("codex");
        state.setModelVerbatim(model);
        state.setCodexServiceTier(tier);
        return new CodexMessageHandler(state, new CallbackHandler());
    }

    private JsonObject reply(CodexMessageHandler handler) {
        handler.onMessage("assistant", """
                {"message":{"content":[{"type":"text","text":"done"}]}}
                """);
        return state.getMessages().get(state.getMessages().size() - 1).raw;
    }

    @Test
    public void pricesRequestsBeforeAddingAndIgnoresDuplicateTotals() {
        var handler = handler("gpt-6.3-astra", null);
        handler.onMessage("result", """
                {"usage":{"input_tokens":150000,"output_tokens":5000},"last_token_usage":{"input_tokens":150000,"output_tokens":5000}}
                """);
        handler.onMessage("stream_start", "");
        var message = reply(handler);
        assertEquals(1.4, message.get("turnCostUsd").getAsDouble(), 1e-9);
        String second = """
                {"usage":{"input_tokens":300000,"output_tokens":10000},"last_token_usage":{"input_tokens":150000,"output_tokens":5000}}
                """;
        handler.onMessage("result", second);
        handler.onMessage("result", second);
        handler.onMessage("result", """
                {"usage":{"input_tokens":300000,"output_tokens":10000}}
                """);
        assertEquals(2.8, message.get("turnCostUsd").getAsDouble(), 1e-9);
        handler.onMessage("stream_end", "");
        handler.onMessage("stream_start", "");
        var next = reply(handler);
        handler.onMessage("result", """
                {"usage":{"input_tokens":300000,"output_tokens":10000},"last_token_usage":{"input_tokens":300000,"output_tokens":10000}}
                """);
        assertEquals(5.4, next.get("turnCostUsd").getAsDouble(), 1e-9);
    }

    @Test
    public void usesActualTierAndSeparatesWritesFromReads() {
        var handler = handler("gpt-6.1-sol", "fast");
        var message = reply(handler);
        handler.onMessage("result", """
                {"usage":{"input_tokens":192000,"cached_input_tokens":180000,"output_tokens":6000}}
                """);
        assertEquals(.204, message.get("turnCostUsd").getAsDouble(), 1e-9);
        handler.onMessage("result", """
                {"service_tier":"default","usage":{"input_tokens":292000,"cached_input_tokens":180000,"cache_write_input_tokens":100000,"output_tokens":6000},
                 "last_token_usage":{"input_tokens":100000,"cache_write_input_tokens":100000}}
                """);
        assertEquals(.454, message.get("turnCostUsd").getAsDouble(), 1e-9);
        JsonObject normalized = message.getAsJsonObject("turnUsage");
        assertEquals(12000, normalized.get("input_tokens").getAsInt());
        assertEquals(100000, normalized.get("cache_creation_input_tokens").getAsInt());
        assertEquals(180000, normalized.get("cache_read_input_tokens").getAsInt());
    }

    @Test
    public void terminalFallbackAndOutputCorrectionsKeepThePerRequestContextTier() {
        var handler = handler("gpt-6.3-astra", "fast");
        var message = reply(handler);
        handler.onMessage("result", """
                {"usage":{"input_tokens":150000,"output_tokens":5000},"last_token_usage":{"input_tokens":150000,"output_tokens":5000}}
                """);
        handler.onMessage("result", """
                {"usage":{"input_tokens":300000,"output_tokens":10000},"last_token_usage":{"input_tokens":150000,"output_tokens":5000}}
                """);
        assertEquals(5.6, message.get("turnCostUsd").getAsDouble(), 1e-9);
        handler.onMessage("stream_end", "");
        handler.onMessage("result", """
                {"service_tier":"default","usage":{"input_tokens":300000,"output_tokens":10000}}
                """);
        assertEquals(2.8, message.get("turnCostUsd").getAsDouble(), 1e-9);
        handler.onMessage("result", """
                {"usage":{"input_tokens":300000,"output_tokens":10005}}
                """);
        assertEquals(2.8002, message.get("turnCostUsd").getAsDouble(), 1e-9);
    }

    @Test
    public void preservesIndividualServedTiersWhenTheTerminalCorrectsTheOutput() {
        var handler = handler("gpt-6.3-astra", "fast");
        var message = reply(handler);
        handler.onMessage("result", """
                {"service_tier":"fast","usage":{"input_tokens":150000,"output_tokens":5000},
                 "last_token_usage":{"input_tokens":150000,"output_tokens":5000}}
                """);
        handler.onMessage("result", """
                {"usage":{"input_tokens":300000,"output_tokens":10000},"last_token_usage":{"input_tokens":150000,"output_tokens":5000}}
                """);
        assertEquals(5.6, message.get("turnCostUsd").getAsDouble(), 1e-9);
        handler.onMessage("result", """
                {"service_tier":"default","usage":{"input_tokens":300000,"output_tokens":10000},
                 "last_token_usage":{"input_tokens":150000,"output_tokens":5000}}
                """);
        assertEquals(4.2, message.get("turnCostUsd").getAsDouble(), 1e-9);
        handler.onMessage("result", """
                {"service_tier":"default","usage":{"input_tokens":300000,"output_tokens":10005}}
                """);
        assertEquals(4.2002, message.get("turnCostUsd").getAsDouble(), 1e-9);
    }

    @Test
    public void preservesPartialTotalsAndHidesAmbiguousAggregateCosts() {
        var handler = handler("gpt-5.5", "fast");
        var message = reply(handler);
        handler.onMessage("result", """
                {"usage":{"input_tokens":100000}}
                """);
        assertEquals(1.25, message.get("turnCostUsd").getAsDouble(), 1e-9);
        handler.onMessage("result", """
                {"usage":{"input_tokens":150000},"last_token_usage":{"input_tokens":50000}}
                """);
        handler.onMessage("result", """
                {"service_tier":"default","usage":{"input_tokens":150000,"output_tokens":10000}}
                """);
        assertEquals(1.05, message.get("turnCostUsd").getAsDouble(), 1e-9);
        handler.onMessage("result", """
                {"service_tier":"default","usage":{"input_tokens":300000,"output_tokens":10000}}
                """);
        assertFalse(message.has("turnCostUsd"));
        assertEquals(300000, message.getAsJsonObject("turnUsage").get("input_tokens").getAsInt());
    }

    @Test
    public void keepsExplicitCustomRatesForLongFastRequests() throws IOException {
        Files.writeString(temp.getRoot().toPath().resolve("config.json"), """
                {"customModelPricing":{"codex":{"gpt-5.5":{"inputCostPer1M":6,"outputCostPer1M":10}}}}
                """);
        var handler = handler("gpt-5.5", "fast");
        var message = reply(handler);
        handler.onMessage("result", """
                {"usage":{"input_tokens":300000,"output_tokens":10000}}
                """);
        assertEquals(1.9, message.get("turnCostUsd").getAsDouble(), 1e-9);
    }
}
