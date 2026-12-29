package com.github.claudecodegui.provider.kimi;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.provider.common.HistoryCancellation;
import com.github.claudecodegui.provider.common.HistoryPathMatcher;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.diagnostic.Logger;

import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;

import static com.github.claudecodegui.provider.kimi.KimiWireParser.firstNonBlank;
import static com.github.claudecodegui.provider.kimi.KimiWireParser.text;
import static com.github.claudecodegui.provider.kimi.KimiWireParser.truncate;

/**
 * Reads Kimi Code CLI session history from {@code ~/.kimi-code/sessions/}.
 *
 * <p>Layout (docs + observed on disk):
 * <pre>
 *   ~/.kimi-code/
 *     session_index.jsonl
 *     sessions/&lt;workDirKey&gt;/&lt;sessionId&gt;/
 *       state.json
 *       agents/main/wire.jsonl
 * </pre>
 *
 * <p>{@code state.json} holds title / workDir / timestamps.
 * {@code wire.jsonl} is an event stream; we reconstruct chat from:
 * <ul>
 *   <li>{@code context.append_message} (user prompts)</li>
 *   <li>{@code context.append_loop_event} with {@code content.part}, {@code tool.call}, {@code tool.result}</li>
 * </ul>
 *
 * <p>Path matching is case-insensitive and normalizes {@code \} → {@code /} for Windows.
 */
public class KimiHistoryReader {

    private static final Logger LOG = Logger.getInstance(KimiHistoryReader.class);
    private static final int MAX_TITLE_CHARS = 80;

    private final Gson gson;
    private final Path kimiHome;
    private final Path sessionsRoot;

    public KimiHistoryReader() {
        this(defaultKimiHome(), new Gson());
    }

    KimiHistoryReader(Path kimiHome, Gson gson) {
        this.kimiHome = kimiHome;
        this.sessionsRoot = kimiHome.resolve("sessions");
        this.gson = gson;
    }

    private static Path defaultKimiHome() {
        String home = NodeDetector.resolveHomeForFileOps();
        String override = firstNonBlank(
                System.getenv("KIMI_CODE_HOME"),
                System.getenv("KIMI_HOME")
        );
        if (override != null) {
            return Paths.get(override.trim());
        }
        // Current official home; keep legacy fallback if only that exists.
        Path modern = Paths.get(home, ".kimi-code");
        Path legacy = Paths.get(home, ".kimi");
        if (Files.isDirectory(modern)) {
            return modern;
        }
        if (Files.isDirectory(legacy)) {
            return legacy;
        }
        return modern;
    }

    public static class SessionInfo {
        public String sessionId;
        public String title;
        public int messageCount;
        public long lastTimestamp;
        public long firstTimestamp;
        public String cwd;
        public long fileSize;
        public String provider = "kimi";
    }

    public String getSessionsForProjectAsJson(String projectPath) {
        try {
            List<SessionInfo> sessions = listSessionsForProject(projectPath);
            Map<String, Object> result = new HashMap<>();
            result.put("success", true);
            result.put("sessions", sessions);
            result.put("sessionCount", sessions.size());
            result.put("provider", "kimi");
            int totalMessages = sessions.stream().mapToInt(s -> s.messageCount).sum();
            result.put("total", totalMessages);
            return gson.toJson(result);
        } catch (Exception e) {
            LOG.error("[KimiHistoryReader] Failed to list sessions: " + e.getMessage(), e);
            Map<String, Object> error = new HashMap<>();
            error.put("success", false);
            error.put("error", "Failed to read Kimi sessions: " + e.getMessage());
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
            if (session.cwd != null && pathsMatch(session.cwd, projectPath)) {
                filtered.add(session);
            }
        }
        filtered.sort(Comparator.comparingLong((SessionInfo s) -> s.lastTimestamp).reversed());
        return filtered;
    }

    public List<SessionInfo> listAllSessions() throws IOException {
        List<SessionInfo> sessions = new ArrayList<>();
        if (!Files.isDirectory(sessionsRoot)) {
            LOG.info("[KimiHistoryReader] Sessions root missing: " + sessionsRoot);
            return sessions;
        }
        try (DirectoryStream<Path> workDirs = Files.newDirectoryStream(sessionsRoot)) {
            for (Path workDir : workDirs) {
                if (!Files.isDirectory(workDir) || workDir.getFileName().toString().startsWith(".")) {
                    continue;
                }
                try (DirectoryStream<Path> sessionDirs = Files.newDirectoryStream(workDir)) {
                    for (Path sessionDir : sessionDirs) {
                        if (!Files.isDirectory(sessionDir)) {
                            continue;
                        }
                        SessionInfo info = readSessionSummary(sessionDir);
                        if (info != null) {
                            sessions.add(info);
                        }
                    }
                }
            }
        }
        sessions.sort(Comparator.comparingLong((SessionInfo s) -> s.lastTimestamp).reversed());
        return sessions;
    }

    private SessionInfo readSessionSummary(Path sessionDir) {
        try {
            Path statePath = sessionDir.resolve("state.json");
            if (!Files.isRegularFile(statePath)) {
                return null;
            }
            JsonObject state = JsonParser.parseString(Files.readString(statePath, StandardCharsets.UTF_8))
                    .getAsJsonObject();

            String sessionId = sessionDir.getFileName().toString();
            if (!isSafeSessionId(sessionId)) {
                return null;
            }

            SessionInfo info = new SessionInfo();
            info.sessionId = sessionId;
            info.cwd = text(state, "workDir");
            info.provider = "kimi";
            info.title = text(state, "title");
            if (info.title == null || info.title.isBlank()) {
                info.title = text(state, "lastPrompt");
            }
            if (info.title == null || info.title.isBlank()) {
                info.title = "Kimi session " + shortId(sessionId);
            } else {
                info.title = truncate(info.title, MAX_TITLE_CHARS);
            }

            info.firstTimestamp = parseIsoMillis(text(state, "createdAt"));
            info.lastTimestamp = parseIsoMillis(text(state, "updatedAt"));
            Path wire = sessionDir.resolve("agents").resolve("main").resolve("wire.jsonl");
            long wireMtime = fileMtime(wire);
            long stateMtime = fileMtime(statePath);
            if (info.lastTimestamp <= 0) {
                info.lastTimestamp = wireMtime > 0 ? wireMtime : stateMtime;
            }
            if (info.firstTimestamp <= 0) {
                info.firstTimestamp = info.lastTimestamp;
            }
            info.fileSize = Files.isRegularFile(wire) ? Files.size(wire) : Files.size(statePath);
            info.messageCount = countRenderableMessages(wire);
            return info;
        } catch (Exception e) {
            LOG.debug("[KimiHistoryReader] Failed to read " + sessionDir + ": " + e.getMessage());
            return null;
        }
    }

    private int countRenderableMessages(Path wire) {
        if (wire == null || !Files.isRegularFile(wire)) {
            return 0;
        }
        int count = 0;
        try (BufferedReader reader = Files.newBufferedReader(wire, StandardCharsets.UTF_8)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (KimiWireParser.countsForSummary(line)) {
                    count++;
                }
            }
        } catch (IOException e) {
            return 0;
        }
        return count;
    }

    public List<JsonObject> getSessionMessages(String sessionId, String cwd) throws IOException {
        return getSessionMessages(sessionId, cwd, () -> false);
    }

    public List<JsonObject> getSessionMessages(String sessionId, String cwd,
                                               BooleanSupplier cancellation) throws IOException {
        HistoryCancellation.check(cancellation);
        Path sessionDir = resolveSessionDir(sessionId, cwd, cancellation);
        if (sessionDir == null) {
            LOG.warn("[KimiHistoryReader] Session dir not found for id=" + sessionId + " cwd=" + cwd);
            return List.of();
        }
        Path wire = sessionDir.resolve("agents").resolve("main").resolve("wire.jsonl");
        if (!Files.isRegularFile(wire)) {
            return List.of();
        }
        return parseWireToMessages(wire, cancellation);
    }

    public boolean deleteSession(String sessionId, String projectPath) throws IOException {
        if (!isSafeSessionId(sessionId)) {
            LOG.warn("[KimiHistoryReader] Refusing to delete session with invalid id: " + sessionId);
            return false;
        }
        Path sessionDir = resolveSessionDir(sessionId, projectPath);
        if (sessionDir == null || !Files.isDirectory(sessionDir)) {
            return false;
        }
        deleteRecursively(sessionDir);
        Path parent = sessionDir.getParent();
        if (parent != null && Files.isDirectory(parent)) {
            try (DirectoryStream<Path> stream = Files.newDirectoryStream(parent)) {
                if (!stream.iterator().hasNext()) {
                    Files.deleteIfExists(parent);
                }
            } catch (Exception ignored) {
            }
        }
        return true;
    }

    private Path resolveSessionDir(String sessionId, String cwd) throws IOException {
        return resolveSessionDir(sessionId, cwd, () -> false);
    }

    private Path resolveSessionDir(String sessionId, String cwd,
                                   BooleanSupplier cancellation) throws IOException {
        HistoryCancellation.check(cancellation);
        if (!isSafeSessionId(sessionId)) {
            return null;
        }
        String id = sessionId.trim();
        Path fallback = null;
        if (!Files.isDirectory(sessionsRoot)) {
            return null;
        }
        try (DirectoryStream<Path> workDirs = Files.newDirectoryStream(sessionsRoot)) {
            for (Path workDir : workDirs) {
                HistoryCancellation.check(cancellation);
                if (!Files.isDirectory(workDir)) {
                    continue;
                }
                Path candidate = workDir.resolve(id);
                if (!Files.isDirectory(candidate)) {
                    continue;
                }
                if (cwd != null && !cwd.trim().isEmpty()) {
                    Path statePath = candidate.resolve("state.json");
                    if (Files.isRegularFile(statePath)) {
                        try {
                            HistoryCancellation.check(cancellation);
                            JsonObject state = JsonParser.parseString(
                                    Files.readString(statePath, StandardCharsets.UTF_8)).getAsJsonObject();
                            String workDirPath = text(state, "workDir");
                            if (workDirPath != null && pathsMatch(workDirPath, cwd)) {
                                return candidate;
                            }
                        } catch (CancellationException e) {
                            throw e;
                        } catch (Exception ignored) {
                        }
                    }
                }
                if (fallback == null) {
                    fallback = candidate;
                }
            }
        }
        return fallback;
    }

    List<JsonObject> parseWireToMessages(Path wire) throws IOException {
        return parseWireToMessages(wire, () -> false);
    }

    private List<JsonObject> parseWireToMessages(Path wire,
                                                 BooleanSupplier cancellation) throws IOException {
        KimiWireParser parser = new KimiWireParser();
        try (BufferedReader reader = Files.newBufferedReader(wire, StandardCharsets.UTF_8)) {
            String line;
            while ((line = reader.readLine()) != null) {
                HistoryCancellation.check(cancellation);
                parser.append(line);
            }
        }
        return parser.messages();
    }

    private static void deleteRecursively(Path root) throws IOException {
        if (root == null || !Files.exists(root)) {
            return;
        }
        if (Files.isDirectory(root)) {
            try (DirectoryStream<Path> stream = Files.newDirectoryStream(root)) {
                for (Path child : stream) {
                    deleteRecursively(child);
                }
            }
        }
        Files.deleteIfExists(root);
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
        String id = sessionId.trim();
        if (id.contains("/") || id.contains("\\") || id.contains("..")) {
            return false;
        }
        // session_uuid or bare uuid
        return id.matches("^[A-Za-z0-9._-]+$");
    }

    private static long parseIsoMillis(String iso) {
        if (iso == null || iso.isBlank()) {
            return 0L;
        }
        try {
            return Instant.parse(iso).toEpochMilli();
        } catch (Exception e) {
            return 0L;
        }
    }

    private static long fileMtime(Path path) {
        try {
            if (path != null && Files.isRegularFile(path)) {
                return Files.getLastModifiedTime(path).toMillis();
            }
        } catch (IOException ignored) {
        }
        return 0L;
    }

    private static String shortId(String id) {
        if (id == null) {
            return "";
        }
        // Prefer trailing uuid segment: session_xxxx
        int underscore = id.lastIndexOf('_');
        String tail = underscore >= 0 && underscore < id.length() - 1 ? id.substring(underscore + 1) : id;
        return tail.length() <= 8 ? tail : tail.substring(0, 8);
    }
}
