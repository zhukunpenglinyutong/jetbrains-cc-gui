package com.github.claudecodegui.provider.common;

import com.google.gson.JsonParser;
import org.junit.Test;

import static org.junit.Assert.assertEquals;

public class HistoryMessagesTest {
    @Test
    public void missingTextIdsRemainExplicitNulls() {
        assertEquals(JsonParser.parseString("""
                {"type":"user","uuid":null,"message":{"role":"user","content":[{"type":"text","text":null}]}}
                """), HistoryMessages.userText(null, null));
    }

    @Test
    public void toolRowsUseCallIdsAndPreserveErrorsEvenWithoutPayloads() {
        assertEquals(JsonParser.parseString("""
                {"type":"assistant","message":{"role":"assistant","content":[
                  {"type":"tool_use","id":"call","name":"Read","input":{}}]}}
                """), HistoryMessages.toolUse("call", "Read", null));
        assertEquals(JsonParser.parseString("""
                {"type":"user","message":{"role":"user","content":[
                  {"type":"tool_result","tool_use_id":"call","is_error":true,"content":""}]}}
                """), HistoryMessages.toolResult("call", null, true));
    }
}
