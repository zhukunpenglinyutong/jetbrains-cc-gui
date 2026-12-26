package com.github.claudecodegui.settings;

import com.github.claudecodegui.util.SafeJsonFileOps;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Recovery data for one primary file and its settings.json copy. ConfigFileTransaction
 * serializes writers across windows. Never persist server definitions or credentials.
 */
final class McpSyncState {
    private static final Logger LOG = Logger.getInstance(McpSyncState.class);
    private static final Gson GSON = new Gson();
    private static final Map<Path, JsonObject> UNSAVED = new ConcurrentHashMap<>();

    private final Map<String, String> previous = new HashMap<>();
    private final Set<String> deletions = new HashSet<>();
    private final Map<String, String> legacyDeletes = new HashMap<>();
    private String disabledBefore;

    static Path journal(Path source, Path destination) {
        String key = McpConfigGuard.token(source.toString(), destination.toString());
        return new ConfigPathManager().getConfigDir().resolve("mcp-sync").resolve(key + ".json");
    }

    static boolean exists(Path file) {
        return UNSAVED.containsKey(file) || Files.exists(file);
    }

    static McpSyncState load(Path file) throws IOException {
        JsonObject data = UNSAVED.get(file);
        if (data == null) {
            data = SafeJsonFileOps.readJsonObjectStrict(file, 1, 0);
        }
        if (data == null) {
            return new McpSyncState();
        }
        McpSyncState state = GSON.fromJson(data, McpSyncState.class);
        if (state.previous == null || state.deletions == null || state.legacyDeletes == null
                || (!state.nativePending() && state.legacyDeletes.isEmpty())) {
            throw new IOException("Invalid MCP sync recovery data");
        }
        return state;
    }

    void save(Path file) {
        JsonObject data = GSON.toJsonTree(this).getAsJsonObject();
        try {
            SafeJsonFileOps.writeAtomically(file, writer -> GSON.toJson(data, writer));
            UNSAVED.remove(file);
        } catch (IOException | RuntimeException error) {
            // The primary was committed. Keep the retry available even on a read-only filesystem.
            UNSAVED.put(file, data);
            LOG.warn("Could not persist pending MCP synchronization", error);
        }
    }

    static void clear(Path file) throws IOException {
        if (Files.exists(file)) {
            Files.deleteIfExists(SafeJsonFileOps.backupPathOf(file));
            Files.deleteIfExists(file);
        }
        UNSAVED.remove(file);
    }

    void captureDisables(JsonObject document) {
        if (disabledBefore == null) {
            disabledBefore = disabledRevision(document);
        }
    }

    private static String disabledRevision(JsonObject document) {
        JsonElement disabled = document.get("disabledMcpServers");
        return McpConfigGuard.revision(disabled == null ? new JsonArray() : disabled);
    }

    void recordChanges(JsonObject before, JsonObject after) {
        for (String id : before.keySet()) {
            if (!before.get(id).equals(after.get(id))) {
                // Only the first unsynced value can authorize replacing the copy.
                previous.putIfAbsent(id, McpConfigGuard.revision(before.get(id)));
                if (!after.has(id)) {
                    deletions.add(id);
                }
            }
        }
        deletions.removeAll(after.keySet());
    }

    boolean nativePending() {
        return disabledBefore != null;
    }

    boolean hasDeletions() {
        return !deletions.isEmpty();
    }

    void recordLegacyDelete(String id, JsonElement spec) {
        legacyDeletes.putIfAbsent(id, McpConfigGuard.revision(spec));
    }

    boolean hasLegacyDeletes() {
        return !legacyDeletes.isEmpty();
    }

    void cancelLegacyDelete(String id) {
        legacyDeletes.remove(id);
    }

    boolean removeLegacyCopies(JsonObject document, JsonObject target) throws IOException {
        if (document != null && document.has("mcpServers") && !document.get("mcpServers").isJsonObject()) {
            throw new IOException("Invalid MCP source");
        }
        JsonObject servers = document == null ? null : document.getAsJsonObject("mcpServers");
        int initialSize = target.size();
        for (var entry : legacyDeletes.entrySet()) {
            if (servers != null && servers.has(entry.getKey())) {
                continue;
            }
            JsonElement existing = target.get(entry.getKey());
            if (existing != null && !entry.getValue().equals(McpConfigGuard.revision(existing))) {
                throw new IOException("Legacy MCP destination changed. Reload before syncing.");
            }
            target.remove(entry.getKey());
        }
        return initialSize != target.size();
    }

    void checkDestination(JsonObject document, JsonObject settings, JsonObject target) throws IOException {
        JsonObject servers = document.getAsJsonObject("mcpServers");
        for (String id : target.keySet()) {
            JsonElement value = target.get(id);
            JsonElement next = servers == null ? null : servers.get(id);
            if ((next == null && !deletions.contains(id))
                    || (!value.equals(next) && !McpConfigGuard.revision(value).equals(previous.get(id)))) {
                throw new IOException("MCP destination changed. Reload before syncing.");
            }
        }
        if (document.has("disabledMcpServers") && settings.has("disabledMcpServers")) {
            String current = disabledRevision(settings);
            if (!current.equals(disabledBefore) && !current.equals(disabledRevision(document))) {
                throw new IOException("MCP destination disabled list changed. Reload before syncing.");
            }
        }
    }
}
