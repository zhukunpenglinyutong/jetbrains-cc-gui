package com.github.claudecodegui.skill;

import org.junit.Test;

import java.util.List;
import java.util.stream.Collectors;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/** Devin gets its own ACP command set instead of Claude's built-ins and .claude/ scans. */
public class DevinSlashCommandsTest {

    @Test
    public void devinListsOnlyItsOwnCommands() {
        List<String> names = SlashCommandRegistry.getCommands("devin", "/work/project", null).stream()
                .map(SlashCommandRegistry.SlashCommand::name)
                .collect(Collectors.toList());

        assertEquals(SlashCommandRegistry.DEVIN_BUILTIN.size(), names.size());
        assertTrue(names.contains("/compact"));
        assertTrue(names.contains("/plan"));
        assertFalse("Claude-only built-in leaked into Devin", names.contains("/init"));
        assertFalse("mode switches belong to the toolbar", names.contains("/bypass"));
    }
}
