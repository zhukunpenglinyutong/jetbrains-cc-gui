package com.github.claudecodegui.settings;

import com.github.claudecodegui.util.PlatformUtils;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import org.junit.After;
import org.junit.Test;

import java.io.IOException;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class CodexMcpServerManagerTest {

    private String originalHomeDir;

    @After
    public void tearDown() throws Exception {
        if (originalHomeDir != null) {
            setCachedHomeDirectory(originalHomeDir);
            originalHomeDir = null;
        }
    }

    @Test
    public void shouldKeepUnmodelledSettingsOnEditAndRename() throws Exception {
        CodexSettingsManager settings = settingsWithConfig(
                "[mcp_servers.old]\ncommand = 'old'\nfuture_option = 'preserve'\nenabled = false\n");
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);
        JsonObject edit = manager.getMcpServers().get(0);
        edit.getAsJsonObject("server").addProperty("command", "changed");
        manager.upsertMcpServer(edit);
        Map<?, ?> updated = (Map<?, ?>) mcpServers(settings).get("old");
        assertEquals("preserve", updated.get("future_option"));
        assertEquals(false, updated.get("enabled"));
        edit.addProperty("id", "new");
        manager.renameMcpServer("old", edit);
        Map<?, ?> renamed = (Map<?, ?>) mcpServers(settings).get("new");
        assertEquals("preserve", renamed.get("future_option"));
        assertEquals("changed", renamed.get("command"));
    }

    @Test
    public void shouldCompareFractionalTimeoutsAndRejectInvalidFiltersBeforeWriting() throws Exception {
        CodexSettingsManager settings = settingsWithConfig(
                "[mcp_servers.old]\ncommand = 'old'\ntool_timeout_sec = 2.5\ndisabled_tools = ['keep']\n");
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);
        for (double value : new double[]{10, 1.75}) {
            JsonObject edit = manager.getMcpServers().get(0);
            edit.add("originalConfig", edit.deepCopy());
            edit.addProperty("tool_timeout_sec", value);
            manager.upsertMcpServer(edit);
            assertEquals(value, manager.getMcpServers().get(0).get("tool_timeout_sec").getAsDouble(), 0);
        }
        JsonObject invalid = manager.getMcpServers().get(0);
        invalid.add("originalConfig", invalid.deepCopy());
        invalid.addProperty("disabled_tools", "wrong type");
        assertThrows(IllegalArgumentException.class, () -> manager.upsertMcpServer(invalid));
        assertEquals("keep", manager.getMcpServers().get(0).getAsJsonArray("disabled_tools").get(0).getAsString());
        JsonObject clear = manager.getMcpServers().get(0);
        clear.add("originalConfig", clear.deepCopy());
        clear.remove("tool_timeout_sec");
        manager.upsertMcpServer(clear);
        assertFalse(manager.getMcpServers().get(0).has("tool_timeout_sec"));
    }

    @Test
    public void shouldRenameServerAtomically() throws Exception {
        CodexSettingsManager settings = settingsWithConfig(
                "[mcp_servers.old]\ncommand = \"old-command\"\n"
                        + "[mcp_servers.keep]\ncommand = \"keep-command\"\n");
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);

        manager.renameMcpServer("old", server("new", "new-command"));

        Map<String, Object> servers = mcpServers(settings);
        assertFalse(servers.containsKey("old"));
        assertTrue(servers.containsKey("new"));
        assertTrue(servers.containsKey("keep"));
        @SuppressWarnings("unchecked")
        Map<String, Object> renamed = (Map<String, Object>) servers.get("new");
        assertEquals("new-command", renamed.get("command"));
    }

    @Test
    public void shouldLeaveConfigUnchangedWhenRenameTargetExists() throws Exception {
        CodexSettingsManager settings = settingsWithConfig(
                "[mcp_servers.old]\ncommand = \"old-command\"\n"
                        + "[mcp_servers.existing]\ncommand = \"existing-command\"\n");
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);
        String before = Files.readString(settings.getConfigTomlPath(), StandardCharsets.UTF_8);

        assertThrows(IOException.class,
                () -> manager.renameMcpServer("old", server("existing", "replacement")));

        assertEquals(before, Files.readString(settings.getConfigTomlPath(), StandardCharsets.UTF_8));
    }

    @Test
    public void shouldRecheckAccessGuardInsideConfigTransaction() throws Exception {
        CodexSettingsManager settings = settingsWithConfig(
                "[mcp_servers.old]\ncommand = \"old-command\"\n");
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> false);
        String before = Files.readString(settings.getConfigTomlPath(), StandardCharsets.UTF_8);

        assertThrows(IOException.class, () -> manager.upsertMcpServer(server("new", "new-command")));

        assertEquals(before, Files.readString(settings.getConfigTomlPath(), StandardCharsets.UTF_8));
    }

    private CodexSettingsManager settingsWithConfig(String configToml) throws Exception {
        Path tempHome = Files.createTempDirectory("codex-mcp-manager-home");
        useTemporaryHomeDirectory(tempHome);
        Path codexDir = Files.createDirectories(tempHome.resolve(".codex"));
        Files.writeString(codexDir.resolve("config.toml"), configToml, StandardCharsets.UTF_8);
        return new CodexSettingsManager(new Gson());
    }

    private JsonObject server(String id, String command) {
        JsonObject spec = new JsonObject();
        spec.addProperty("command", command);
        JsonObject server = new JsonObject();
        server.addProperty("id", id);
        server.add("server", spec);
        return server;
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> mcpServers(CodexSettingsManager settings) throws IOException {
        return (Map<String, Object>) settings.readConfigToml().get("mcp_servers");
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

    @Test
    public void refusesReplacedToggleAndDeletionOfUnmodelledChanges() throws Exception {
        String initial = "[mcp_servers.old]\ncommand = 'one'\nenabled = false\nrequired = true\n";
        CodexSettingsManager settings = settingsWithConfig(initial);
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);
        JsonObject original = manager.getMcpServers().get(0);
        JsonObject request = original.deepCopy();
        request.add("originalConfig", original);
        request.addProperty("enabled", true);
        Path file = settings.getConfigTomlPath();
        String replaced = initial.replace("one", "two");
        Files.writeString(file, replaced);
        assertThrows(IOException.class, () -> manager.upsertMcpServer(request));
        assertEquals(replaced, Files.readString(file));
        String changed = initial.replace("true", "false");
        Files.writeString(file, changed);
        assertThrows(IOException.class, () -> manager.deleteMcpServer("old", original));
        assertEquals(changed, Files.readString(file));
        assertTrue(manager.deleteMcpServer("old", manager.getMcpServers().get(0)));
    }

    @Test
    public void validatesTheRealEditorEnvelopeBeforeMerging() throws Exception {
        String initial = "[mcp_servers.old]\ncommand = 'one'\n[mcp_servers.old.env]\nX = 'keep'\n";
        CodexSettingsManager settings = settingsWithConfig(initial);
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);
        JsonObject original = manager.getMcpServers().get(0);
        for (String field : new String[]{"args", "env", "http_headers", "env_http_headers", "env_vars"}) {
            JsonObject request = original.deepCopy();
            request.add("originalConfig", original);
            request.getAsJsonObject("server").addProperty(field, "oops");
            assertThrows(IllegalArgumentException.class, () -> manager.upsertMcpServer(request));
            assertEquals(initial, Files.readString(settings.getConfigTomlPath()));
        }
    }

    @Test
    public void endpointChangeRequiresTheWholeOriginalRevision() throws Exception {
        String original = "[mcp_servers.a]\nurl='https://a.invalid'\n";
        CodexSettingsManager settings = settingsWithConfig(original);
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);
        JsonObject request = manager.getMcpServers().get(0);
        request.add("originalConfig", request.deepCopy());
        request.getAsJsonObject("server").addProperty("url", "https://b.invalid");
        for (String extra : new String[]{"required = true\n", "[mcp_servers.a.http_headers]\nX='new'\n"}) {
            Files.writeString(settings.getConfigTomlPath(), original + extra);
            assertThrows(IOException.class, () -> manager.upsertMcpServer(request));
            assertEquals(original + extra, Files.readString(settings.getConfigTomlPath()));
        }
        Files.writeString(settings.getConfigTomlPath(), original);
        manager.upsertMcpServer(request);
        assertEquals(request.get("server"), manager.getMcpServers().get(0).get("server"));
    }

    @Test
    public void switchRejectsChangesToArgumentsAndUnmodelledOptions() throws Exception {
        String initial = "[mcp_servers.a]\ncommand='node'\nargs=['first.js']\nenabled=false\nrequired=true\n";
        CodexSettingsManager settings = settingsWithConfig(initial);
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);
        JsonObject toggle = manager.getMcpServers().get(0);
        toggle.add("originalConfig", toggle.deepCopy());
        toggle.addProperty("enabled", true);
        for (String change : new String[]{initial.replace("first", "second"), initial.replace("true", "false")}) {
            Files.writeString(settings.getConfigTomlPath(), change);
            assertThrows(IOException.class, () -> manager.upsertMcpServer(toggle));
            assertEquals(change, Files.readString(settings.getConfigTomlPath()));
        }
        Files.writeString(settings.getConfigTomlPath(), initial);
        String revision = manager.upsertMcpServer(toggle);
        assertEquals(revision, manager.getMcpServers().get(0).get("entryRevision").getAsString());
        assertTrue(manager.getMcpServers().get(0).get("enabled").getAsBoolean());
    }

    @Test
    public void repeatedSaveUsesConfirmedRevisionAndRejectsAnUnseenConcurrentScript() throws Exception {
        CodexSettingsManager settings = settingsWithConfig(
                "[mcp_servers.a]\ncommand='node'\nargs=['first.js']\nenabled=false\n");
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);
        JsonObject first = manager.getMcpServers().get(0);
        JsonObject second = first.deepCopy();
        second.add("originalConfig", first.deepCopy());
        second.getAsJsonObject("server").getAsJsonArray("args").set(0, new com.google.gson.JsonPrimitive("second.js"));
        String revision = manager.upsertMcpServer(second);
        second.remove("originalConfig");
        second.addProperty("entryRevision", revision);
        JsonObject revert = first.deepCopy();
        revert.add("originalConfig", second);
        revert.addProperty("enabled", true);
        manager.upsertMcpServer(revert);
        assertEquals(first.get("server"), manager.getMcpServers().get(0).get("server"));

        JsonObject stale = manager.getMcpServers().get(0);
        stale.addProperty("enabled", false);
        JsonObject baseline = manager.getMcpServers().get(0);
        baseline.add("server", second.get("server"));
        stale.add("originalConfig", baseline);
        assertThrows(IOException.class, () -> manager.upsertMcpServer(stale));
    }

    @Test
    public void mapsPortableHeadersAndRejectsConflictingHeaderKeys() throws Exception {
        CodexSettingsManager settings = settingsWithConfig(
                "[mcp_servers.a]\nurl='https://example.invalid'\n[mcp_servers.a.http_headers]\nX='old'\n");
        CodexMcpServerManager manager = new CodexMcpServerManager(settings, () -> true);
        JsonObject edit = manager.getMcpServers().get(0);
        edit.add("originalConfig", edit.deepCopy());
        JsonObject spec = edit.getAsJsonObject("server");
        JsonObject headers = new JsonObject();
        headers.addProperty("X", "new");
        spec.add("headers", headers);
        assertThrows(IllegalArgumentException.class, () -> manager.upsertMcpServer(edit));
        spec.remove("http_headers");
        manager.upsertMcpServer(edit);
        assertEquals(headers, manager.getMcpServers().get(0).getAsJsonObject("server").get("http_headers"));
    }
}
