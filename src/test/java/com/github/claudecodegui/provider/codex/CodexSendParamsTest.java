package com.github.claudecodegui.provider.codex;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;

public class CodexSendParamsTest {
    @Test
    public void bothOverloadsPreserveTheSameDefaultsAndOmitEmptyAttachments() {
        JsonObject expected = JsonParser.parseString("""
                {
                  "channelId":"c", "sessionEpoch":"e", "clientMessageId":"id", "message":"你好",
                  "threadId":"", "cwd":"", "permissionMode":"", "model":"",
                  "reasoningEffort":"medium", "serviceTier":""
                }
                """).getAsJsonObject();

        JsonObject basic = CodexAppServerRequestExecutor.buildSendParams(
                "c", "e", "id", "你好", null, null, null, null, null, null, null);
        JsonObject empty = CodexAppServerRequestExecutor.buildSendParams(
                "c", "e", "id", "你好", null, null, null, null, null, null, new JsonArray(), null);
        assertEquals(expected, basic);
        assertEquals(expected, empty);
    }

    @Test
    public void explicitDirectoryAndNativeOptionsPreserveOnlyDaemonFields() {
        JsonArray attachments = JsonParser.parseString("[{\"fileName\":\"猫.png\"}]").getAsJsonArray();
        JsonObject settings = JsonParser.parseString("""
                {
                  "cwdExplicit":true, "approvalPreset":" request ", "sandboxSelection":" read-only ",
                  "collaborationMode":" plan ", "skills":[{"name":"math"}],
                  "additionalContext":{"ide_context":{"value":"editor"}},
                  "apiKey":"omitted", "baseUrl":"omitted", "env":{"private":"omitted"}, "revision":7
                }
                """).getAsJsonObject();

        JsonObject params = CodexAppServerRequestExecutor.buildSendParams(
                "c", "e", "id", "task", "thread", "/path with spaces",
                "mode", "model", "high", "fast", attachments, settings);
        settings.getAsJsonArray("skills").get(0).getAsJsonObject().addProperty("name", "changed");
        settings.getAsJsonObject("additionalContext").getAsJsonObject("ide_context").addProperty("value", "changed");

        assertSame(attachments, params.getAsJsonArray("attachments"));
        assertEquals(JsonParser.parseString("""
                {
                  "channelId":"c", "sessionEpoch":"e", "clientMessageId":"id", "message":"task",
                  "threadId":"thread", "cwd":"/path with spaces", "permissionMode":"mode", "model":"model",
                  "reasoningEffort":"high", "serviceTier":"fast", "attachments":[{"fileName":"猫.png"}],
                  "collaborationMode":"plan", "approvalPreset":"request", "sandboxSelection":"read-only",
                  "cwdExplicit":true, "skills":[{"name":"math"}], "additionalContext":{"ide_context":{"value":"editor"}}
                }
                """), params);
    }

    @Test
    public void doesNotInferExplicitDirectoryOrSerializeMalformedStructuredSettings() {
        JsonObject settings = JsonParser.parseString("""
                {
                  "collaborationMode":"  ", "approvalPreset":{}, "sandboxSelection":null,
                  "skills":{}, "additionalContext":[]
                }
                """).getAsJsonObject();
        JsonObject params = CodexAppServerRequestExecutor.buildSendParams(
                "c", "e", "id", "task", null, "/workspace", null, null, "", "", null, settings);
        assertEquals("/workspace", params.get("cwd").getAsString());
        assertEquals("", params.get("reasoningEffort").getAsString());
        assertFalse(params.has("cwdExplicit"));
        for (String name : settings.keySet()) {
            assertFalse(name, params.has(name));
        }
    }
}
