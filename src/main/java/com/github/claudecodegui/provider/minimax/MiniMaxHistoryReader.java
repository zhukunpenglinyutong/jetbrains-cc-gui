package com.github.claudecodegui.provider.minimax;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.provider.common.HistoryPathMatcher;
import com.github.claudecodegui.provider.common.HistoryCancellation;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.diagnostic.Logger;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;

/**
 * Reads MiniMax Code (mcode) session history from its on-disk v2 layout.
 *
 * <p>Layouts:
 * <ul>
 *   <li>mcode 0.7.x "v2-final-dated-session": the dir name suffix
 *       {@code session_&lt;base64-of-sessionId&gt;} identifies the session and the dir holds
 *       {@code manifest.json} (sessionId + timestamps) plus {@code messages.jsonl}
 *       (canonical raw transcript). Workspace/title/visibility live in
 *       {@code v2/sqlite/runtime-state.sqlite}, not in the session directory.</li>
 *   <li>mcode 0.2.x legacy: {@code snapshot.json} (record + displayMessages) plus
 *       {@code display.jsonl} (event log fallback).</li>
 * </ul>
 *
 * <p>{@code snapshot.json} shape:
 * <pre>
 * {
 *   "record": {
 *     "sessionId": "mvs_...", "workspaceDir": "...", "title": "...",
 *     "createdAtMs": 1, "updatedAtMs": 2, "effectiveModel": "minimax/MiniMax-M3"
 *   },
 *   "displayMessages": [
 *     {"msg_id":"umsg_1","role":"user","msg_type":1,"msg_content":"...","timestamp":1},
 *     {"msg_id":"...","role":"assistant","msg_content":"...","thinking_content":"...",
 *      "tool_calls":[{"tool_name":"bash","tool_call_id":"...","tool_call_status":2,
 *                    "tool_call_args":"{...}","tool_call_result_data":"{...}"}]}
 *   ]
 * }
 * </pre>
 *
 * <p>Path matching is case-insensitive and normalizes {@code \} → {@code /} for Windows.
 */
public class MiniMaxHistoryReader {

    private static final Logger LOG = Logger.getInstance(MiniMaxHistoryReader.class);
    private static final int MAX_TITLE_CHARS = 80;
    private static final int MAX_TOOL_RESULT_CHARS = 20_000;

    private final Gson gson;
    private final Path sessionsRoot;
    private final MiniMaxSessionIndex sessionIndex;

    public MiniMaxHistoryReader() {
        this(defaultMiniMaxHome(), new Gson());
    }

    MiniMaxHistoryReader(Path minimaxHome, Gson gson) {
        this.sessionsRoot = minimaxHome.resolve(Paths.get("v2", "sessions"));
        this.gson = gson;
        this.sessionIndex = new MiniMaxSessionIndex(minimaxHome);
    }

    private static Path defaultMiniMaxHome() {
        return resolveMinimaxHome(
                System.getenv("MINIMAX_CODE_HOME"),
                System.getenv("MINIMAX_HOME"),
                System.getenv("MINIMAX_DATA_DIR"),
                NodeDetector.resolveHomeForFileOps());
    }

    /**
     * Pure home resolution for tests. Order mirrors where the mcode CLI looks:
     * plugin overrides first, then MINIMAX_DATA_DIR — the variable the
     * official Windows install shims export, which relocates the whole data
     * dir (config + v2/sessions) away from ~/.minimax — and the default last.
     * Ignoring it made every shim-launched session invisible to history.
     */
    static Path resolveMinimaxHome(String codeHome, String home, String dataDir, String defaultUserHome) {
        String override = firstNonBlank(codeHome, home, dataDir);
        if (override != null) {
            return Paths.get(override.trim());
        }
        return Paths.get(defaultUserHome, ".minimax");
    }

    public static class SessionInfo {
        public String sessionId;
        public String title;
        public int messageCount;
        public long lastTimestamp;
        public long firstTimestamp;
        public String cwd;
        public long fileSize;
        public String provider = "minimax";
        boolean newLayout;
    }

    public String getSessionsForProjectAsJson(String projectPath) {
        try {
            List<SessionInfo> sessions = listSessionsForProject(projectPath);
            Map<String, Object> result = new HashMap<>();
            result.put("success", true);
            result.put("sessions", sessions);
            result.put("sessionCount", sessions.size());
            result.put("provider", "minimax");
            int totalMessages = sessions.stream().mapToInt(s -> s.messageCount).sum();
            result.put("total", totalMessages);
            return gson.toJson(result);
        } catch (Exception e) {
            LOG.error("[MiniMaxHistoryReader] Failed to list sessions: " + e.getMessage(), e);
            Map<String, Object> error = new HashMap<>();
            error.put("success", false);
            error.put("error", "Failed to read MiniMax sessions: " + e.getMessage());
            return gson.toJson(error);
        }
    }

    public List<SessionInfo> listSessionsForProject(String projectPath) throws IOException {
        List<SessionInfo> all = listAllSessions();
        if (projectPath == null || projectPath.trim().isEmpty()) {
            return all;
        }
        List<SessionInfo> filtered = new ArrayList<>();
        for (SessionInfo session : all) {
            // New-layout sessions must have a visible database row. If no runtime
            // database exists, retain legacy snapshot-only behavior instead.
            if (session.cwd == null && session.newLayout) {
                continue;
            }
            if (session.cwd == null || pathsMatch(session.cwd, projectPath)) {
                filtered.add(session);
            }
        }
        filtered.sort(Comparator.comparingLong((SessionInfo s) -> s.lastTimestamp).reversed());
        return filtered;
    }

    public List<SessionInfo> listAllSessions() throws IOException {
        List<SessionInfo> sessions = new ArrayList<>();
        if (!Files.isDirectory(sessionsRoot)) {
            LOG.info("[MiniMaxHistoryReader] Sessions root missing: " + sessionsRoot);
            return sessions;
        }
        // v2/sessions/YYYY/MM/DD/<session-dir>
        try (DirectoryStream<Path> years = Files.newDirectoryStream(sessionsRoot)) {
            for (Path year : years) {
                if (!Files.isDirectory(year)) {
                    continue;
                }
                try (DirectoryStream<Path> months = Files.newDirectoryStream(year)) {
                    for (Path month : months) {
                        if (!Files.isDirectory(month)) {
                            continue;
                        }
                        try (DirectoryStream<Path> days = Files.newDirectoryStream(month)) {
                            for (Path day : days) {
                                if (!Files.isDirectory(day)) {
                                    continue;
                                }
                                collectSessionDirs(day, sessions);
                            }
                        }
                    }
                }
            }
        }
        sessions.sort(Comparator.comparingLong((SessionInfo s) -> s.lastTimestamp).reversed());
        Map<String, SessionInfo> unique = new LinkedHashMap<>();
        for (SessionInfo session : sessions) {
            unique.putIfAbsent(session.sessionId, session);
        }
        return new ArrayList<>(unique.values());
    }

    private void collectSessionDirs(Path dayDir, List<SessionInfo> out) {
        try (DirectoryStream<Path> sessionDirs = Files.newDirectoryStream(dayDir)) {
            for (Path sessionDir : sessionDirs) {
                if (!Files.isDirectory(sessionDir)) {
                    continue;
                }
                SessionInfo info = readSessionSummary(sessionDir);
                if (info != null) {
                    out.add(info);
                }
            }
        } catch (IOException e) {
            LOG.warn("[MiniMaxHistoryReader] Failed to scan " + dayDir + ": " + e.getMessage());
        }
    }

    private SessionInfo readSessionSummary(Path sessionDir) {
        try {
            Path snapshotPath = sessionDir.resolve("snapshot.json");
            Path manifestPath = sessionDir.resolve("manifest.json");
            boolean newLayout = !Files.isRegularFile(snapshotPath);
            JsonObject record;
            if (newLayout) {
                if (!Files.isRegularFile(manifestPath)) {
                    return null;
                }
                record = JsonParser.parseString(Files.readString(manifestPath, StandardCharsets.UTF_8))
                        .getAsJsonObject();
            } else {
                JsonObject snapshot = JsonParser.parseString(Files.readString(snapshotPath, StandardCharsets.UTF_8))
                        .getAsJsonObject();
                record = snapshot.has("record") && snapshot.get("record").isJsonObject()
                        ? snapshot.getAsJsonObject("record").deepCopy() : null;
                if (record != null && snapshot.has("displayMessages")) {
                    record.add("displayMessages", snapshot.get("displayMessages"));
                }
            }
            if (record == null) {
                return null;
            }
            String sessionId = text(record, "sessionId");
            if (sessionId == null || sessionId.isBlank()) {
                return null;
            }

            MiniMaxSessionIndex.Metadata metadata = sessionIndex.get(sessionId);
            // When the runtime index exists, its row is authoritative: a missing
            // row or an internal/hidden session must not leak into history.
            if (newLayout && sessionIndex.isAvailable()
                    && (metadata == null || !metadata.isUserVisible())) {
                return null;
            }
            if (metadata != null && !metadata.isUserVisible()) {
                return null;
            }

            SessionInfo info = new SessionInfo();
            info.sessionId = sessionId;
            info.newLayout = newLayout;
            info.cwd = metadata != null ? metadata.workspaceDir : text(record, "workspaceDir");
            String title = metadata != null ? metadata.title : text(record, "title");
            if (title == null || title.isBlank()) {
                title = newLayout ? MiniMaxTranscriptReader.read(sessionDir, () -> false).firstUserText()
                        : deriveTitleFromRecord(record);
            }
            info.title = truncate(title, MAX_TITLE_CHARS);
            info.firstTimestamp = metadata != null && metadata.createdAtMs > 0
                    ? metadata.createdAtMs : longVal(record, "createdAtMs", 0L);
            info.lastTimestamp = metadata != null && metadata.updatedAtMs > 0
                    ? metadata.updatedAtMs : longVal(record, "updatedAtMs", info.firstTimestamp);
            if (info.lastTimestamp <= 0) {
                try {
                    info.lastTimestamp = Files.getLastModifiedTime(
                            newLayout ? manifestPath : snapshotPath).toMillis();
                } catch (IOException ignored) {
                }
            }

            Path messagesPath = sessionDir.resolve("messages.jsonl");
            if (Files.isRegularFile(messagesPath)) {
                // messages.jsonl is canonical after migration; count only user/
                // assistant display messages, not tool results or control records.
                info.messageCount = MiniMaxTranscriptReader.read(sessionDir, () -> false).messageCount();
                info.fileSize = Files.size(messagesPath);
            } else {
                JsonArray displayMessages = record.has("displayMessages")
                        && record.get("displayMessages").isJsonArray()
                        ? record.getAsJsonArray("displayMessages") : null;
                info.messageCount = displayMessages != null ? displayMessages.size() : 0;
                info.fileSize = Files.size(snapshotPath);
                Path displayPath = sessionDir.resolve("display.jsonl");
                if (Files.isRegularFile(displayPath)) {
                    info.fileSize += Files.size(displayPath);
                }
            }
            return info;
        } catch (Exception e) {
            LOG.warn("[MiniMaxHistoryReader] Failed to read session summary " + sessionDir + ": " + e.getMessage());
            return null;
        }
    }

    private static String deriveTitleFromRecord(JsonObject record) {
        JsonArray messages = record.has("displayMessages")
                && record.get("displayMessages").isJsonArray()
                ? record.getAsJsonArray("displayMessages") : null;
        if (messages == null) {
            return "";
        }
        for (JsonElement el : messages) {
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject msg = el.getAsJsonObject();
            if ("user".equals(text(msg, "role"))) {
                String content = text(msg, "msg_content");
                if (content != null && !content.isBlank()) {
                    return content;
                }
            }
        }
        return "";
    }

    /**
     * Loads one session's messages as Claude-shaped JSON objects.
     */
    public List<JsonObject> getSessionMessages(String sessionId, String cwd) throws IOException {
        return getSessionMessagesInternal(sessionId, cwd, () -> false, false);
    }

    public List<JsonObject> getSessionMessages(String sessionId, String cwd,
                                               BooleanSupplier cancellation) throws IOException {
        return getSessionMessagesInternal(sessionId, cwd, cancellation, true);
    }

    private List<JsonObject> getSessionMessagesInternal(String sessionId, String cwd,
                                                         BooleanSupplier cancellation, boolean failMissing) throws IOException {
        HistoryCancellation.check(cancellation);
        SessionLookup lookup = lookupSessionDir(sessionId, cwd, cancellation);
        Path sessionDir = lookup.dir();
        MiniMaxSessionIndex.Metadata metadata = sessionIndex.get(sessionId == null ? null : sessionId.trim());
        if (metadata != null && !metadata.isUserVisible()) {
            return new ArrayList<>();
        }
        if (sessionDir != null && sessionIndex.isAvailable()
                && Files.isRegularFile(sessionDir.resolve("messages.jsonl"))
                && !canAccessMetadata(metadata, cwd)) {
            return new ArrayList<>();
        }
        if (sessionDir == null) {
            if (failMissing) {
                if (lookup.inconclusive()) {
                    // A snapshot being rewritten can hide its own session id; retry instead of retiring.
                    throw new IOException("MiniMax session snapshots are not readable yet: " + sessionId);
                }
                throw new com.github.claudecodegui.provider.common.SessionHistoryNotFoundException(sessionId, cwd);
            }

            return new ArrayList<>();
        }
        return readSessionDirectory(sessionDir, sessionId, cancellation, failMissing);
    }

    /** Reads one resolved session directory; strict reads never report an existing directory as missing. */
    List<JsonObject> readSessionDirectory(Path sessionDir, String sessionId, BooleanSupplier cancellation,
                                          boolean failMissing) throws IOException {
        // messages.jsonl is canonical in 0.7.x, including migrated sessions where
        // snapshot.json/display.jsonl are stale leftovers retained for cleanup.
        Path messagesPath = sessionDir.resolve("messages.jsonl");
        if (Files.isRegularFile(messagesPath)) {
            return buildMessages(MiniMaxTranscriptReader.read(sessionDir, cancellation).displayMessages(),
                    cancellation);
        }

        // Legacy preferred source: snapshot.json displayMessages.
        Path snapshotPath = sessionDir.resolve("snapshot.json");
        boolean snapshotReadable = false;
        if (Files.isRegularFile(snapshotPath)) {
            try {
                JsonObject snapshot = JsonParser
                        .parseString(Files.readString(snapshotPath, StandardCharsets.UTF_8))
                        .getAsJsonObject();
                snapshotReadable = true;
                if (snapshot.has("displayMessages")
                        && snapshot.get("displayMessages").isJsonArray()
                        && !snapshot.getAsJsonArray("displayMessages").isEmpty()) {
                    return buildMessages(snapshot.getAsJsonArray("displayMessages"), cancellation);
                }
            } catch (CancellationException e) {
                throw e;
            } catch (Exception e) {
                LOG.warn("[MiniMaxHistoryReader] Failed to parse snapshot.json, falling back to display.jsonl: "
                        + e.getMessage());
            }
        }

        // Fallback: replay display.jsonl events, deduplicating upserts by msg_id.
        Path displayPath = sessionDir.resolve("display.jsonl");
        if (Files.isRegularFile(displayPath)) {
            return parseDisplayJsonl(displayPath, cancellation);
        }
        boolean manifestReadable = isReadableManifest(sessionDir.resolve("manifest.json"));
        if (failMissing && !snapshotReadable && !manifestReadable) {
            // The session directory exists, so an unreadable transcript is retryable, never a retirement signal.
            throw new IOException("MiniMax session history is not readable yet: " + sessionId);
        }
        // A readable snapshot/manifest without messages is a valid empty session.
        return new ArrayList<>();
    }

    /** True when a manifest.json exists and parses into a JSON object. */
    private static boolean isReadableManifest(Path manifestPath) {
        if (!Files.isRegularFile(manifestPath)) {
            return false;
        }
        try {
            JsonParser.parseString(Files.readString(manifestPath, StandardCharsets.UTF_8));
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private Path resolveSessionDir(String sessionId, String cwd) throws IOException {
        return resolveSessionDir(sessionId, cwd, () -> false);
    }

    private Path resolveSessionDir(String sessionId, String cwd,
                                   BooleanSupplier cancellation) throws IOException {
        return lookupSessionDir(sessionId, cwd, cancellation).dir();
    }

    /** A session directory lookup that also reports whether an unreadable snapshot could hide the session. */
    private record SessionLookup(Path dir, boolean inconclusive) {
    }

    private SessionLookup lookupSessionDir(String sessionId, String cwd,
                                           BooleanSupplier cancellation) throws IOException {
        HistoryCancellation.check(cancellation);
        if (!isSafeSessionId(sessionId)) {
            return new SessionLookup(null, false);
        }
        String wanted = sessionId.trim();
        Path best = null;
        boolean inconclusive = false;
        if (!Files.isDirectory(sessionsRoot)) {
            return new SessionLookup(null, false);
        }
        // The runtime index records the dated relative directory directly.
        MiniMaxSessionIndex.Metadata metadata = sessionIndex.get(wanted);
        if (metadata != null) {
            if (cwd != null && !cwd.isBlank() && metadata.workspaceDir != null
                    && !pathsMatch(metadata.workspaceDir, cwd)) {
                return new SessionLookup(null, false);
            }
            if (metadata.historyRelativeDir != null && !metadata.historyRelativeDir.isBlank()) {
                Path resolved = sessionsRoot.resolve(metadata.historyRelativeDir).normalize();
                if (resolved.startsWith(sessionsRoot) && Files.isDirectory(resolved)) {
                    return new SessionLookup(resolved, false);
                }
            }
        }
        // Fast path: 0.7.x dir names embed the session id as base64url.
        // Prefer the database workspace when duplicate directories exist.
        Path dated = findSessionDirByName(wanted, cwd, cancellation, metadata);
        if (dated != null) {
            return new SessionLookup(dated, false);
        }
        // Session dirs are dated mcode-internal names; match by the sessionId
        // inside snapshot.json instead of guessing the dir naming scheme.
        try (DirectoryStream<Path> years = Files.newDirectoryStream(sessionsRoot)) {
            for (Path year : years) {
                HistoryCancellation.check(cancellation);
                if (!Files.isDirectory(year)) {
                    continue;
                }
                try (DirectoryStream<Path> months = Files.newDirectoryStream(year)) {
                    for (Path month : months) {
                        HistoryCancellation.check(cancellation);
                        if (!Files.isDirectory(month)) {
                            continue;
                        }
                        try (DirectoryStream<Path> days = Files.newDirectoryStream(month)) {
                            for (Path day : days) {
                                HistoryCancellation.check(cancellation);
                                if (!Files.isDirectory(day)) {
                                    continue;
                                }
                                try (DirectoryStream<Path> sessionDirs = Files.newDirectoryStream(day)) {
                                    for (Path sessionDir : sessionDirs) {
                                        HistoryCancellation.check(cancellation);
                                        if (!Files.isDirectory(sessionDir)) {
                                            continue;
                                        }
                                        // Read snapshot.json once per dir — the record
                                        // carries both the id and the workspace.
                                        JsonObject record = readSessionRecord(sessionDir, cancellation);
                                        if (record == null) {
                                            inconclusive |= mayHideSession(sessionDir, wanted);
                                            continue;
                                        }
                                        if (!wanted.equals(text(record, "sessionId"))) {
                                            continue;
                                        }
                                        // Prefer a session whose workspace matches cwd.
                                        if (cwd != null && !cwd.isBlank()) {
                                            String ws = text(record, "workspaceDir");
                                            if (ws != null && pathsMatch(ws, cwd)) {
                                                return new SessionLookup(sessionDir, false);
                                            }
                                            if (ws != null) {
                                                continue;
                                            }
                                        }
                                        if (best == null) {
                                            best = sessionDir;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        return new SessionLookup(best, best == null && inconclusive);
    }

    /**
     * Locates a 0.7.x session directory by decoding the base64 suffix of
     * {@code …-session_<base64(sessionId)>} dir names; null when no dir name
     * decodes to the wanted id (legacy layouts fall back to the snapshot scan).
     */
    private Path findSessionDirByName(String wantedSessionId, String cwd, BooleanSupplier cancellation,
                                      MiniMaxSessionIndex.Metadata metadata) throws IOException {
        Path best = null;
        try (DirectoryStream<Path> years = Files.newDirectoryStream(sessionsRoot)) {
            for (Path year : years) {
                HistoryCancellation.check(cancellation);
                if (!Files.isDirectory(year)) {
                    continue;
                }
                try (DirectoryStream<Path> months = Files.newDirectoryStream(year)) {
                    for (Path month : months) {
                        HistoryCancellation.check(cancellation);
                        if (!Files.isDirectory(month)) {
                            continue;
                        }
                        try (DirectoryStream<Path> days = Files.newDirectoryStream(month)) {
                            for (Path day : days) {
                                HistoryCancellation.check(cancellation);
                                if (!Files.isDirectory(day)) {
                                    continue;
                                }
                                try (DirectoryStream<Path> sessionDirs = Files.newDirectoryStream(day)) {
                                    for (Path sessionDir : sessionDirs) {
                                        HistoryCancellation.check(cancellation);
                                        if (!wantedSessionId.equals(decodeSessionId(sessionDir))) {
                                            continue;
                                        }
                                        if (best == null || lastModified(sessionDir) > lastModified(best)) {
                                            best = sessionDir;
                                        }
                                        String workspace = metadata != null ? metadata.workspaceDir
                                                : text(readSessionRecord(sessionDir, cancellation), "workspaceDir");
                                        if (cwd != null && !cwd.isBlank() && workspace != null
                                                && pathsMatch(workspace, cwd)) {
                                            return sessionDir;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        return best;
    }

    private static long lastModified(Path sessionDir) {
        Path marker = Files.isRegularFile(sessionDir.resolve("messages.jsonl"))
                ? sessionDir.resolve("messages.jsonl")
                : sessionDir.resolve(Files.isRegularFile(sessionDir.resolve("manifest.json"))
                        ? "manifest.json" : "snapshot.json");
        try {
            return Files.getLastModifiedTime(marker).toMillis();
        } catch (IOException e) {
            return 0;
        }
    }

    /** Decodes the base64-encoded session id embedded in a dated session dir name. */
    static String decodeSessionId(Path sessionDir) {
        String name = sessionDir.getFileName().toString();
        int idx = name.indexOf("session_");
        if (idx < 0) {
            return null;
        }
        String encoded = name.substring(idx + "session_".length());
        try {
            int padding = (4 - encoded.length() % 4) % 4;
            return new String(Base64.getUrlDecoder().decode(encoded + "=".repeat(padding)),
                    StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    /**
     * True when a directory that could not be identified might still be the wanted session: its
     * snapshot is mid-rewrite but names the session, or a transcript exists before any snapshot.
     */
    private static boolean mayHideSession(Path sessionDir, String wantedSessionId) {
        Path snapshotPath = sessionDir.resolve("snapshot.json");
        if (!Files.isRegularFile(snapshotPath)) {
            return Files.isRegularFile(sessionDir.resolve("display.jsonl"));
        }
        try {
            String text = Files.readString(snapshotPath, StandardCharsets.UTF_8);
            try {
                JsonParser.parseString(text).getAsJsonObject();
                return false;
            } catch (Exception unparseable) {
                return text.contains(wantedSessionId);
            }
        } catch (IOException unreadable) {
            return true;
        }
    }

    /**
     * Reads the {@code record} object from a session's snapshot.json, or null
     * when the snapshot is missing or malformed.
     */
    private static JsonObject readSessionRecord(Path sessionDir) {
        return readSessionRecord(sessionDir, () -> false);
    }

    private static JsonObject readSessionRecord(
            Path sessionDir,
            BooleanSupplier cancellation
    ) {
        try {
            HistoryCancellation.check(cancellation);
            Path snapshotPath = sessionDir.resolve("snapshot.json");
            if (!Files.isRegularFile(snapshotPath)) {
                return null;
            }
            JsonObject snapshot = JsonParser
                    .parseString(Files.readString(snapshotPath, StandardCharsets.UTF_8))
                    .getAsJsonObject();
            return snapshot.has("record") && snapshot.get("record").isJsonObject()
                    ? snapshot.getAsJsonObject("record") : null;
        } catch (CancellationException e) {
            throw e;
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Converts mcode displayMessages into Claude-shaped messages:
     * user text, assistant thinking / text, tool_use, and tool_result.
     *
     * <p>Also maps the last assistant {@code usage} object from the on-disk
     * snapshot into the generated assistant message's top-level {@code usage}
     * field so the context-usage status bar can read it. The 0.7.x transcript
     * reader normalizes camelCase usage keys before reaching this pipeline.</p>
     */
    private static List<JsonObject> buildMessages(JsonArray displayMessages) {
        return buildMessages(displayMessages, () -> false);
    }

    private static List<JsonObject> buildMessages(
            JsonArray displayMessages,
            BooleanSupplier cancellation
    ) {
        // Find the last assistant displayMessage that carries a non-empty usage object.
        JsonObject targetUsage = null;
        int targetAssistantIndex = -1;
        for (int i = 0; i < displayMessages.size(); i++) {
            HistoryCancellation.check(cancellation);
            JsonElement el = displayMessages.get(i);
            if (!el.isJsonObject()) {
                // One malformed entry must not fail the whole snapshot (which
                // would fall back to display.jsonl) — skip it, like the loop below.
                continue;
            }
            JsonObject msg = el.getAsJsonObject();
            if ("assistant".equals(text(msg, "role")) && msg.has("usage") && msg.get("usage").isJsonObject()) {
                targetUsage = msg.getAsJsonObject("usage");
                targetAssistantIndex = i;
            }
        }

        List<JsonObject> messages = new ArrayList<>();
        int counter = 0;
        int pendingTargetAssistantLastIdx = -1;
        for (int i = 0; i < displayMessages.size(); i++) {
            HistoryCancellation.check(cancellation);
            JsonElement el = displayMessages.get(i);
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject msg = el.getAsJsonObject();
            String role = text(msg, "role");

            // If the previous displayMessage was the target assistant and the current
            // one is not an assistant, attach the mapped usage to the last assistant
            // message that belongs to that original assistant.
            if (pendingTargetAssistantLastIdx >= 0 && !"assistant".equals(role)) {
                attachMappedUsage(messages.get(pendingTargetAssistantLastIdx), targetUsage);
                pendingTargetAssistantLastIdx = -1;
            }

            if ("user".equals(role)) {
                String content = text(msg, "msg_content");
                if (content == null || content.isBlank()) {
                    continue;
                }
                counter++;
                messages.add(buildUserTextMessage(content, "minimax-user-" + counter));
            } else if ("assistant".equals(role)) {
                String thinking = text(msg, "thinking_content");
                if (thinking != null && !thinking.isBlank()) {
                    counter++;
                    messages.add(buildAssistantThinkingMessage(thinking, "minimax-think-" + counter));
                    if (i == targetAssistantIndex) {
                        pendingTargetAssistantLastIdx = messages.size() - 1;
                    }
                }
                String content = text(msg, "msg_content");
                if (content != null && !content.isBlank()) {
                    counter++;
                    messages.add(buildAssistantTextMessage(content, "minimax-text-" + counter));
                    if (i == targetAssistantIndex) {
                        pendingTargetAssistantLastIdx = messages.size() - 1;
                    }
                }
                if (msg.has("tool_calls") && msg.get("tool_calls").isJsonArray()) {
                    for (JsonElement callEl : msg.getAsJsonArray("tool_calls")) {
                        if (!callEl.isJsonObject()) {
                            continue;
                        }
                        JsonObject call = callEl.getAsJsonObject();
                        String callId = firstNonBlank(text(call, "tool_call_id"),
                                text(call, "toolCallId"));
                        if (callId == null || callId.isBlank()) {
                            callId = "minimax-tool-" + (++counter);
                        }
                        String name = firstNonBlank(text(call, "tool_name"), text(call, "toolName"));
                        if (name == null || name.isBlank()) {
                            name = "tool";
                        }
                        JsonObject input = parseJsonObject(text(call, "tool_call_args"));
                        messages.add(buildToolUseMessage(callId, name, input));
                        if (i == targetAssistantIndex) {
                            pendingTargetAssistantLastIdx = messages.size() - 1;
                        }

                        String resultData = firstNonBlank(text(call, "tool_call_result_data"),
                                text(call, "toolCallResultData"));
                        String resultText = extractToolResultText(resultData);
                        boolean resultError = isErrorResult(resultData);
                        if (resultData != null) {
                            messages.add(buildToolResultMessage(
                                    callId, truncate(resultText, MAX_TOOL_RESULT_CHARS), resultError));
                        }
                    }
                }
            }
        }

        // If the last displayMessage was the target assistant, attach usage now.
        if (pendingTargetAssistantLastIdx >= 0) {
            attachMappedUsage(messages.get(pendingTargetAssistantLastIdx), targetUsage);
        }

        return messages;
    }

    private static void attachMappedUsage(JsonObject target, JsonObject usage) {
        if (target == null || usage == null) {
            return;
        }
        JsonObject mapped = new JsonObject();
        if (usage.has("input_tokens") && usage.get("input_tokens").isJsonPrimitive()
                && usage.get("input_tokens").getAsInt() > 0) {
            mapped.addProperty("input_tokens", usage.get("input_tokens").getAsInt());
        }
        if (usage.has("output_tokens") && usage.get("output_tokens").isJsonPrimitive()
                && usage.get("output_tokens").getAsInt() > 0) {
            mapped.addProperty("output_tokens", usage.get("output_tokens").getAsInt());
        }
        if (usage.has("total_tokens") && usage.get("total_tokens").isJsonPrimitive()
                && usage.get("total_tokens").getAsInt() > 0) {
            mapped.addProperty("total_tokens", usage.get("total_tokens").getAsInt());
        }
        if (usage.has("cache_read") && usage.get("cache_read").isJsonPrimitive()
                && usage.get("cache_read").getAsInt() > 0) {
            mapped.addProperty("cache_read_input_tokens", usage.get("cache_read").getAsInt());
        }
        if (usage.has("cache_read_input_tokens") && usage.get("cache_read_input_tokens").isJsonPrimitive()
                && usage.get("cache_read_input_tokens").getAsInt() > 0) {
            mapped.addProperty("cache_read_input_tokens", usage.get("cache_read_input_tokens").getAsInt());
        }
        if (usage.has("cache_creation_input_tokens") && usage.get("cache_creation_input_tokens").isJsonPrimitive()
                && usage.get("cache_creation_input_tokens").getAsInt() > 0) {
            mapped.addProperty("cache_creation_input_tokens", usage.get("cache_creation_input_tokens").getAsInt());
        }
        if (usage.has("model_context_window") && usage.get("model_context_window").isJsonPrimitive()
                && usage.get("model_context_window").getAsInt() > 0) {
            mapped.addProperty("model_context_window", usage.get("model_context_window").getAsInt());
        }
        if (usage.has("context_window") && usage.get("context_window").isJsonPrimitive()
                && usage.get("context_window").getAsInt() > 0) {
            mapped.addProperty("model_context_window", usage.get("context_window").getAsInt());
        }
        target.add("usage", mapped);
    }

    /**
     * Fallback parser for display.jsonl: keeps the latest display_upserted
     * event per msg_id (upserts may re-emit updated tool results).
     */
    private List<JsonObject> parseDisplayJsonl(Path displayPath) throws IOException {
        return parseDisplayJsonl(displayPath, () -> false);
    }

    private List<JsonObject> parseDisplayJsonl(
            Path displayPath,
            BooleanSupplier cancellation
    ) throws IOException {
        // LinkedHashMap: the stable timestamp sort below keeps first-seen
        // (file) order for messages sharing a timestamp.
        Map<String, JsonObject> latestById = new LinkedHashMap<>();
        Map<String, Long> seqById = new HashMap<>();
        try (java.io.BufferedReader reader = Files.newBufferedReader(displayPath, StandardCharsets.UTF_8)) {
            String rawLine;
            while ((rawLine = reader.readLine()) != null) {
                HistoryCancellation.check(cancellation);
                String line = rawLine.trim();
                if (line.isEmpty()) {
                    continue;
                }
                JsonObject obj;
                try {
                    obj = JsonParser.parseString(line).getAsJsonObject();
                } catch (Exception e) {
                    continue;
                }
                if (!"message.display_upserted".equals(text(obj, "kind"))) {
                    continue;
                }
                String msgId = text(obj, "msgId");
                if (msgId == null || msgId.isBlank()) {
                    continue;
                }
                long seq = longVal(obj, "seq", -1L);
                Long prev = seqById.get(msgId);
                if (prev == null || seq >= prev) {
                    seqById.put(msgId, seq);
                    JsonObject message = obj.has("message") && obj.get("message").isJsonObject()
                            ? obj.getAsJsonObject("message") : null;
                    if (message != null) {
                        latestById.put(msgId, message);
                    }
                }
            }
        }
        JsonArray ordered = new JsonArray();
        latestById.entrySet().stream()
                .sorted(Map.Entry.comparingByValue(
                        Comparator.comparingLong((JsonObject m) -> longVal(m, "timestamp", 0L))))
                .forEach(entry -> ordered.add(entry.getValue()));
        return buildMessages(ordered, cancellation);
    }

    private boolean canAccessMetadata(MiniMaxSessionIndex.Metadata metadata, String cwd) {
        if (!sessionIndex.isAvailable()) {
            return true;
        }
        if (metadata == null) {
            return false;
        }
        if (cwd == null || cwd.isBlank()) {
            return true;
        }
        return metadata.workspaceDir != null && pathsMatch(metadata.workspaceDir, cwd);
    }

    public boolean deleteSession(String sessionId, String projectPath) throws IOException {
        MiniMaxSessionIndex.Metadata metadata = sessionIndex.get(sessionId == null ? null : sessionId.trim());
        if (sessionIndex.isAvailable() && !canAccessMetadata(metadata, projectPath)) {
            return false;
        }
        if (metadata != null) {
            if (!metadata.isUserVisible()) {
                return false;
            }
            if (projectPath != null && !projectPath.isBlank() && metadata.workspaceDir != null
                    && !pathsMatch(metadata.workspaceDir, projectPath)) {
                return false;
            }
        }
        Path sessionDir = resolveSessionDir(sessionId, projectPath);
        if (sessionDir == null) {
            return false;
        }
        deleteRecursively(sessionDir);
        Path parent = sessionDir.getParent();
        pruneEmptyDirs(parent, 3);
        return true;
    }

    private static void pruneEmptyDirs(Path dir, int depth) {
        if (dir == null || depth <= 0) {
            return;
        }
        try {
            try (DirectoryStream<Path> stream = Files.newDirectoryStream(dir)) {
                if (stream.iterator().hasNext()) {
                    return;
                }
            }
            Files.deleteIfExists(dir);
            pruneEmptyDirs(dir.getParent(), depth - 1);
        } catch (IOException ignored) {
        }
    }

    private static void deleteRecursively(Path root) throws IOException {
        // NOFOLLOW_LINKS: a (crafted) symlink inside a session dir must be
        // deleted as a link, never recursed into — otherwise the contents of
        // the directory it points at would be wiped along with the session.
        if (root == null || !Files.exists(root, LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        if (Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) {
            try (DirectoryStream<Path> stream = Files.newDirectoryStream(root)) {
                for (Path child : stream) {
                    deleteRecursively(child);
                }
            }
        }
        Files.deleteIfExists(root);
    }

    // ------------------------------------------------------------------
    // Message builders (Claude-shaped, same as KimiHistoryReader)
    // ------------------------------------------------------------------

    private static JsonObject buildUserTextMessage(String text, String uuid) {
        JsonObject root = new JsonObject();
        root.addProperty("type", "user");
        root.addProperty("uuid", uuid);
        JsonObject message = new JsonObject();
        message.addProperty("role", "user");
        JsonArray content = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", "text");
        block.addProperty("text", text);
        content.add(block);
        message.add("content", content);
        root.add("message", message);
        return root;
    }

    private static JsonObject buildAssistantTextMessage(String text, String uuid) {
        JsonObject root = new JsonObject();
        root.addProperty("type", "assistant");
        root.addProperty("uuid", uuid);
        JsonObject message = new JsonObject();
        message.addProperty("role", "assistant");
        JsonArray content = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", "text");
        block.addProperty("text", text);
        content.add(block);
        message.add("content", content);
        root.add("message", message);
        return root;
    }

    private static JsonObject buildAssistantThinkingMessage(String text, String uuid) {
        JsonObject root = new JsonObject();
        root.addProperty("type", "assistant");
        root.addProperty("uuid", uuid);
        JsonObject message = new JsonObject();
        message.addProperty("role", "assistant");
        JsonArray content = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", "thinking");
        block.addProperty("thinking", text);
        content.add(block);
        message.add("content", content);
        root.add("message", message);
        return root;
    }

    private static JsonObject buildToolUseMessage(String id, String name, JsonObject input) {
        JsonObject root = new JsonObject();
        root.addProperty("type", "assistant");
        JsonObject message = new JsonObject();
        message.addProperty("role", "assistant");
        JsonArray content = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", "tool_use");
        block.addProperty("id", id);
        block.addProperty("name", name);
        block.add("input", input != null ? input : new JsonObject());
        content.add(block);
        message.add("content", content);
        root.add("message", message);
        return root;
    }

    private static JsonObject buildToolResultMessage(String toolUseId, String contentText, boolean isError) {
        JsonObject root = new JsonObject();
        root.addProperty("type", "user");
        JsonObject message = new JsonObject();
        message.addProperty("role", "user");
        JsonArray content = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", "tool_result");
        block.addProperty("tool_use_id", toolUseId);
        block.addProperty("is_error", isError);
        block.addProperty("content", contentText != null ? contentText : "");
        content.add(block);
        message.add("content", content);
        root.add("message", message);
        return root;
    }

    // ------------------------------------------------------------------
    // Small helpers
    // ------------------------------------------------------------------

    /**
     * mcode tool results are JSON strings like
     * {@code {"content":[{"type":"text","text":"..."}]}}.
     */
    private static String extractToolResultText(String resultData) {
        if (resultData == null || resultData.isBlank()) {
            return "";
        }
        JsonObject obj = parseJsonObject(resultData);
        if (obj == null) {
            return resultData;
        }
        if (obj.has("content") && obj.get("content").isJsonArray()) {
            StringBuilder sb = new StringBuilder();
            for (JsonElement el : obj.getAsJsonArray("content")) {
                if (el.isJsonPrimitive()) {
                    if (sb.length() > 0) {
                        sb.append('\n');
                    }
                    sb.append(el.getAsString());
                    continue;
                }
                if (!el.isJsonObject()) {
                    continue;
                }
                String t = text(el.getAsJsonObject(), "text");
                if (t != null && !t.isEmpty()) {
                    if (sb.length() > 0) {
                        sb.append('\n');
                    }
                    sb.append(t);
                }
            }
            if (sb.length() > 0) {
                return sb.toString();
            }
        }
        if (obj.has("error") && !obj.get("error").isJsonNull()) {
            JsonElement err = obj.get("error");
            return err.isJsonPrimitive() ? err.getAsString() : err.toString();
        }
        return obj.toString();
    }

    /**
     * Structured error check: only a non-null top-level {@code "error"} field
     * marks the result as failed. A raw substring match would false-positive
     * on tool output that merely quotes JSON containing the word "error".
     */
    private static boolean isErrorResult(String resultData) {
        JsonObject obj = parseJsonObject(resultData);
        return obj != null && obj.has("error") && !obj.get("error").isJsonNull();
    }

    private static JsonObject parseJsonObject(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            JsonElement el = JsonParser.parseString(raw);
            return el.isJsonObject() ? el.getAsJsonObject() : null;
        } catch (Exception e) {
            return null;
        }
    }

    static String normalizePath(String path) {
        return HistoryPathMatcher.normalize(path);
    }

    static boolean pathsMatch(String sessionCwd, String projectPath) {
        return HistoryPathMatcher.matches(sessionCwd, projectPath);
    }

    static boolean isSafeSessionId(String sessionId) {
        if (sessionId == null || sessionId.trim().isEmpty()) {
            return false;
        }
        String trimmed = sessionId.trim();
        if (trimmed.equals(".") || trimmed.contains("..")
                || trimmed.contains("/") || trimmed.contains("\\")) {
            return false;
        }
        return trimmed.matches("^[A-Za-z0-9._-]+$");
    }

    private static String text(JsonObject obj, String key) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) {
            return null;
        }
        JsonElement el = obj.get(key);
        return el.isJsonPrimitive() ? el.getAsString() : null;
    }

    private static long longVal(JsonObject obj, String key, long fallback) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull()) {
            return fallback;
        }
        try {
            return obj.get(key).getAsLong();
        } catch (Exception e) {
            return fallback;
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

    private static String truncate(String value, int maxChars) {
        if (value == null) {
            return "";
        }
        return value.length() <= maxChars ? value : value.substring(0, maxChars) + "…";
    }
}
