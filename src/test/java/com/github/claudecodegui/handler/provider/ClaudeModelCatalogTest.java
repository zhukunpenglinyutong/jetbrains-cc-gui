package com.github.claudecodegui.handler.provider;

import com.google.gson.JsonObject;
import org.junit.Test;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class ClaudeModelCatalogTest {
    private static JsonObject parse(String json) throws IOException {
        return ClaudeModelCatalog.read(200, new ByteArrayInputStream(json.getBytes(StandardCharsets.UTF_8)));
    }

    @Test
    public void deepSeekUsesFixedReadOnlyDestination() {
        var request = ClaudeModelCatalog.request("https://api.deepseek.com/anthropic", "test");
        assertEquals("GET", request.method());
        assertEquals("https://api.deepseek.com/models", request.uri().toString());
        assertEquals("Bearer test", request.headers().firstValue("Authorization").orElseThrow());
        assertFalse(request.bodyPublisher().isPresent());
    }

    @Test
    public void bailianUsesCompatibleModeCatalog() {
        var request = ClaudeModelCatalog.request("https://dashscope.aliyuncs.com/apps/anthropic", "test");
        assertEquals("https://dashscope.aliyuncs.com/compatible-mode/v1/models", request.uri().toString());
    }

    @Test
    public void rejectsLookalikeOrigins() {
        assertThrows(IllegalArgumentException.class, () ->
                ClaudeModelCatalog.request("https://api.deepseek.com.example.org/anthropic", "test"));
    }

    @Test
    public void rejectsUnexpectedPaths() {
        assertThrows(IllegalArgumentException.class, () ->
                ClaudeModelCatalog.request("https://dashscope.aliyuncs.com/apps/anthropic/other", "test"));
    }

    @Test
    public void redirectResponsesAreNotCatalogs() {
        assertThrows(IOException.class, () -> ClaudeModelCatalog.read(302, new ByteArrayInputStream(new byte[0])));
    }

    @Test
    public void exposesOnlyModelIdsAndCompleteness() throws IOException {
        var result = parse("{\"data\":[{\"id\":\"model/a\",\"owner\":\"private\"}],\"metadata\":\"private\"}");
        assertEquals(2, result.size());
        assertTrue(result.get("complete").getAsBoolean());
        assertEquals("[\"model/a\"]", result.get("ids").toString());
    }

    @Test
    public void paginationDisablesRepair() throws IOException {
        assertFalse(parse("{\"data\":[{\"id\":\"a\"}],\"has_more\":true}").get("complete").getAsBoolean());
    }

    @Test
    public void skippedEntriesDisableRepair() throws IOException {
        assertFalse(parse("{\"data\":[{\"id\":\"a\"},{}]}").get("complete").getAsBoolean());
    }

    @Test
    public void rejectsOversizedResponse() {
        var large = new ByteArrayInputStream(new byte[1024 * 1024 + 1]);
        assertThrows(IOException.class, () -> ClaudeModelCatalog.read(200, large));
    }
}
