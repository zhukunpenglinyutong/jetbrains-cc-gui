package com.github.claudecodegui.provider.minimax;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.diagnostic.Logger;

import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.HashMap;
import java.util.Map;

/** Read-only index of mcode runtime sessions (workspace, title and visibility). */
final class MiniMaxSessionIndex {
    private static final Logger LOG = Logger.getInstance(MiniMaxSessionIndex.class);
    private final Map<String, Metadata> sessions = new HashMap<>();
    private final boolean available;

    MiniMaxSessionIndex(Path minimaxHome) {
        Path database = minimaxHome.resolve("v2/sqlite/runtime-state.sqlite");
        available = read(database);
    }

    boolean isAvailable() {
        return available;
    }

    Metadata get(String sessionId) {
        return sessions.get(sessionId);
    }

    static final class Metadata {
        final String sessionId;
        final String workspaceDir;
        final String title;
        final String visibility;
        final String sessionKind;
        final String parentSessionId;
        final boolean archived;
        final long createdAtMs;
        final long updatedAtMs;
        final String historyRelativeDir;

        Metadata(ResultSet row) throws Exception {
            sessionId = value(row, "session_id", "sessionId");
            workspaceDir = firstNonBlank(value(row, "workspace_dir", "workspaceDir"));
            title = value(row, "title");
            visibility = firstNonBlank(value(row, "visibility"), "visible");
            sessionKind = firstNonBlank(value(row, "session_kind"), "unknown");
            parentSessionId = value(row, "parent_session_id", "parentSessionId");
            boolean archivedValue = false;
            try {
                archivedValue = row.getBoolean("archived");
            } catch (Exception ignored) {
                try {
                    archivedValue = Boolean.parseBoolean(value(row, "archived"));
                } catch (Exception ignoredToo) {
                }
            }
            archived = archivedValue;
            createdAtMs = number(row, "created_at_ms", "createdAtMs");
            updatedAtMs = number(row, "updated_at_ms", "updatedAtMs");
            historyRelativeDir = value(row, "history_relative_dir");
        }

        boolean isUserVisible() {
            return !archived
                    && !"hidden".equals(visibility)
                    && !"peek".equals(visibility)
                    && !"peek".equals(sessionKind)
                    && !"cron".equals(sessionKind)
                    && (parentSessionId == null || parentSessionId.isBlank());
        }
    }

    private boolean read(Path database) {
        if (!Files.isRegularFile(database)) {
            return false;
        }
        try {
            // The plugin classloader does not auto-register JDBC drivers with DriverManager.
            Class.forName("org.sqlite.JDBC");
        } catch (ClassNotFoundException e) {
            LOG.warn("[MiniMaxSessionIndex] sqlite-jdbc driver not on classpath: " + e.getMessage());
            return false;
        }
        try (Connection connection = DriverManager.getConnection(
                "jdbc:sqlite:file:" + database.toAbsolutePath() + "?mode=ro");
             Statement statement = connection.createStatement();
             ResultSet rows = statement.executeQuery("SELECT * FROM local_runtime_sessions")) {
            while (rows.next()) {
                try {
                    Metadata metadata = new Metadata(rows);
                    if (metadata.sessionId != null && !metadata.sessionId.isBlank()) {
                        sessions.put(metadata.sessionId, metadata);
                    }
                } catch (Exception e) {
                    LOG.warn("[MiniMaxSessionIndex] Failed to read session row: " + e.getMessage());
                }
            }
            return true;
        } catch (Exception e) {
            LOG.warn("[MiniMaxSessionIndex] Failed to read " + database + ": " + e.getMessage());
            return false;
        }
    }

    private static String value(ResultSet row, String column, String... fallbackColumns) throws Exception {
        String result = null;
        try {
            result = row.getString(column);
        } catch (Exception ignored) {
            // Older runtimes only store record_json.
        }
        if (result == null) {
            for (String fallback : fallbackColumns) {
                try {
                    result = row.getString(fallback);
                    if (result != null) {
                        break;
                    }
                } catch (Exception ignored) {
                }
            }
        }
        if (result != null) {
            return result;
        }
        try {
            String raw = row.getString("record_json");
            if (raw != null && !raw.isBlank()) {
                JsonObject record = JsonParser.parseString(raw).getAsJsonObject();
                String camel = column.replace("_ms", "Ms");
                StringBuilder name = new StringBuilder();
                for (String part : camel.split("_")) {
                    if (part.isEmpty()) {
                        continue;
                    }
                    name.append(Character.toUpperCase(part.charAt(0))).append(part.substring(1));
                }
                var element = record.get(name.toString());
                if (element != null && element.isJsonPrimitive()) {
                    return element.getAsString();
                }
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private static long number(ResultSet row, String column, String... fallbackColumns) {
        try {
            return row.getLong(column);
        } catch (Exception ignored) {
        }
        try {
            String value = value(row, column, fallbackColumns);
            return value == null ? 0 : Long.parseLong(value);
        } catch (Exception e) {
            return 0;
        }
    }

    private static String firstNonBlank(String... values) {
        for (String value : values) {
            if (value != null && !value.isBlank()) {
                return value;
            }
        }
        return null;
    }
}
