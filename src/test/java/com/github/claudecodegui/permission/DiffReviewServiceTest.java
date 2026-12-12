package com.github.claudecodegui.permission;

import com.google.gson.JsonObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;

public class DiffReviewServiceTest {

    @Test
    public void editPreviewRespectsReplaceAll() {
        JsonObject inputs = new JsonObject();
        inputs.addProperty("old_string", "A");
        inputs.addProperty("new_string", "B");
        assertEquals("B A", DiffReviewService.computeProposedContent("Edit", inputs, "A A", "example.txt"));
        inputs.addProperty("replace_all", true);
        assertEquals("B B", DiffReviewService.computeProposedContent("Edit", inputs, "A A", "example.txt"));
    }

    @Test
    public void writePreviewAppendsOnlyWhenRequested() {
        JsonObject inputs = new JsonObject();
        inputs.addProperty("content", "C");
        assertEquals("C", DiffReviewService.computeProposedContent("Write", inputs, "A A", "example.txt"));
        inputs.addProperty("append", true);
        assertEquals("A AC", DiffReviewService.computeProposedContent("Write", inputs, "A A", "example.txt"));
        assertEquals("C", DiffReviewService.computeProposedContent("Write", inputs, null, "example.txt"));
        inputs.addProperty("append", false);
        assertEquals("C", DiffReviewService.computeProposedContent("Write", inputs, "A A", "example.txt"));
    }
}
