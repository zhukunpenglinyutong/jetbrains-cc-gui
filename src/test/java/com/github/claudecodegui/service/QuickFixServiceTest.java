package com.github.claudecodegui.service;

import org.junit.Test;

import static org.junit.Assert.assertEquals;

public class QuickFixServiceTest {
    @Test
    public void replacementPreservesIndentationAndTheSelectedLineBoundary() {
        assertEquals("    new()", QuickFixService.replacementText("    new()\r\n", "    old()"));
        assertEquals("    new()\n", QuickFixService.replacementText("    new()\n", "    old()\n"));
        assertEquals("new()\n", QuickFixService.replacementText("new()", "old()\n"));
    }
}
