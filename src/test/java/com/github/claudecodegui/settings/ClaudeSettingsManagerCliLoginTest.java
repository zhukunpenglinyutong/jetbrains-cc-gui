package com.github.claudecodegui.settings;

import com.github.claudecodegui.util.PlatformUtils;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.After;
import org.junit.Test;

import java.io.IOException;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

/**
 * Regression tests for the CLI Login provider switch.
 *
 * Earlier versions of {@link ClaudeSettingsManager#applyCliLoginToClaudeSettings()}
 * destructively deleted ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN from the user's
 * ~/.claude/settings.json so the SDK would fall through to native OAuth. That
 * permanently wiped user-configured keys with no recovery path. CLI login is
 * identified solely via ~/.codemoss/config.json; the switch removes only the values
 * the previous plugin provider wrote and that are unchanged, so they come back when
 * that provider is selected again.
 */
public class ClaudeSettingsManagerCliLoginTest {
    private String originalHomeDir;

    @After
    public void tearDown() throws Exception {
        if (originalHomeDir != null) {
            setCachedHomeDirectory(originalHomeDir);
            originalHomeDir = null;
        }
    }

    @Test
    public void applyCliLoginMustPreserveExistingApiKey() throws Exception {
        Path tempHome = Files.createTempDirectory("claude-cli-login-preserve-key");
        useTemporaryHomeDirectory(tempHome);
        Path claudeDir = tempHome.resolve(".claude");
        Files.createDirectories(claudeDir);
        Path settingsPath = claudeDir.resolve("settings.json");

        String original = "{\"env\":{"
                + "\"ANTHROPIC_API_KEY\":\"sk-ant-user-key\","
                + "\"ANTHROPIC_AUTH_TOKEN\":\"sk-ant-user-token\","
                + "\"ANTHROPIC_BASE_URL\":\"https://api.anthropic.com\""
                + "}}";
        Files.writeString(settingsPath, original, StandardCharsets.UTF_8);

        ClaudeSettingsManager manager = newManager();
        manager.applyCliLoginToClaudeSettings();

        // settings.json must remain byte-for-byte intact
        JsonObject after = JsonParser.parseString(
                Files.readString(settingsPath, StandardCharsets.UTF_8)
        ).getAsJsonObject();
        JsonObject env = after.getAsJsonObject("env");

        assertEquals("sk-ant-user-key", env.get("ANTHROPIC_API_KEY").getAsString());
        assertEquals("sk-ant-user-token", env.get("ANTHROPIC_AUTH_TOKEN").getAsString());
        assertEquals("https://api.anthropic.com", env.get("ANTHROPIC_BASE_URL").getAsString());
        assertFalse("Plugin must not write the legacy CCGUI_CLI_LOGIN_AUTHORIZED flag",
                env.has("CCGUI_CLI_LOGIN_AUTHORIZED"));
    }

    @Test
    public void applyCliLoginIsIdempotentOnEmptySettings() throws Exception {
        Path tempHome = Files.createTempDirectory("claude-cli-login-empty");
        useTemporaryHomeDirectory(tempHome);
        Path claudeDir = tempHome.resolve(".claude");
        Files.createDirectories(claudeDir);

        ClaudeSettingsManager manager = newManager();
        manager.applyCliLoginToClaudeSettings();
        manager.applyCliLoginToClaudeSettings();
        // Must not crash and must not create unexpected mutations
        Path settingsPath = claudeDir.resolve("settings.json");
        if (Files.exists(settingsPath)) {
            JsonObject after = JsonParser.parseString(
                    Files.readString(settingsPath, StandardCharsets.UTF_8)
            ).getAsJsonObject();
            if (after.has("env") && !after.get("env").isJsonNull()) {
                assertFalse(after.getAsJsonObject("env").has("CCGUI_CLI_LOGIN_AUTHORIZED"));
            }
        }
    }

    @Test
    public void removeCliLoginCleansLegacyFlagFromOlderInstalls() throws Exception {
        Path tempHome = Files.createTempDirectory("claude-cli-login-cleanup");
        useTemporaryHomeDirectory(tempHome);
        Path claudeDir = tempHome.resolve(".claude");
        Files.createDirectories(claudeDir);
        Path settingsPath = claudeDir.resolve("settings.json");

        // Simulate residue from an older plugin version that wrote the flag
        String legacy = "{\"env\":{"
                + "\"CCGUI_CLI_LOGIN_AUTHORIZED\":\"1\","
                + "\"ANTHROPIC_API_KEY\":\"sk-ant-user-key\""
                + "}}";
        Files.writeString(settingsPath, legacy, StandardCharsets.UTF_8);

        ClaudeSettingsManager manager = newManager();
        manager.removeCliLoginFromClaudeSettings();

        JsonObject after = JsonParser.parseString(
                Files.readString(settingsPath, StandardCharsets.UTF_8)
        ).getAsJsonObject();
        JsonObject env = after.getAsJsonObject("env");

        assertFalse("Legacy flag must be cleaned up", env.has("CCGUI_CLI_LOGIN_AUTHORIZED"));
        assertTrue("User's API key must be preserved during cleanup", env.has("ANTHROPIC_API_KEY"));
        assertEquals("sk-ant-user-key", env.get("ANTHROPIC_API_KEY").getAsString());
    }

    @Test
    public void missingWriterBlocksCliLoginOnlyWhileARouteRemains() throws Exception {
        Path home = Files.createTempDirectory("claude-cli-login-deleted-provider");
        useTemporaryHomeDirectory(home);
        Path path = Files.createDirectories(home.resolve(".claude")).resolve("settings.json");
        ClaudeSettingsManager manager = newManager();
        String original = """
                {"codemossProviderId":"deleted","env":{"ANTHROPIC_BASE_URL":"https://old.example",
                "ANTHROPIC_AUTH_TOKEN":"private-token","HTTPS_PROXY":"http://proxy.example"}}
                """;
        Files.writeString(path, original);

        IOException error = assertThrows(IOException.class, () -> manager.applyCliLoginToClaudeSettings(id -> null));
        assertTrue(error.getMessage().contains("settings.json"));
        assertFalse(error.getMessage().contains("private-token"));
        assertEquals(original, Files.readString(path));

        String cleaned = """
                {"codemossProviderId":"deleted","env":{"HTTPS_PROXY":"http://proxy.example",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1","ANTHROPIC_BASE_URL":""}}
                """;
        Files.writeString(path, cleaned);
        manager.applyCliLoginToClaudeSettings(id -> null);
        assertEquals(cleaned, Files.readString(path));
    }

    @Test
    public void cliLoginRemovesThePreviousProviderRouteAndSwitchingBackRestoresIt() throws Exception {
        Path tempHome = Files.createTempDirectory("claude-cli-login-round-trip");
        useTemporaryHomeDirectory(tempHome);
        Path claudeDir = tempHome.resolve(".claude");
        Files.createDirectories(claudeDir);
        Path settingsPath = claudeDir.resolve("settings.json");
        Files.writeString(settingsPath, "{\"env\":{\"HTTPS_PROXY\":\"http://proxy.example:8080\"},"
                + "\"mcpServers\":{\"fixture\":{\"command\":\"fixture\"}}}", StandardCharsets.UTF_8);
        JsonObject provider = JsonParser.parseString("{\"id\":\"third-party\",\"settingsConfig\":{"
                + "\"env\":{\"ANTHROPIC_BASE_URL\":\"https://third-party.example/anthropic\","
                + "\"ANTHROPIC_AUTH_TOKEN\":\"sk-third-party\",\"ANTHROPIC_MODEL\":\"third-party-model\"},"
                + "\"model\":\"third-party-model\",\"alwaysThinkingEnabled\":false,"
                + "\"modelPicker\":{\"replaceBuiltInOptions\":true,\"options\":[{\"model\":\"third-party-model\"}]}}}")
                .getAsJsonObject();
        java.util.function.Function<String, JsonObject> lookup =
                id -> "third-party".equals(id) ? provider.deepCopy() : null;
        ClaudeSettingsManager manager = newManager();

        manager.applyProviderToClaudeSettings(provider, lookup);
        manager.applyCliLoginToClaudeSettings(lookup);

        JsonObject cliLogin = JsonParser.parseString(Files.readString(settingsPath, StandardCharsets.UTF_8)).getAsJsonObject();
        JsonObject env = cliLogin.getAsJsonObject("env");
        assertFalse(env.has("ANTHROPIC_BASE_URL"));
        assertFalse(env.has("ANTHROPIC_AUTH_TOKEN"));
        assertFalse(env.has("ANTHROPIC_MODEL"));
        assertFalse(cliLogin.has("model"));
        assertFalse(cliLogin.has("modelPicker"));
        assertFalse(cliLogin.has("codemossProviderId"));
        assertEquals("http://proxy.example:8080", env.get("HTTPS_PROXY").getAsString());
        assertTrue(cliLogin.getAsJsonObject("mcpServers").has("fixture"));
        assertFalse(cliLogin.get("alwaysThinkingEnabled").getAsBoolean());

        manager.applyProviderToClaudeSettings(provider, lookup);
        JsonObject restored = JsonParser.parseString(Files.readString(settingsPath, StandardCharsets.UTF_8)).getAsJsonObject();
        assertEquals("sk-third-party", restored.getAsJsonObject("env").get("ANTHROPIC_AUTH_TOKEN").getAsString());
        assertEquals("third-party", restored.get("codemossProviderId").getAsString());
        assertTrue(restored.has("modelPicker"));
    }

    private static ClaudeSettingsManager newManager() {
        Gson gson = new GsonBuilder().setPrettyPrinting().serializeNulls().create();
        return new ClaudeSettingsManager(gson, new ConfigPathManager());
    }

    private void useTemporaryHomeDirectory(Path tempHome) throws Exception {
        if (originalHomeDir == null) {
            originalHomeDir = getCachedHomeDirectory();
        }
        setCachedHomeDirectory(tempHome.toString());
    }

    private String getCachedHomeDirectory() throws Exception {
        Field field = PlatformUtils.class.getDeclaredField("cachedRealHomeDir");
        field.setAccessible(true);
        return (String) field.get(null);
    }

    private void setCachedHomeDirectory(String homeDir) throws Exception {
        Field field = PlatformUtils.class.getDeclaredField("cachedRealHomeDir");
        field.setAccessible(true);
        field.set(null, homeDir);
    }
}
