package com.github.claudecodegui.settings;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.tomlj.Toml;

import java.util.List;
import java.util.Locale;
import java.util.Set;

/** Resolves conversation supplier identities without switching the global configuration. */
public final class SessionSupplierCatalog {
    public static final String UNAVAILABLE = "__session_supplier_unavailable__";
    public static final String CODEX_CONFIRMATION_REQUIRED = "__codex_supplier_confirmation_required__";
    // Match the bridge's credential-source restrictions in ai-bridge/config/api-config.js.
    private static final Set<String> UNSAFE_CREDENTIAL_ENV = Set.of(
            "NODE_OPTIONS", "NODE_REPL_EXTERNAL_MODULE", "NODE_EXTRA_CA_CERTS", "ELECTRON_RUN_AS_NODE",
            "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
            "DYLD_FRAMEWORK_PATH", "BASH_ENV", "ENV", "PERL5LIB", "PYTHONPATH", "PYTHONSTARTUP",
            "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF", "CODEX_BIN", "CODEX_PATH", "CODEX_CLI_PATH");

    private SessionSupplierCatalog() {
    }

    public static boolean supports(String provider) {
        return "claude".equals(provider) || "codex".equals(provider);
    }

    public static List<JsonObject> providers(CodemossSettingsService settings, String provider) throws java.io.IOException {
        return "codex".equals(provider) ? settings.getCodexProviders() : settings.getClaudeProviders();
    }

    public static String defaultId(CodemossSettingsService settings, String provider) {
        try {
            JsonObject active = "codex".equals(provider) ? settings.getActiveCodexProvider() : settings.getActiveClaudeProvider();
            String id = active == null ? "" : text(active, "id");
            return id.isBlank() ? UNAVAILABLE : id;
        } catch (Exception error) {
            return UNAVAILABLE;
        }
    }

    public static JsonObject find(CodemossSettingsService settings, String provider, String id) throws java.io.IOException {
        if (!supports(provider) || id == null || id.isBlank() || UNAVAILABLE.equals(id)) {
            return null;
        }
        for (JsonObject entry : providers(settings, provider)) {
            if (id.equals(text(entry, "id"))) {
                return entry;
            }
        }
        return null;
    }

    /** Use the bound model mappings for pricing and capacity without exposing credentials to the webview. */
    public static JsonObject claudeSettings(CodemossSettingsService settings, String id) throws java.io.IOException {
        if (id == null || isNativeMode(id)) {
            return settings.readClaudeSettings();
        }
        JsonObject supplier = find(settings, "claude", id);
        return supplier != null && supplier.has("settingsConfig") && supplier.get("settingsConfig").isJsonObject()
                ? supplier.getAsJsonObject("settingsConfig") : new JsonObject();
    }

    /** Native local/login modes remain tied to their existing authorization. */
    public static boolean isNativeMode(String id) {
        return ProviderManager.LOCAL_SETTINGS_PROVIDER_ID.equals(id) || ProviderManager.CLI_LOGIN_PROVIDER_ID.equals(id)
                || CodexProviderManager.CODEX_CLI_LOGIN_PROVIDER_ID.equals(id);
    }

    public static boolean available(CodemossSettingsService settings, String provider, String id) {
        try {
            JsonObject entry = find(settings, provider, id);
            if (entry == null || !supportsConfiguration(settings, provider, entry)) {
                return false;
            }
            if (isNativeMode(id)) {
                return id.equals(defaultId(settings, provider));
            }
            return true;
        } catch (Exception error) {
            return false;
        }
    }

    /** Keep picker availability aligned with the Bridge's conversation override limits. */
    public static boolean supportsConfiguration(String provider, JsonObject entry) {
        return supportsConfiguration(null, provider, entry);
    }

    public static boolean supportsConfiguration(CodemossSettingsService settings, String provider, JsonObject entry) {
        if (!"codex".equals(provider) || isNativeMode(text(entry, "id"))) {
            return true;
        }
        try {
            var parsed = Toml.parse(text(entry, "configToml"));
            if (parsed.hasErrors() || parsed.keySet().contains("mcp_servers") || parsed.keySet().contains("skills")) {
                return false;
            }
            String name = parsed.getString("model_provider");
            name = name == null ? "openai" : name;
            if (name.isBlank()) {
                return false;
            }
            var providers = parsed.getTable("model_providers");
            Object declared = providers == null ? null : providers.get(List.of(name));
            var table = declared instanceof org.tomlj.TomlTable providerTable ? providerTable : null;
            String envKey = table == null ? null : table.getString("env_key");
            if ((table != null || (declared == null && "openai".equals(name)))
                    && (hasInlineCodexKey(entry) || hasInheritedCodexKey(envKey))) {
                return true;
            }
            String id = text(entry, "id");
            return settings != null && (settings.hasActiveCodexProviderTable(id, name)
                    || (id.equals(defaultId(settings, "codex"))
                        && CodemossSettingsService.CODEX_RUNTIME_ACCESS_MANAGED.equals(settings.getCodexRuntimeAccessMode())));
        } catch (java.io.IOException | RuntimeException | StackOverflowError error) {
            // Parser diagnostics can contain supplier credentials; expose availability only.
            return false;
        }
    }

    private static boolean hasInlineCodexKey(JsonObject entry) {
        String auth = text(entry, "authJson");
        if (auth.isEmpty()) {
            return false;
        }
        try {
            var parsed = JsonParser.parseString(auth);
            var key = parsed.isJsonObject() ? parsed.getAsJsonObject().get("OPENAI_API_KEY") : null;
            return key != null && key.isJsonPrimitive() && key.getAsJsonPrimitive().isString()
                    && !key.getAsString().isBlank();
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    private static boolean hasInheritedCodexKey(String name) {
        if (name == null || !name.matches("[A-Za-z_][A-Za-z0-9_]*")
                || UNSAFE_CREDENTIAL_ENV.contains(name.toUpperCase(Locale.ROOT))) {
            return false;
        }
        String value = System.getenv(name);
        return value != null && !value.isEmpty();
    }

    public static String text(JsonObject object, String key) {
        return object.has(key) && object.get(key).isJsonPrimitive() ? object.get(key).getAsString() : "";
    }
}
