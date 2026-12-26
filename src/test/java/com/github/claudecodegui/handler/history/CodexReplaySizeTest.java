package com.github.claudecodegui.handler.history;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.nio.charset.StandardCharsets;

import static org.junit.Assert.assertEquals;

public class CodexReplaySizeTest {
    @Test
    public void countsUtf8EscapesAndNestedValuesWithoutSerializingTheTree() {
        JsonObject row = new JsonObject();
        JsonArray array = new JsonArray();
        for (String text : new String[]{"\u0001\n\f\b\r\t\u2028\u2029", "😀中文", "\"\\</image>", "\ud800", "©"}) {
            assertEquals(text.getBytes(StandardCharsets.UTF_8).length, CodexReplaySize.utf8(text));
            array.add(text);
        }
        array.add(true);
        array.add(-112.25);
        row.add("文\n", array);
        row.add("missing", null);
        assertEquals(row.toString().getBytes(StandardCharsets.UTF_8).length, CodexReplaySize.json(row));
    }
}
