package com.github.claudecodegui.hooks;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;

public class HookCatalogSanitizerTest {
    @Test
    public void protectsPrefixedVariablesInCommandsPreviewsAndExtensionsWithoutChangingTheSource() {
        JsonObject hook = new JsonObject();
        String command = "GITHUB_TOKEN=fixtureValue; TOOL_API_KEY='a,b;fixtureValue'; echo safe";
        hook.addProperty("command", command);
        hook.addProperty("notes", command);
        String masked = "GITHUB_TOKEN=<redacted>; TOOL_API_KEY=<redacted>; echo safe";
        assertEquals(masked, HookCatalogSanitizer.sanitizeText(command));
        assertEquals(masked, HookCatalogSanitizer.extensions(hook).get("notes").getAsString());
        for (String preview : new String[]{
                HookCatalogSanitizer.claudePreview(hook), HookCatalogSanitizer.codexPreview(hook.toString())}) {
            assertFalse(preview.contains("fixtureValue"));
            assertEquals(masked, JsonParser.parseString(preview).getAsJsonObject().get("command").getAsString());
        }
        assertEquals(command, hook.get("command").getAsString());
        assertEquals(command, hook.get("notes").getAsString());
    }

    @Test
    public void protectsQuotedEscapedAndIncompleteValues() {
        assertEquals("PASSWORD=<redacted>", HookCatalogSanitizer.sanitizeText("PASSWORD='demo,suffixValue' tool"));
        assertEquals("PASSWORD=<redacted>; done", HookCatalogSanitizer.sanitizeText("PASSWORD=\"a\\\",b;c\"; done"));
        assertEquals("PASSWORD=<redacted>", HookCatalogSanitizer.sanitizeText("PASSWORD=a\\,b\\;c"));
        assertEquals("PASSWORD=<redacted>", HookCatalogSanitizer.sanitizeText("PASSWORD='demo,\nsuffixValue"));
    }
}
