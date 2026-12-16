package com.github.claudecodegui.settings;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * Switching to CLI login must remove the route a managed provider wrote into settings.json,
 * otherwise the CLI keeps sending "CLI login" turns to that provider under Claude model names.
 */
public class ClaudeSettingsSyncPlanCliLoginTest {

    private static JsonObject deepseekProvider() {
        JsonObject env = new JsonObject();
        env.addProperty("ANTHROPIC_BASE_URL", "https://api.deepseek.com/anthropic");
        env.addProperty("ANTHROPIC_AUTH_TOKEN", "sk-deepseek");
        env.addProperty("ANTHROPIC_MODEL", "deepseek-v4-flash");
        env.addProperty("ANTHROPIC_DEFAULT_SONNET_MODEL", "deepseek-v4-flash");
        JsonObject option = new JsonObject();
        option.addProperty("model", "deepseek-v4-flash");
        JsonArray options = new JsonArray();
        options.add(option);
        JsonObject picker = new JsonObject();
        picker.addProperty("replaceBuiltInOptions", true);
        picker.add("options", options);
        JsonObject config = new JsonObject();
        config.add("env", env);
        config.addProperty("model", "deepseek-v4-flash");
        config.add("modelPicker", picker);
        JsonObject provider = new JsonObject();
        provider.addProperty("id", "deepseek-api");
        provider.add("settingsConfig", config);
        return provider;
    }

    private static JsonObject settingsWrittenBy(JsonObject provider) {
        JsonObject active = provider.deepCopy();
        JsonObject current = new JsonObject();
        JsonObject env = new JsonObject();
        env.addProperty("MY_OWN_SETTING", "1");
        current.add("env", env);
        current.addProperty("alwaysThinkingEnabled", true);
        return ClaudeSettingsSyncPlan.plan(current, active, null).nextSettings;
    }

    @Test
    public void removesRouteModelAndPickerWrittenByPreviousProvider() {
        JsonObject provider = deepseekProvider();
        JsonObject current = settingsWrittenBy(provider);
        assertEquals("deepseek-api", current.get("codemossProviderId").getAsString());

        ClaudeSettingsSyncPlan.Decision decision = ClaudeSettingsSyncPlan.planCliLogin(current, provider);
        assertEquals(ClaudeSettingsSyncPlan.Action.WRITE, decision.action);
        JsonObject next = decision.nextSettings;
        JsonObject env = next.getAsJsonObject("env");
        assertFalse(env.has("ANTHROPIC_BASE_URL"));
        assertFalse(env.has("ANTHROPIC_AUTH_TOKEN"));
        assertFalse(env.has("ANTHROPIC_MODEL"));
        assertFalse(env.has("ANTHROPIC_DEFAULT_SONNET_MODEL"));
        assertFalse(next.has("modelPicker"));
        assertFalse(next.has("model"));
        assertFalse(next.has("codemossProviderId"));
        // Unrelated user settings stay.
        assertEquals("1", env.get("MY_OWN_SETTING").getAsString());
        assertTrue(next.get("alwaysThinkingEnabled").getAsBoolean());
    }

    @Test
    public void keepsValuesTheUserEditedByHand() {
        JsonObject provider = deepseekProvider();
        JsonObject current = settingsWrittenBy(provider);
        current.getAsJsonObject("env").addProperty("ANTHROPIC_BASE_URL", "https://my-own-proxy.example");

        JsonObject next = ClaudeSettingsSyncPlan.planCliLogin(current, provider).nextSettings;
        assertEquals("https://my-own-proxy.example",
                next.getAsJsonObject("env").get("ANTHROPIC_BASE_URL").getAsString());
        assertFalse(next.getAsJsonObject("env").has("ANTHROPIC_AUTH_TOKEN"));
    }

    @Test
    public void keepsTheThinkingPreferenceTheProviderAlsoWrote() {
        JsonObject provider = deepseekProvider();
        provider.getAsJsonObject("settingsConfig").addProperty("alwaysThinkingEnabled", false);
        JsonObject current = settingsWrittenBy(provider);
        assertFalse(current.get("alwaysThinkingEnabled").getAsBoolean());

        JsonObject next = ClaudeSettingsSyncPlan.planCliLogin(current, provider).nextSettings;
        assertFalse(next.get("alwaysThinkingEnabled").getAsBoolean());
        assertFalse(next.has("model"));
    }

    @Test
    public void unresolvedWriterBlocksModelAndCloudRoutesButNotDisabledFlags() {
        JsonObject settings = new JsonObject();
        settings.addProperty("codemossProviderId", "deleted");
        JsonObject env = new JsonObject();
        settings.add("env", env);
        env.addProperty("CLAUDE_CODE_USE_VERTEX", false);
        assertEquals(ClaudeSettingsSyncPlan.Action.SKIP,
                ClaudeSettingsSyncPlan.planCliLogin(settings, null).action);

        env.addProperty("CLAUDE_CODE_USE_VERTEX", "1");
        assertEquals(ClaudeSettingsSyncPlan.Action.BLOCK,
                ClaudeSettingsSyncPlan.planCliLogin(settings, null).action);
        env.remove("CLAUDE_CODE_USE_VERTEX");
        settings.addProperty("model", "previous-model");
        assertEquals(ClaudeSettingsSyncPlan.Action.BLOCK,
                ClaudeSettingsSyncPlan.planCliLogin(settings, null).action);
    }

    @Test
    public void leavesHandWrittenSettingsAloneWhenNoProviderWroteThem() {
        JsonObject current = new JsonObject();
        JsonObject env = new JsonObject();
        env.addProperty("ANTHROPIC_API_KEY", "sk-ant-user-key");
        current.add("env", env);

        assertEquals(ClaudeSettingsSyncPlan.Action.SKIP,
                ClaudeSettingsSyncPlan.planCliLogin(current, deepseekProvider()).action);
        assertEquals(ClaudeSettingsSyncPlan.Action.SKIP,
                ClaudeSettingsSyncPlan.planCliLogin(current, null).action);
    }

    private static JsonObject envOnlyProvider() {
        JsonObject provider = new JsonObject();
        provider.addProperty("id", "next");
        JsonObject config = new JsonObject();
        JsonObject env = new JsonObject();
        env.addProperty("ANTHROPIC_AUTH_TOKEN", "test");
        config.add("env", env);
        provider.add("settingsConfig", config);
        return provider;
    }

    @Test
    public void removesPreviousModelBeforeSwitchingToEnvOnlyProviderThenCliLogin() {
        JsonObject first = deepseekProvider();
        JsonObject second = envOnlyProvider();
        JsonObject current = ClaudeSettingsSyncPlan.plan(settingsWrittenBy(first), second, first).nextSettings;
        assertFalse(current.has("model"));
        assertTrue(current.get("alwaysThinkingEnabled").getAsBoolean());
        assertFalse(ClaudeSettingsSyncPlan.planCliLogin(current, second).nextSettings.has("model"));
    }

    @Test
    public void switchingProvidersKeepsHandEditsAndRequiresAMatchingWriter() {
        JsonObject first = deepseekProvider();
        JsonObject current = settingsWrittenBy(first);
        current.addProperty("model", "my-model");
        JsonObject next = ClaudeSettingsSyncPlan.plan(current, envOnlyProvider(), first).nextSettings;
        assertEquals("my-model", next.get("model").getAsString());

        current = settingsWrittenBy(first);
        current.addProperty("codemossProviderId", "unrelated");
        next = ClaudeSettingsSyncPlan.plan(current, envOnlyProvider(), first).nextSettings;
        assertEquals(current.get("model"), next.get("model"));
    }
}
