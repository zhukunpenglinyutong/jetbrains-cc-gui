package com.github.claudecodegui.hooks;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

/** Tests the read-only hook discovery contract and preview redaction. */
public class HookCatalogServiceTest {

    @Rule
    public final TemporaryFolder temporaryFolder = new TemporaryFolder();

    @Test
    public void scanDiscoversSupportedHooksWithoutExposingSecrets() throws Exception {
        Path home = temporaryFolder.getRoot().toPath();
        Path project = temporaryFolder.newFolder("project").toPath();
        Path claudeDirectory = Files.createDirectories(home.resolve(".claude"));
        Files.writeString(claudeDirectory.resolve("settings.local.json"), "{}", StandardCharsets.UTF_8);
        Files.writeString(claudeDirectory.resolve("settings.json"), """
                {
                  "hooks": {
                    "PreToolUse": [{
                      "matcher": "Bash",
                      "hooks": [{
                        "type": "command",
                        "command": "echo TOKEN=super-secret",
                        "enabled": false,
                        "custom": {"mode": "safe", "apiKey": "extension-secret"}
                      }]
                    }]
                  }
                }
                """, StandardCharsets.UTF_8);

        Path codemossHooks = Files.createDirectories(home.resolve(".codemoss").resolve("hooks"));
        Files.writeString(codemossHooks.resolve("before.sh"), "#!/bin/sh\nAPI_KEY=script-secret\necho ready\n",
                StandardCharsets.UTF_8);
        Files.createDirectories(codemossHooks.resolve("__pycache__"));
        Files.write(codemossHooks.resolve("__pycache__").resolve("guard.cpython-311.pyc"), new byte[]{0, 1, 2});
        Files.createDirectories(home.resolve(".codex"));
        Files.writeString(home.resolve(".codex").resolve("config.toml"), """
                [features]
                hooks = true

                [[hooks.PreToolUse]]
                matcher = "Bash"
                hooks = [{ type = "command", command = "python guard.py" }]
                """, StandardCharsets.UTF_8);
        Files.createDirectories(project.resolve(".claude"));
        Files.writeString(project.resolve(".claude").resolve("settings.local.json"), "not-json",
                StandardCharsets.UTF_8);

        JsonObject catalog = new HookCatalogService(home).scan(project.toString());

        assertFalse(catalog.get("readOnly").getAsBoolean());
        JsonArray items = catalog.getAsJsonArray("items");
        assertEquals(2, items.size());

        JsonObject claudeItem = findItem(items, "claude");
        assertNotNull(claudeItem);
        assertEquals("PreToolUse", claudeItem.get("event").getAsString());
        assertEquals("Bash", claudeItem.get("matcher").getAsString());
        assertEquals("CLAUDE_INDIVIDUAL_TOGGLE_UNSUPPORTED",
                claudeItem.get("toggleReason").getAsString());
        assertFalse(claudeItem.get("command").getAsString().contains("super-secret"));
        assertFalse(claudeItem.get("rawPreview").getAsString().contains("super-secret"));
        assertTrue(claudeItem.get("lastModified").getAsLong() > 0);
        JsonObject customFields = claudeItem.getAsJsonObject("extensions").getAsJsonObject("custom");
        assertEquals("safe", customFields.get("mode").getAsString());
        assertEquals("<redacted>", customFields.get("apiKey").getAsString());
        assertFalse(claudeItem.getAsJsonObject("extensions").get("enabled").getAsBoolean());
        assertTrue(claudeItem.get("enabled").getAsBoolean());

        org.junit.Assert.assertNull(findItem(items, "codemoss"));

        JsonObject codexItem = findItem(items, "codex");
        assertNotNull(codexItem);
        assertEquals("PreToolUse", codexItem.get("event").getAsString());
        assertEquals("Bash", codexItem.get("matcher").getAsString());
        assertEquals("python guard.py", codexItem.get("command").getAsString());
        assertTrue(codexItem.get("enabled").getAsBoolean());
        assertTrue(codexItem.get("toggleSupported").getAsBoolean());
        assertFalse(codexItem.get("managedToggleSupported").getAsBoolean());
        assertEquals("native", codexItem.get("toggleMode").getAsString());

        JsonObject codexSource = findSource(catalog.getAsJsonArray("sources"), "codex", "config-toml");
        assertNotNull(codexSource);
        assertTrue(codexSource.getAsJsonArray("validationIssues").isEmpty());

        JsonObject malformedSource = findSource(catalog.getAsJsonArray("sources"), "claude", "PROJECT_LOCAL",
                "settings-json");
        assertNotNull(malformedSource);
        assertTrue(malformedSource.getAsJsonArray("validationIssues").size() >= 1);

        org.junit.Assert.assertNull(findSource(catalog.getAsJsonArray("sources"), "claude", "GLOBAL_LOCAL", "settings-json"));
        org.junit.Assert.assertNull(findSource(catalog.getAsJsonArray("sources"), "codemoss", "GLOBAL", "hook-directory"));

        JsonObject codexConfigSource = findSource(catalog.getAsJsonArray("sources"), "codex", "GLOBAL",
                "config-toml");
        assertNotNull(codexConfigSource);
        assertFalse(codexConfigSource.get("readOnly").getAsBoolean());

        JsonArray capabilities = catalog.getAsJsonArray("capabilities");
        assertEquals(3, capabilities.size());
        JsonObject claudeCapability = findCapability(capabilities, "claude", "settings-json");
        assertNotNull(claudeCapability);
        assertTrue(claudeCapability.get("editSupported").getAsBoolean());
        assertFalse(claudeCapability.get("toggleSupported").getAsBoolean());
        assertEquals("UNVERIFIED", claudeCapability.get("versionStatus").getAsString());
        assertFalse(claudeCapability.has("sourceControlSupported"));
        assertFalse(claudeCapability.has("sourceControlMode"));

        JsonObject codexTomlCapability = findCapability(capabilities, "codex", "config-toml");
        assertNotNull(codexTomlCapability);
        assertTrue(codexTomlCapability.get("editSupported").getAsBoolean());
        assertTrue(codexTomlCapability.get("toggleSupported").getAsBoolean());
        assertFalse(codexTomlCapability.get("managedToggleSupported").getAsBoolean());
        assertEquals("UNVERIFIED", codexTomlCapability.get("versionStatus").getAsString());
        assertFalse(codexTomlCapability.has("sourceControlSupported"));
        assertEquals("CODEX_CONFIG_HOOKS_SUPPORTED",
                codexTomlCapability.get("reasonCode").getAsString());
    }

    @Test
    public void scanRedactsNestedExtensionsAndPreservesOtherValuesInOrder() throws Exception {
        Path home = temporaryFolder.getRoot().toPath();
        Path settings = Files.createDirectories(home.resolve(".claude")).resolve("settings.json");
        String original = """
                {"hooks":{"Stop":[{
                  "type":"command","command":"echo ready","matcher":"Bash",
                  "custom":{"mode":"safe","serverApi_Key":{"value":"fixture"},
                            "steps":[{"REFRESH-TOKEN":["fixture"],"count":17},
                                     ["Bearer sample-1",false,null,"","label=green"],
                                     {"note":"password: sample-2; continue"}]},
                  "enabled":false,"labels":["one","two"],"timeout":2.5,"extra":null
                }]}}
                """;
        Files.writeString(settings, original);

        JsonObject item = new HookCatalogService(home).scan(null).getAsJsonArray("items").get(0).getAsJsonObject();

        JsonObject expected = JsonParser.parseString("""
                {"custom":{"mode":"safe","serverApi_Key":"<redacted>",
                           "steps":[{"REFRESH-TOKEN":"<redacted>","count":17},
                                    ["Bearer <redacted>",false,null,"","label=green"],
                                    {"note":"password: <redacted>; continue"}]},
                 "enabled":false,"labels":["one","two"],"timeout":2.5,"extra":null}
                """).getAsJsonObject();
        assertEquals(expected.toString(), item.getAsJsonObject("extensions").toString());
        assertEquals(original, Files.readString(settings));
    }

    @Test
    public void claudePreviewRedactsSensitiveJsonFieldsAndPreservesEscapedMetadata() throws Exception {
        Path home = temporaryFolder.getRoot().toPath();
        Path settings = Files.createDirectories(home.resolve(".claude")).resolve("settings.json");
        String original = """
                {"hooks":{"Stop":[{"type":"command","command":"echo ok",
                  "custom":{"apiKey":"key-fixture","label":"say \\"hello\\" <&>",
                            "nested":[{"refresh_token":["array-fixture"],"count":17},null],"extra":null}
                }]}}
                """;
        Files.writeString(settings, original);

        JsonObject item = new HookCatalogService(home).scan(null).getAsJsonArray("items").get(0).getAsJsonObject();
        String preview = item.get("rawPreview").getAsString();

        assertFalse(preview.contains("fixture"));
        assertTrue(preview.contains("\"label\":\"say \\\"hello\\\" \\u003c\\u0026\\u003e\""));
        assertEquals(JsonParser.parseString("""
                {"type":"command","command":"echo ok",
                 "custom":{"apiKey":"<redacted>","label":"say \\"hello\\" <&>",
                           "nested":[{"refresh_token":"<redacted>","count":17},null]}}
                """), JsonParser.parseString(preview));
        assertEquals(original, Files.readString(settings));
    }

    @Test
    public void codexJsonAndTomlPreviewsRedactSensitiveFieldsAndKeepOtherBytes() throws Exception {
        Path home = temporaryFolder.getRoot().toPath();
        Path codex = Files.createDirectories(home.resolve(".codex"));
        Files.writeString(codex.resolve("config.toml"), """
                [[hooks.Stop]]
                hooks = [{ type = "command", command = "echo ready", config = { password = "toml-fixture", count = 3 } }]
                """);
        Files.writeString(codex.resolve("hooks.json"), """
                {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo ok",
                  "data":[{"Authorization":{"value":"json-fixture"},"text":"say \\"hello\\" <&>","extra":null}]
                }]}]}}
                """);

        JsonArray items = new HookCatalogService(home).scan(null).getAsJsonArray("items");

        assertEquals(2, items.size());
        assertEquals("""
                {"type":"command","command":"echo ready","config":{"password":"<redacted>","count":3}}\
                """, items.get(0).getAsJsonObject().get("rawPreview").getAsString());
        assertEquals("""
                {"type":"command","command":"echo ok","data":[{"Authorization":"<redacted>","text":"say \\"hello\\" <&>","extra":null}]}\
                """, items.get(1).getAsJsonObject().get("rawPreview").getAsString());
    }

    @Test
    public void previewRedactsTextWithinEachJsonStringAndKeepsTokenMetadata() throws Exception {
        Path home = temporaryFolder.getRoot().toPath();
        String original = """
                {"hooks":{"Stop":[{"hooks":[{
                  "type":"command","command":"echo TOKEN=fixture",
                  "details":["Bearer\\tfixture==","Bearer fixture==","<redacted>","safe","Bearer <REDACTED>"],
                  "options":{"max_tokens":123,"tokenizer":"word","accessToken":"fixture"}
                }]}]}}
                """;
        Files.writeString(Files.createDirectories(home.resolve(".claude")).resolve("settings.json"), original);
        Files.writeString(Files.createDirectories(home.resolve(".codex")).resolve("hooks.json"), original);

        JsonArray items = new HookCatalogService(home).scan(null).getAsJsonArray("items");
        assertEquals(2, items.size());
        for (var item : items) {
            String preview = item.getAsJsonObject().get("rawPreview").getAsString();
            assertFalse(preview.contains("fixture"));
            assertEquals(JsonParser.parseString("""
                    {"type":"command","command":"echo TOKEN=<redacted>",
                     "details":["Bearer\\t<redacted>","Bearer <redacted>","<redacted>","safe","Bearer <REDACTED>"],
                     "options":{"max_tokens":123,"tokenizer":"word","accessToken":"<redacted>"}}
                    """), JsonParser.parseString(preview));
        }
        String claude = items.get(0).getAsJsonObject().get("rawPreview").getAsString();
        assertTrue(claude.contains("TOKEN\\u003d<redacted>\""));
        assertTrue(claude.contains("\"\\u003credacted\\u003e\",\"safe\""));
    }

    @Test
    public void scanPreservesSourceOrderRevisionsAndProviderSpecificPreviewEscaping() throws Exception {
        Path home = temporaryFolder.newFolder("home").toPath();
        Path project = temporaryFolder.newFolder("project").toPath();
        Path settings = Files.createDirectories(home.resolve(".claude")).resolve("settings.json");
        Path preferences = Files.createDirectories(home.resolve(".codex")).resolve("config.toml");
        Path hooks = Files.createDirectories(project.resolve(".codex")).resolve("hooks.json");
        String declarations = """
                {"hooks":{"Stop":[{"hooks":[
                  {"type":"command","command":"echo API_KEY=sample-1; Bearer sample-2"}
                ]}]}}
                """;
        Files.writeString(settings, declarations);
        Files.writeString(preferences, "[features]\nhooks = true\n");
        Files.writeString(hooks, declarations);

        HookCatalogService service = new HookCatalogService(home);
        JsonObject catalog = service.scan(project.toString());

        assertEquals(1, catalog.get("schemaVersion").getAsInt());
        JsonArray sources = catalog.getAsJsonArray("sources");
        List<Path> expectedPaths = List.of(settings, project.resolve(".claude/settings.json"),
                project.resolve(".claude/settings.local.json"), preferences, home.resolve(".codex/hooks.json"),
                project.resolve(".codex/config.toml"), hooks);
        assertEquals(expectedPaths.size(), sources.size());
        for (int index = 0; index < expectedPaths.size(); index++) {
            Path file = expectedPaths.get(index);
            JsonObject source = sources.get(index).getAsJsonObject();
            assertEquals(file.toString(), source.get("location").getAsString());
            assertEquals(Files.exists(file) ? HookSourceRevision.read(file) : "missing",
                    source.get("revision").getAsString());
        }
        JsonArray items = catalog.getAsJsonArray("items");
        assertEquals(2, items.size());
        JsonObject claude = items.get(0).getAsJsonObject();
        JsonObject codex = items.get(1).getAsJsonObject();
        assertEquals("claude", claude.get("provider").getAsString());
        assertEquals("codex", codex.get("provider").getAsString());
        assertEquals(HookSourceRevision.read(settings), claude.get("revision").getAsString());
        assertEquals(HookSourceRevision.read(hooks), codex.get("revision").getAsString());
        assertEquals(HookSourceRevision.read(preferences), codex.get("nativeStateRevision").getAsString());
        String expectedCommand = "echo API_KEY=<redacted>; Bearer <redacted>";
        String expectedPreview = "{\"type\":\"command\",\"command\":\"" + expectedCommand + "\"}";
        assertEquals(expectedCommand, claude.get("command").getAsString());
        assertEquals(expectedCommand, codex.get("command").getAsString());
        assertEquals(expectedPreview.replace("=", "\\u003d"), claude.get("rawPreview").getAsString());
        assertEquals(expectedPreview, codex.get("rawPreview").getAsString());
        assertEquals(catalog, service.scan(project.toString()));
    }

    private static JsonObject findItem(JsonArray items, String provider) {
        for (var element : items) {
            JsonObject item = element.getAsJsonObject();
            if (provider.equals(item.get("provider").getAsString())) {
                return item;
            }
        }
        return null;
    }

    private static JsonObject findSource(JsonArray sources, String provider, String format) {
        return findSource(sources, provider, null, format);
    }

    private static JsonObject findSource(JsonArray sources, String provider, String scope, String format) {
        for (var element : sources) {
            JsonObject source = element.getAsJsonObject();
            if (provider.equals(source.get("provider").getAsString())
                    && (scope == null || scope.equals(source.get("scope").getAsString()))
                    && format.equals(source.get("format").getAsString())) {
                return source;
            }
        }
        return null;
    }

    private static JsonObject findCapability(JsonArray capabilities, String provider, String format) {
        for (var element : capabilities) {
            JsonObject capability = element.getAsJsonObject();
            if (provider.equals(capability.get("provider").getAsString())
                    && format.equals(capability.get("format").getAsString())) {
                return capability;
            }
        }
        return null;
    }
}
