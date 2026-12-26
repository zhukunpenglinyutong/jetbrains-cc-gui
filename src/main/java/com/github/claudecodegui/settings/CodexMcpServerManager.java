package com.github.claudecodegui.settings;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.util.SystemInfo;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Codex MCP Server Manager
 * Manages MCP server configurations in ~/.codex/config.toml
 *
 * Configuration format in config.toml:
 * [mcp_servers.server_name]
 * command = "npx"
 * args = ["-y", "mcp-server"]
 * env = { "API_KEY" = "value" }
 * enabled = true
 * startup_timeout_sec = 20
 * tool_timeout_sec = 60
 */
public class CodexMcpServerManager {
    private static final Logger LOG = Logger.getInstance(CodexMcpServerManager.class);
    private static final String MCP_INIT_REQUEST = "{\"jsonrpc\": \"2.0\","
                                                  + "  \"id\": 1,"
                                                  + "  \"method\": \"initialize\","
                                                  + "  \"params\": {"
                                                  + "    \"protocolVersion\": \"2024-11-05\","
                                                  + "    \"capabilities\": {},"
                                                  + "    \"clientInfo\": {"
                                                  + "      \"name\": \"codemoss-status-check\","
                                                  + "      \"version\": \"1.0.0\""
                                                  + "    }"
                                                  + "  }"
                                                  + "}";
    private static final String MCP_INITIALIZED_NOTIFICATION = "{\"jsonrpc\": \"2.0\","
                                                             + "  \"method\": \"notifications/initialized\","
                                                             + "  \"params\": {}"
                                                             + "}";
    private static final int STATUS_CHECK_TIMEOUT_MS = 5000; // 5 seconds timeout for HTTP checks
    private static final int STDIO_HANDSHAKE_TIMEOUT_MS = 3000; // 3 seconds timeout for STDIO checks

    private final CodexSettingsManager settingsManager;
    private final CodexSettingsManager.ConfigAccessGuard accessGuard;

    public CodexMcpServerManager(
            CodexSettingsManager settingsManager,
            CodexSettingsManager.ConfigAccessGuard accessGuard) {
        this.settingsManager = settingsManager;
        this.accessGuard = accessGuard;
    }

    public String sourceToken() {
        return McpConfigGuard.token(settingsManager.getConfigTomlPath().toAbsolutePath().normalize().toString());
    }

    /**
     * Get all MCP servers from config.toml
     * Reads [mcp_servers.*] sections
     */
    public List<JsonObject> getMcpServers() throws IOException {
        List<JsonObject> result = new ArrayList<>();

        Map<String, Object> config = settingsManager.readConfigToml();
        if (config == null) {
            LOG.info("[CodexMcpServerManager] No config.toml found, returning empty list");
            return result;
        }

        // Look for mcp_servers section
        Object mcpServersObj = config.get("mcp_servers");
        if (!(mcpServersObj instanceof Map)) {
            LOG.info("[CodexMcpServerManager] No mcp_servers section found in config.toml");
            return result;
        }

        @SuppressWarnings("unchecked")
        Map<String, Object> mcpServers = (Map<String, Object>) mcpServersObj;

        for (Map.Entry<String, Object> entry : mcpServers.entrySet()) {
            String serverId = entry.getKey();
            Object serverConfigObj = entry.getValue();

            if (!(serverConfigObj instanceof Map)) {
                continue;
            }

            @SuppressWarnings("unchecked")
            Map<String, Object> serverConfig = (Map<String, Object>) serverConfigObj;

            JsonObject server = convertToJsonObject(serverId, serverConfig);
            server.addProperty("sourceToken", sourceToken());
            server.addProperty("entryRevision", McpConfigGuard.revision(serverConfig));
            result.add(server);
        }

        LOG.info("[CodexMcpServerManager] Loaded " + result.size() + " MCP servers from config.toml");
        return result;
    }

    /**
     * Convert internal map format to JsonObject for frontend
     */
    private JsonObject convertToJsonObject(String serverId, Map<String, Object> serverConfig) {
        JsonObject server = new JsonObject();
        server.addProperty("id", serverId);
        server.addProperty("name", serverId);

        // Build server spec
        JsonObject serverSpec = new JsonObject();

        // Determine type based on presence of command or url
        String type = "stdio";
        if (serverConfig.containsKey("url")) {
            type = "http";
        }
        serverSpec.addProperty("type", type);

        // STDIO fields
        if (serverConfig.containsKey("command")) {
            serverSpec.addProperty("command", String.valueOf(serverConfig.get("command")));
        }
        if (serverConfig.containsKey("args")) {
            serverSpec.add("args", toJsonArray(serverConfig.get("args")));
        }
        if (serverConfig.containsKey("env")) {
            serverSpec.add("env", toJsonObject(serverConfig.get("env")));
        }
        if (serverConfig.containsKey("cwd")) {
            serverSpec.addProperty("cwd", String.valueOf(serverConfig.get("cwd")));
        }
        if (serverConfig.containsKey("env_vars")) {
            serverSpec.add("env_vars", toJsonArray(serverConfig.get("env_vars")));
        }

        // HTTP fields
        if (serverConfig.containsKey("url")) {
            serverSpec.addProperty("url", String.valueOf(serverConfig.get("url")));
        }
        if (serverConfig.containsKey("bearer_token_env_var")) {
            serverSpec.addProperty("bearer_token_env_var", String.valueOf(serverConfig.get("bearer_token_env_var")));
        }
        if (serverConfig.containsKey("http_headers")) {
            serverSpec.add("http_headers", toJsonObject(serverConfig.get("http_headers")));
        }
        if (serverConfig.containsKey("env_http_headers")) {
            serverSpec.add("env_http_headers", toJsonObject(serverConfig.get("env_http_headers")));
        }

        server.add("server", serverSpec);

        // Common optional fields
        boolean enabled = true;
        if (serverConfig.containsKey("enabled")) {
            Object enabledVal = serverConfig.get("enabled");
            enabled = enabledVal instanceof Boolean ? (Boolean) enabledVal : Boolean.parseBoolean(String.valueOf(enabledVal));
        }
        server.addProperty("enabled", enabled);

        if (serverConfig.containsKey("startup_timeout_sec")) {
            server.addProperty("startup_timeout_sec", toNumber(serverConfig.get("startup_timeout_sec")));
        }
        if (serverConfig.containsKey("tool_timeout_sec")) {
            server.addProperty("tool_timeout_sec", toNumber(serverConfig.get("tool_timeout_sec")));
        }
        if (serverConfig.containsKey("enabled_tools")) {
            server.add("enabled_tools", toJsonArray(serverConfig.get("enabled_tools")));
        }
        if (serverConfig.containsKey("disabled_tools")) {
            server.add("disabled_tools", toJsonArray(serverConfig.get("disabled_tools")));
        }

        // Mark as codex server
        JsonObject apps = new JsonObject();
        apps.addProperty("claude", false);
        apps.addProperty("codex", true);
        apps.addProperty("gemini", false);
        server.add("apps", apps);

        return server;
    }

    private static final Set<String> EDITABLE_FIELDS = Set.of(
            "command", "args", "env", "cwd", "env_vars", "url", "bearer_token_env_var",
            "http_headers", "env_http_headers", "enabled", "startup_timeout_sec", "tool_timeout_sec",
            "enabled_tools", "disabled_tools");

    private static boolean sameValue(Object left, Object right) {
        if (left instanceof Number a && right instanceof Number b) {
            return new java.math.BigDecimal(a.toString()).compareTo(new java.math.BigDecimal(b.toString())) == 0;
        }
        return Objects.equals(left, right);
    }

    private static Number readTimeout(JsonObject server, String key) {
        if (!server.get(key).isJsonPrimitive() || !server.getAsJsonPrimitive(key).isNumber()) {
            throw new IllegalArgumentException("Invalid numeric MCP option: " + key);
        }
        double value = server.get(key).getAsDouble();
        if (!Double.isFinite(value) || value <= 0) {
            throw new IllegalArgumentException("Invalid positive MCP timeout: " + key);
        }
        if (value == Math.rint(value) && value < Long.MAX_VALUE) {
            return (long) value;
        }
        return value;
    }

    // Only replace fields represented by the editor. Preserve future TOML options verbatim.
    private Map<String, Object> mergeEditedConfig(Object previous, Map<String, Object> edited,
                                                   JsonObject request) throws IOException {
        if (!(previous instanceof Map<?, ?> original)) {
            if (request.has("originalConfig")) {
                throw new IOException("MCP server no longer exists");
            }
            return edited;
        }
        if (request.has("createOnly")) {
            throw new IOException("MCP server already exists");
        }
        Map<String, Object> merged = new LinkedHashMap<>();
        original.forEach((key, value) -> {
            if (key instanceof String field) {
                merged.put(field, value);
            }
        });
        Map<String, Object> baseline = request.has("originalConfig")
                ? buildServerConfigMap(request.getAsJsonObject("originalConfig")) : null;
        if (baseline != null && (!sameValue(baseline.get("enabled"), edited.get("enabled"))
                || !sameValue(baseline.get("command"), edited.get("command"))
                || !sameValue(baseline.get("url"), edited.get("url")))) {
            requireUnchanged(request.getAsJsonObject("originalConfig"), baseline, original);
        }
        if (baseline != null && (!sameValue(baseline.get("command"), merged.get("command"))
                || !sameValue(baseline.get("url"), merged.get("url")))) {
            throw new IOException("MCP endpoint changed. Reload before editing.");
        }
        for (String key : EDITABLE_FIELDS) {
            Object value = edited.get(key);
            if (baseline != null) {
                Object before = baseline.get(key);
                if (sameValue(before, value)) {
                    continue;
                }
                Object current = merged.getOrDefault(key, "enabled".equals(key) ? Boolean.TRUE : null);
                if (!sameValue(before, current) && !sameValue(current, value)) {
                    throw new IOException("MCP field changed in another window: " + key);
                }
            }
            if (value == null) {
                merged.remove(key);
            } else {
                merged.put(key, value);
            }
        }
        return merged;
    }

    /**
     * Upsert (add or update) an MCP server
     */
    public String upsertMcpServer(JsonObject server) throws IOException {
        if (!server.has("id")) {
            throw new IllegalArgumentException("Server must have an id");
        }

        String serverId = server.get("id").getAsString();
        Map<String, Object> serverConfig = buildServerConfigMap(server);
        AtomicReference<String> revision = new AtomicReference<>();
        settingsManager.updateConfigToml(accessGuard, config -> {
            McpConfigGuard.checkSource(server.has("originalConfig") ? server.getAsJsonObject("originalConfig") : server, sourceToken());
            @SuppressWarnings("unchecked")
            Map<String, Object> mcpServers = (Map<String, Object>) config.computeIfAbsent(
                    "mcp_servers", key -> new LinkedHashMap<String, Object>());
            Map<String, Object> merged = mergeEditedConfig(mcpServers.get(serverId), serverConfig, server);
            mcpServers.put(serverId, merged);
            revision.set(McpConfigGuard.revision(merged));
            return true;
        });
        LOG.info("[CodexMcpServerManager] Upserted MCP server: " + serverId);
        return revision.get();
    }

    /** Atomically renames and updates an MCP server. */
    public void renameMcpServer(String oldServerId, JsonObject server) throws IOException {
        if (oldServerId == null || oldServerId.isBlank() || !server.has("id")) {
            throw new IllegalArgumentException("Old and new server IDs are required");
        }
        String newServerId = server.get("id").getAsString();
        Map<String, Object> serverConfig = buildServerConfigMap(server);
        settingsManager.updateConfigToml(accessGuard, config -> {
            McpConfigGuard.checkSource(server.has("originalConfig") ? server.getAsJsonObject("originalConfig") : server, sourceToken());
            Object mcpServersValue = config.get("mcp_servers");
            if (!(mcpServersValue instanceof Map)) {
                throw new IOException("MCP server '" + oldServerId + "' not found");
            }
            @SuppressWarnings("unchecked")
            Map<String, Object> mcpServers = (Map<String, Object>) mcpServersValue;
            if (!mcpServers.containsKey(oldServerId)) {
                throw new IOException("MCP server '" + oldServerId + "' not found");
            }
            if (!oldServerId.equals(newServerId) && mcpServers.containsKey(newServerId)) {
                throw new IOException("MCP server '" + newServerId + "' already exists");
            }
            Object original = mcpServers.remove(oldServerId);
            mcpServers.put(newServerId, mergeEditedConfig(original, serverConfig, server));
            return true;
        });
        LOG.info("[CodexMcpServerManager] Renamed MCP server: " + oldServerId + " -> " + newServerId);
    }

    /**
     * Build config map from JsonObject for TOML writing
     */
    private Map<String, Object> buildServerConfigMap(JsonObject server) {
        McpConfigGuard.validateName(server);
        Map<String, Object> config = new LinkedHashMap<>();

        // Extract server spec
        JsonObject serverSpec = null;
        if (server.has("server") && server.get("server").isJsonObject()) {
            serverSpec = server.getAsJsonObject("server");
        }

        if (serverSpec != null) {
            McpConfigGuard.validate(serverSpec);
            // STDIO fields
            if (serverSpec.has("command")) {
                config.put("command", serverSpec.get("command").getAsString());
            }
            if (serverSpec.has("args") && serverSpec.get("args").isJsonArray()) {
                config.put("args", jsonArrayToList(serverSpec.getAsJsonArray("args")));
            }
            if (serverSpec.has("env") && serverSpec.get("env").isJsonObject()) {
                config.put("env", jsonObjectToMap(serverSpec.getAsJsonObject("env")));
            }
            if (serverSpec.has("cwd")) {
                config.put("cwd", serverSpec.get("cwd").getAsString());
            }
            if (serverSpec.has("env_vars") && serverSpec.get("env_vars").isJsonArray()) {
                config.put("env_vars", jsonArrayToList(serverSpec.getAsJsonArray("env_vars")));
            }

            // HTTP fields
            if (serverSpec.has("url")) {
                config.put("url", serverSpec.get("url").getAsString());
            }
            if (serverSpec.has("bearer_token_env_var")) {
                config.put("bearer_token_env_var", serverSpec.get("bearer_token_env_var").getAsString());
            }
            if (serverSpec.has("headers") && serverSpec.has("http_headers")) {
                throw new IllegalArgumentException("Specify only one of headers and http_headers");
            }
            String headers = serverSpec.has("headers") ? "headers" : "http_headers";
            if (serverSpec.has(headers)) {
                config.put("http_headers", jsonObjectToMap(serverSpec.getAsJsonObject(headers)));
            }
            if (serverSpec.has("env_http_headers") && serverSpec.get("env_http_headers").isJsonObject()) {
                config.put("env_http_headers", jsonObjectToMap(serverSpec.getAsJsonObject("env_http_headers")));
            }
        }

        // Enabled field
        if (server.has("enabled")) {
            config.put("enabled", server.get("enabled").getAsBoolean());
        }

        // Timeout fields
        if (server.has("startup_timeout_sec")) {
            config.put("startup_timeout_sec", readTimeout(server, "startup_timeout_sec"));
        }
        if (server.has("tool_timeout_sec")) {
            config.put("tool_timeout_sec", readTimeout(server, "tool_timeout_sec"));
        }

        // Malformed filters must not be interpreted as an instruction to remove restrictions.
        for (String key : List.of("enabled_tools", "disabled_tools")) {
            if (!server.has(key)) {
                continue;
            }
            if (!server.get(key).isJsonArray()) {
                throw new IllegalArgumentException("Expected an array for " + key);
            }
            for (var tool : server.getAsJsonArray(key)) {
                if (!tool.isJsonPrimitive() || !tool.getAsJsonPrimitive().isString() || tool.getAsString().isBlank()) {
                    throw new IllegalArgumentException("Invalid tool in " + key);
                }
            }
        }
        if (server.has("enabled_tools") && server.get("enabled_tools").isJsonArray()) {
            config.put("enabled_tools", jsonArrayToList(server.getAsJsonArray("enabled_tools")));
        }
        if (server.has("disabled_tools") && server.get("disabled_tools").isJsonArray()) {
            config.put("disabled_tools", jsonArrayToList(server.getAsJsonArray("disabled_tools")));
        }

        return config;
    }

    private static void requireUnchanged(JsonObject original, Map<String, Object> baseline, Map<?, ?> current)
            throws IOException {
        if (!original.has("entryRevision")
                || !McpConfigGuard.revision(current).equals(original.get("entryRevision").getAsString())) {
            throw new IOException("MCP configuration changed. Reload before editing.");
        }
        // An earlier field-level merge may have retained edits from a different window.
        for (String key : EDITABLE_FIELDS) {
            Object actual = current.containsKey(key) ? current.get(key) : "enabled".equals(key) ? Boolean.TRUE : null;
            if (!sameValue(baseline.get(key), actual)) {
                throw new IOException("MCP configuration changed. Reload before editing: " + key);
            }
        }
    }

    /** Delete an MCP server by ID. */
    public boolean deleteMcpServer(String serverId) throws IOException {
        return deleteMcpServer(serverId, null);
    }

    public boolean deleteMcpServer(String serverId, JsonObject original) throws IOException {
        AtomicBoolean deleted = new AtomicBoolean();
        settingsManager.updateConfigToml(accessGuard, config -> {
            Object mcpServersObj = config.get("mcp_servers");
            if (!(mcpServersObj instanceof Map)) {
                return false;
            }
            @SuppressWarnings("unchecked")
            Map<String, Object> mcpServers = (Map<String, Object>) mcpServersObj;
            if (original != null && mcpServers.get(serverId) instanceof Map<?, ?> current) {
                McpConfigGuard.checkSource(original, sourceToken());
                requireUnchanged(original, buildServerConfigMap(original), current);
            }
            deleted.set(mcpServers.remove(serverId) != null);
            return deleted.get();
        });
        if (deleted.get()) {
            LOG.info("[CodexMcpServerManager] Deleted MCP server: " + serverId);
        }
        return deleted.get();
    }

    // ==================== Helper Methods ====================

    private JsonArray toJsonArray(Object obj) {
        JsonArray array = new JsonArray();
        if (obj instanceof List) {
            @SuppressWarnings("unchecked")
            List<Object> list = (List<Object>) obj;
            for (Object item : list) {
                if (item instanceof String) {
                    array.add((String) item);
                } else if (item instanceof Number) {
                    array.add((Number) item);
                } else if (item instanceof Boolean) {
                    array.add((Boolean) item);
                } else if (item != null) {
                    array.add(String.valueOf(item));
                }
            }
        }
        return array;
    }

    private JsonObject toJsonObject(Object obj) {
        JsonObject result = new JsonObject();
        if (obj instanceof Map) {
            @SuppressWarnings("unchecked")
            Map<String, Object> map = (Map<String, Object>) obj;
            for (Map.Entry<String, Object> entry : map.entrySet()) {
                Object value = entry.getValue();
                if (value instanceof String) {
                    result.addProperty(entry.getKey(), (String) value);
                } else if (value instanceof Number) {
                    result.addProperty(entry.getKey(), (Number) value);
                } else if (value instanceof Boolean) {
                    result.addProperty(entry.getKey(), (Boolean) value);
                } else if (value != null) {
                    result.addProperty(entry.getKey(), String.valueOf(value));
                }
            }
        }
        return result;
    }

    private Number toNumber(Object obj) {
        if (obj instanceof Number) {
            return (Number) obj;
        }
        try {
            return Long.parseLong(String.valueOf(obj));
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private List<Object> jsonArrayToList(JsonArray array) {
        List<Object> list = new ArrayList<>();
        for (JsonElement elem : array) {
            if (elem.isJsonPrimitive()) {
                if (elem.getAsJsonPrimitive().isString()) {
                    list.add(elem.getAsString());
                } else if (elem.getAsJsonPrimitive().isNumber()) {
                    list.add(elem.getAsNumber());
                } else if (elem.getAsJsonPrimitive().isBoolean()) {
                    list.add(elem.getAsBoolean());
                }
            }
        }
        return list;
    }

    private Map<String, Object> jsonObjectToMap(JsonObject obj) {
        Map<String, Object> map = new LinkedHashMap<>();
        for (Map.Entry<String, JsonElement> entry : obj.entrySet()) {
            JsonElement elem = entry.getValue();
            if (elem.isJsonPrimitive()) {
                if (elem.getAsJsonPrimitive().isString()) {
                    map.put(entry.getKey(), elem.getAsString());
                } else if (elem.getAsJsonPrimitive().isNumber()) {
                    map.put(entry.getKey(), elem.getAsNumber());
                } else if (elem.getAsJsonPrimitive().isBoolean()) {
                    map.put(entry.getKey(), elem.getAsBoolean());
                }
            }
        }
        return map;
    }

    /**
     * Get status of all configured MCP servers
     * Returns a list of status information for each server
     */
    public List<JsonObject> getMcpServerStatus() {
        List<JsonObject> statusList = new ArrayList<>();

        try {
            List<JsonObject> servers = getMcpServers();

            for (JsonObject server : servers) {
                JsonObject status = checkServerStatus(server);
                statusList.add(status);
            }

            LOG.info("[CodexMcpServerManager] Checked status of " + statusList.size() + " MCP servers");
        } catch (Exception e) {
            LOG.error("[CodexMcpServerManager] Failed to get MCP server status: " + e.getMessage(), e);
        }

        return statusList;
    }

    /**
     * Check the status of a single MCP server
     */
    private JsonObject checkServerStatus(JsonObject server) {
        JsonObject status = new JsonObject();
        String serverId = server.has("id") ? server.get("id").getAsString() : "unknown";
        String serverName = server.has("name") ? server.get("name").getAsString() : serverId;

        status.addProperty("name", serverName);

        // Check if server is enabled
        boolean enabled = !server.has("enabled") || server.get("enabled").getAsBoolean();
        if (!enabled) {
            status.addProperty("status", "disabled");
            return status;
        }

        // Get server configuration
        if (!server.has("server") || !server.get("server").isJsonObject()) {
            status.addProperty("status", "failed");
            return status;
        }

        JsonObject serverConfig = server.getAsJsonObject("server");
        String type = serverConfig.has("type") ? serverConfig.get("type").getAsString() : "stdio";

        try {
            if ("http".equals(type) || "sse".equals(type)) {
                // HTTP/SSE server: try to connect
                status.addProperty("status", checkHttpServer(serverConfig, serverName));
            } else {
                // STDIO server: check if command exists
                status.addProperty("status", checkStdioServer(serverConfig, serverName));
            }

            // Add server info if available
            if ("connected".equals(status.get("status").getAsString())) {
                JsonObject serverInfo = new JsonObject();
                serverInfo.addProperty("name", serverName);
                serverInfo.addProperty("version", "unknown");
                status.add("serverInfo", serverInfo);
            }
        } catch (Exception e) {
            LOG.warn("[CodexMcpServerManager] Failed to check server " + serverName + ": " + e.getMessage());
            status.addProperty("status", "failed");
        }

        return status;
    }

    /**
     * Check HTTP/SSE MCP server status by attempting to connect
     */
    private String checkHttpServer(JsonObject serverConfig, String serverName) {
        if (!serverConfig.has("url")) {
            return "failed";
        }

        String url = serverConfig.get("url").getAsString();

        try {
            HttpClient client = HttpClient.newBuilder()
                .connectTimeout(java.time.Duration.ofMillis(STATUS_CHECK_TIMEOUT_MS))
                .build();

            HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(java.time.Duration.ofMillis(STATUS_CHECK_TIMEOUT_MS))
                .GET()
                .build();

            HttpResponse<String> response = client.send(request,
                HttpResponse.BodyHandlers.ofString());

            // If we get any response, consider the server reachable
            if (response.statusCode() >= 200 && response.statusCode() < 500) {
                return "connected";
            } else {
                return "failed";
            }
        } catch (Exception e) {
            LOG.info("[CodexMcpServerManager] HTTP server " + serverName + " not reachable: " + e.getMessage());
            return "failed";
        }
    }

    /**
     * Check STDIO MCP server status by verifying command exists
     */
    private String checkStdioServer(JsonObject serverConfig, String serverName) {
        if (!serverConfig.has("command")) {
            return "failed";
        }

        String command = serverConfig.get("command").getAsString();

        // Check if command exists on system PATH
        boolean commandExists = checkCommandExists(command);
        if (commandExists) {
            return checkStdioStatus(serverConfig, serverName, command);
        }else {
            LOG.info("[CodexMcpServerManager] Command not found in PATH for " + serverName + ": " + command);
            return "failed";
        }

    }

    /**
     * Check STDIO server by starting the process and performing a handshake
     */
    private String checkStdioStatus(JsonObject serverConfig, String serverName, String command) {
        List<String> cmd = new ArrayList<>();
        cmd.add(command);
        if (serverConfig.has("args") && serverConfig.get("args").isJsonArray()) {
            JsonArray args = serverConfig.getAsJsonArray("args");
            for (JsonElement arg : args) {
                cmd.add(arg.getAsString());
            }
        }

        Process process = null;
        try {
            ProcessBuilder pb = new ProcessBuilder(cmd);
            pb.redirectErrorStream(false);
            pb.redirectError(ProcessBuilder.Redirect.DISCARD);

            if (serverConfig.has("cwd") && !serverConfig.get("cwd").isJsonNull()) {
                String cwd = serverConfig.get("cwd").getAsString();
                if (!cwd.isEmpty()) {
                    pb.directory(new File(cwd));
                }
            }

            if (serverConfig.has("env") && serverConfig.get("env").isJsonObject()) {
                JsonObject env = serverConfig.getAsJsonObject("env");
                for (Map.Entry<String, JsonElement> entry : env.entrySet()) {
                    pb.environment().put(entry.getKey(), entry.getValue().getAsString());
                }
            }

            process = pb.start();
            return performStdioHandshake(process, serverName);
        } catch (Exception e) {
            LOG.info("[CodexMcpServerManager] Failed to start STDIO server " + serverName + ": " + e.getMessage());
            return "failed";
        } finally {
            if (process != null) {
                try {
                    process.getInputStream().close();
                } catch (IOException ignored) {
                }
                try {
                    process.getOutputStream().close();
                } catch (IOException ignored) {
                }
                try {
                    process.getErrorStream().close();
                } catch (IOException ignored) {
                }
                if (process.isAlive()){
                    process.destroy();
                    try {
                        if (!process.waitFor(300, TimeUnit.MILLISECONDS)) {
                            process.destroyForcibly();
                        }
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    }
                }
            }
        }
    }

    /**
     * Perform a simple MCP initialize handshake over STDIO to verify the server is working.
     */
    private String performStdioHandshake(Process process, String serverName) {
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            writeMcpStdioMessage(process.getOutputStream(), MCP_INIT_REQUEST);

            Future<JsonObject> responseFuture = executor.submit(() -> readInitializeResponse(process));
            JsonObject response = responseFuture.get(STDIO_HANDSHAKE_TIMEOUT_MS, TimeUnit.MILLISECONDS);

            if (response == null) {
                if (!process.isAlive()) {
                    int code = process.exitValue();
                    LOG.info("[CodexMcpServerManager] STDIO server " + serverName + " exited before handshake (code=" + code + ")");
                } else {
                    LOG.info("[CodexMcpServerManager] STDIO handshake timeout for " + serverName);
                }
                return "failed";
            }

            if (response.has("error")) {
                LOG.info("[CodexMcpServerManager] Error response from STDIO server " + serverName + ": " + response.get("error"));
                return "failed";
            }

            if (response.has("result")) {
                try {
                    writeMcpStdioMessage(process.getOutputStream(), MCP_INITIALIZED_NOTIFICATION);
                } catch (IOException e) {
                    LOG.debug("[CodexMcpServerManager] Failed to send initialized notification for " + serverName + ": " + e.getMessage());
                }
                return "connected";
            }

            LOG.info("[CodexMcpServerManager] Invalid initialize response from " + serverName);
            return "failed";
        } catch (TimeoutException e) {
            LOG.info("[CodexMcpServerManager] Handshake timeout for " + serverName);
            return "failed";
        } catch (Exception e) {
            LOG.info("[CodexMcpServerManager] Handshake failed for " + serverName + ": " + e.getMessage());
            return "failed";
        } finally {
            executor.shutdownNow();
            try {
                executor.awaitTermination(1, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }

    /**
     * Read initialize response from the STDIO MCP server process.
     */
    private JsonObject readInitializeResponse(Process process) {
        try {
            return readMcpStdioMessage(process.getInputStream());
        } catch (IOException e) {
            LOG.debug("[CodexMcpServerManager] IO error reading STDIO response: " + e.getMessage());
            return null;
        }
    }

    private void writeMcpStdioMessage(java.io.OutputStream outputStream, String jsonPayload) throws IOException {
        byte[] payloadBytes = jsonPayload.getBytes(StandardCharsets.UTF_8);
        String header = "Content-Length: " + payloadBytes.length + "\r\n\r\n";
        outputStream.write(header.getBytes(StandardCharsets.US_ASCII));
        outputStream.write(payloadBytes);
        outputStream.flush();
    }

    private JsonObject readMcpStdioMessage(InputStream inputStream) throws IOException {
        Map<String, String> headers = new LinkedHashMap<>();
        String line;
        while ((line = readAsciiLine(inputStream)) != null) {
            if (line.isEmpty()) {
                break;
            }

            int separatorIndex = line.indexOf(':');
            if (separatorIndex <= 0) {
                continue;
            }

            String name = line.substring(0, separatorIndex).trim().toLowerCase(Locale.ROOT);
            String value = line.substring(separatorIndex + 1).trim();
            headers.put(name, value);
        }

        String contentLengthValue = headers.get("content-length");
        if (contentLengthValue == null || contentLengthValue.isEmpty()) {
            return null;
        }

        int contentLength;
        try {
            contentLength = Integer.parseInt(contentLengthValue);
        } catch (NumberFormatException e) {
            return null;
        }

        byte[] payload = inputStream.readNBytes(contentLength);
        if (payload.length != contentLength) {
            return null;
        }

        try {
            return JsonParser.parseString(new String(payload, StandardCharsets.UTF_8)).getAsJsonObject();
        } catch (Exception e) {
            return null;
        }
    }

    private String readAsciiLine(InputStream inputStream) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        int current;
        boolean sawAnyByte = false;
        while ((current = inputStream.read()) != -1) {
            sawAnyByte = true;
            if (current == '\n') {
                break;
            }
            if (current != '\r') {
                buffer.write(current);
            }
        }

        if (!sawAnyByte && current == -1) {
            return null;
        }

        return buffer.toString(StandardCharsets.US_ASCII);
    }

    /**
     * Check if a command exists on the system PATH
     */
    private boolean checkCommandExists(String command) {
        // Handle commands with arguments (e.g., "npx" - take only first part)
        String commandName = command.split("\\s+")[0];

        // Check for common commands that we know exist
        if (isCommonCommand(commandName)) {
            return true;
        }

        // Try to find the command on PATH
        ProcessBuilder pb = new ProcessBuilder();
        if (SystemInfo.isWindows) {
            pb.command("where", commandName);
        } else {
            pb.command("which", commandName);
        }

        try {
            Process process = pb.start();
            boolean finished = process.waitFor(5, java.util.concurrent.TimeUnit.SECONDS);
            if (!finished) {
                process.destroyForcibly();
                LOG.warn("[CodexMcpServerManager] Command check timed out for: " + commandName);
                return false;
            }
            return process.exitValue() == 0;
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Check if this is a commonly available command
     */
    private boolean isCommonCommand(String command) {
        // Common package managers
        if ("npm".equals(command) || "npx".equals(command) ||
            "yarn".equals(command) || "pnpx".equals(command) ||
            "pnpm".equals(command)) {
            return true;
        }

        // Common shell commands
        if ("node".equals(command) || "python".equals(command) ||
            "python3".equals(command) || "java".equals(command)) {
            return true;
        }

        // Common on Windows
        if (SystemInfo.isWindows) {
            if ("cmd".equals(command) || "powershell".equals(command) ||
                "pwsh".equals(command)) {
                return true;
            }
        }

        // Common on Unix
        if (!SystemInfo.isWindows) {
            if ("sh".equals(command) || "bash".equals(command) ||
                "zsh".equals(command)) {
                return true;
            }
        }

        return false;
    }
}
