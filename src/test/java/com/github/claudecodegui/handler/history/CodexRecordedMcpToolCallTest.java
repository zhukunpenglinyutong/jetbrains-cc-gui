package com.github.claudecodegui.handler.history;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;

/** Exercises persisted MCP receipts through their actual display projection. */
public class CodexRecordedMcpToolCallTest {
    /** Keeps MCP image blocks visible after loading the recorded conversation. */
    @Test
    public void preservesTextImagesAndStructuredResults() {
        JsonObject record = JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed","thread_id":"thread","turn_id":"turn",
                  "item":{"type":"McpToolCall","id":"capture","tool":"capture","server":"fixture","status":"completed",
                    "result":{"content":[{"type":"text","text":"Captured fixture"},
                      {"type":"image","mimeType":"image/png","data":"aW1hZ2U="}],"structuredContent":{"width":80}}}}}
                """).getAsJsonObject();
        List<JsonObject> messages = CodexRecordedMcpToolCall.readMessages(record);
        JsonObject result = messages.get(1).getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject();
        JsonArray blocks = result.getAsJsonArray("content");
        assertEquals(3, blocks.size());
        assertEquals("Captured fixture", blocks.get(0).getAsJsonObject().get("text").getAsString());
        assertEquals(JsonParser.parseString("""
                {"type":"image","source":{"type":"base64","media_type":"image/png","data":"aW1hZ2U="}}
                """), blocks.get(1));
        assertEquals("{\"width\":80}", blocks.get(2).getAsJsonObject().get("text").getAsString());
        assertEquals(false, result.get("is_error").getAsBoolean());
    }

    /** Keeps non-image MCP blocks and older raw receipts readable without manufacturing images. */
    @Test
    public void preservesOtherBlocksRawResultsAndNativeFailures() {
        JsonObject record = JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed","item":{
                  "type":"McpToolCall","id":"resource","tool":"read","status":"completed"}}}
                """).getAsJsonObject();
        JsonObject item = record.getAsJsonObject("payload").getAsJsonObject("item");
        for (String output : List.of("null", "\"legacy receipt\"", "{\"queued\":true}",
                "{\"content\":[{\"type\":\"resource\",\"resource\":{\"uri\":\"fixture://sample\"}},"
                        + "{\"type\":\"image\",\"data\":\"missing mime\"}],\"structuredContent\":null}")) {
            item.add("result", JsonParser.parseString(output));
            JsonObject result = CodexRecordedMcpToolCall.readMessages(record).get(1)
                    .getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject();
            if (item.get("result").isJsonObject() && item.getAsJsonObject("result").has("content")) {
                assertEquals(item.getAsJsonObject("result").get("content"), result.get("content"));
            } else {
                assertEquals("null".equals(output) ? "" : "\"legacy receipt\"".equals(output)
                        ? "legacy receipt" : output, result.get("content").getAsString());
            }
        }
        item.addProperty("status", "failed");
        item.add("error", JsonParser.parseString("{\"message\":\"fixture failure\"}"));
        JsonObject failed = CodexRecordedMcpToolCall.readMessages(record).get(1)
                .getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject();
        assertEquals(true, failed.get("is_error").getAsBoolean());
        assertEquals("{\"message\":\"fixture failure\"}", failed.get("content").getAsString());
        item.addProperty("status", "inProgress");
        assertEquals(1, CodexRecordedMcpToolCall.readMessages(record).size());
    }

    /** A direct MCP call recorded as a plain function call too must reload once, with its receipt's error state. */
    @Test
    public void receiptReplacesTheDirectFunctionCallAndItsOutput() {
        JsonArray records = new JsonArray();
        // Parallel calls: the first plain call is already emitted when its receipt arrives.
        records.add(functionCall("call_ok", "{\"pathInProject\":\"src/a.ts\",\"oldText\":\"a\",\"newText\":\"b\"}"));
        records.add(functionCall("call_failed", "{\"pathInProject\":\"src/b.ts\",\"oldText\":\"x\",\"newText\":\"y\"}"));
        records.add(receipt("call_ok", "\"status\":\"completed\",\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}"));
        records.add(receipt("call_failed", "\"status\":\"failed\",\"error\":{\"message\":\"text not found\"}"));
        records.add(functionCallOutput("call_ok"));
        records.add(functionCallOutput("call_failed"));

        List<String> uses = new ArrayList<>();
        List<String> results = new ArrayList<>();
        for (JsonObject message : HistoryMessageInjector.convertCodexMessagesToFrontendBatch(records)) {
            JsonObject block = message.getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject();
            if ("tool_use".equals(block.get("type").getAsString())) {
                JsonObject input = block.getAsJsonObject("input");
                uses.add(block.get("id").getAsString() + ":" + (input.has("server") ? input.get("server").getAsString() : "plain"));
            } else if ("tool_result".equals(block.get("type").getAsString())) {
                results.add(block.get("tool_use_id").getAsString() + ":" + block.get("is_error").getAsBoolean());
            }
        }
        assertEquals(List.of("call_ok:jetbrains", "call_failed:jetbrains"), uses);
        assertEquals(List.of("call_ok:false", "call_failed:true"), results);
    }

    private static JsonObject functionCall(String callId, String arguments) {
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "function_call");
        payload.addProperty("id", "fc_" + callId);
        payload.addProperty("call_id", callId);
        payload.addProperty("name", "replace_text_in_file");
        payload.addProperty("namespace", "mcp__jetbrains__");
        payload.addProperty("arguments", arguments);
        return responseItem(payload);
    }

    private static JsonObject functionCallOutput(String callId) {
        JsonObject payload = new JsonObject();
        payload.addProperty("type", "function_call_output");
        payload.addProperty("call_id", callId);
        payload.addProperty("output", "Wall time: 0.1 seconds\nOutput:\nrecorded by the model channel");
        return responseItem(payload);
    }

    private static JsonObject receipt(String callId, String outcome) {
        return JsonParser.parseString("""
                {"type":"event_msg","payload":{"type":"item_completed","thread_id":"thread","turn_id":"turn",
                  "item":{"type":"McpToolCall","id":"%s","tool":"replace_text_in_file","server":"jetbrains",
                    "arguments":{"pathInProject":"src/a.ts"},%s}}}
                """.formatted(callId, outcome)).getAsJsonObject();
    }

    private static JsonObject responseItem(JsonObject payload) {
        JsonObject record = new JsonObject();
        record.addProperty("type", "response_item");
        record.add("payload", payload);
        return record;
    }
}
