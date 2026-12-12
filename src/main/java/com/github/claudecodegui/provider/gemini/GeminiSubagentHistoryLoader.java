package com.github.claudecodegui.provider.gemini;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Loads Gemini subagent completion statuses and child session transcripts from local SQLite databases.
 */
public class GeminiSubagentHistoryLoader {

    // A child can run a long tool (a build, a test suite) without writing to its DB,
    // so the window is generous; past it the child is reported as an error, never as
    // a success, because no completion was recorded.
    public static final long STALE_RUNNING_GRACE_MS = 15 * 60_000L;
    static final String STALE_CHILD_ERROR = "Subagent stopped without reporting a result";

    private static final Logger LOG = Logger.getInstance(GeminiSubagentHistoryLoader.class);
    private static final String STATUS_COMPLETED = "completed";
    private static final String STATUS_RUNNING = "running";
    private static final String STATUS_ERROR = "error";
    private static final String ERROR_INVALID_AGENT_ID = "Invalid agent id";
    private static final String ERROR_LOG_NOT_FOUND = "Subagent log not found yet";
    private static final Pattern MESSAGE_PATTERN = Pattern.compile(
            "\\[Message\\]\\s+timestamp=\\S+\\s+sender=([^\\s]+)\\s+priority=\\S+\\s+content=(.*)",
            Pattern.DOTALL
    );
    private static final Pattern CONVERSATION_ID_PATTERN = Pattern.compile(
            "(?:conversationId|conversation_id)[\"']?\\s*[:=]\\s*[\"']?"
                    + "([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})",
            Pattern.CASE_INSENSITIVE
    );

    private static final int MAX_CACHED_PARENTS = 32;
    private static final long MTIME_GRANULARITY_MS = 2_000L;

    private final Path cliHome;
    private final GeminiHistoryReader historyReader;
    private final long staleRunningGraceMs;
    private final Map<Path, CachedParentData> parentDataCache = new ConcurrentHashMap<>();

    private record CachedParentData(
            String stamp,
            Map<String, String> completions,
            Map<String, List<String>> toolCallChildren
    ) {
        private static final CachedParentData EMPTY = new CachedParentData("", Map.of(), Map.of());
    }

    /**
     * Request descriptor for polling a single Gemini subagent status.
     *
     * @param toolUseId Parent tool use identifier
     * @param agentId Child subagent conversation identifier
     */
    public record StatusRequest(
            /** Parent tool use identifier. */
            String toolUseId,
            /** Child subagent conversation identifier. */
            String agentId
    ) {}

    /**
     * Lightweight status snapshot for a single Gemini subagent.
     *
     * @param toolUseId Parent tool use identifier
     * @param agentId Child subagent conversation identifier
     * @param success Whether the status check succeeded
     * @param status Normalized subagent status string
     * @param completed Whether the subagent has reached a terminal state
     * @param resultText Completion report text from the parent session
     * @param error Error message when resolution fails
     * @param messages Child session messages when requested
     */
    public record StatusResult(
            /** Parent tool use identifier. */
            String toolUseId,
            /** Child subagent conversation identifier. */
            String agentId,
            /** Whether the status check succeeded. */
            boolean success,
            /** Normalized subagent status string. */
            String status,
            /** Whether the subagent has reached a terminal state. */
            boolean completed,
            /** Completion report text from the parent session. */
            String resultText,
            /** Error message when resolution fails. */
            String error,
            /** Child session messages when requested. */
            List<JsonObject> messages
    ) {}

    /**
     * Full session transcript and completion status for a Gemini subagent.
     *
     * @param toolUseId Parent tool use identifier
     * @param agentId Child subagent conversation identifier
     * @param success Whether the session load succeeded
     * @param status Normalized subagent status string
     * @param completed Whether the subagent has reached a terminal state
     * @param resultText Completion report text from the parent session
     * @param error Error message when loading fails
     * @param messages Child session transcript messages
     */
    public record SessionResult(
            /** Parent tool use identifier. */
            String toolUseId,
            /** Child subagent conversation identifier. */
            String agentId,
            /** Whether the session load succeeded. */
            boolean success,
            /** Normalized subagent status string. */
            String status,
            /** Whether the subagent has reached a terminal state. */
            boolean completed,
            /** Completion report text from the parent session. */
            String resultText,
            /** Error message when loading fails. */
            String error,
            /** Child session transcript messages. */
            List<JsonObject> messages
    ) {}

    /**
     * Parsed subagent completion message extracted from a parent step-101 envelope.
     *
     * @param sender Subagent sender identifier
     * @param content Completion message body
     */
    public record CompletionMessage(
            /** Subagent sender identifier. */
            String sender,
            /** Completion message body. */
            String content
    ) {}

    /**
     * Creates a loader using the default history reader and staleness grace period.
     *
     * @param cliHome Gemini CLI home directory
     */
    public GeminiSubagentHistoryLoader(Path cliHome) {
        this(cliHome, new GeminiHistoryReader(cliHome, new Gson()), STALE_RUNNING_GRACE_MS);
    }

    /**
     * Creates a loader using the given history reader and default staleness grace period.
     *
     * @param cliHome Gemini CLI home directory
     * @param historyReader Reader for Gemini conversation databases
     */
    public GeminiSubagentHistoryLoader(Path cliHome, GeminiHistoryReader historyReader) {
        this(cliHome, historyReader, STALE_RUNNING_GRACE_MS);
    }

    /**
     * Creates a loader with a custom staleness grace period for uncompleted child databases.
     *
     * @param cliHome Gemini CLI home directory
     * @param historyReader Reader for Gemini conversation databases
     * @param staleRunningGraceMs Maximum inactivity duration in milliseconds before an uncompleted child is marked completed
     */
    public GeminiSubagentHistoryLoader(Path cliHome, GeminiHistoryReader historyReader, long staleRunningGraceMs) {
        this.cliHome = cliHome;
        this.historyReader = historyReader;
        this.staleRunningGraceMs = staleRunningGraceMs;
    }

    /**
     * Parses a raw step-101 protobuf byte payload into a subagent completion message.
     *
     * @param payload Raw step-101 payload bytes
     * @return parsed completion message, or {@code null} if not a valid subagent completion
     */
    public static CompletionMessage parseCompletionEnvelope(byte[] payload) {
        if (payload == null || payload.length == 0) {
            return null;
        }
        String text = new String(payload, StandardCharsets.UTF_8);
        return parseCompletionEnvelope(text);
    }

    /**
     * Parses a decoded step-101 text envelope into a subagent completion message, preserving multi-line content.
     *
     * @param text Decoded step-101 text envelope
     * @return parsed completion message, or {@code null} if not a valid subagent completion
     */
    public static CompletionMessage parseCompletionEnvelope(String text) {
        if (text == null || text.isEmpty()) {
            return null;
        }
        int searchFrom = 0;
        while (searchFrom < text.length()) {
            int idx = text.indexOf("[Message] ", searchFrom);
            if (idx < 0) {
                break;
            }
            String candidate = text.substring(idx);
            Matcher matcher = MESSAGE_PATTERN.matcher(candidate);
            if (matcher.matches()) {
                String sender = matcher.group(1);
                String content = matcher.group(2);
                if (sender != null && !sender.contains("/task-") && !sender.startsWith("task-") && content != null) {
                    String cleanContent = stripControlTail(content).trim();
                    if (!cleanContent.isEmpty()) {
                        return new CompletionMessage(sender, cleanContent);
                    }
                }
            }
            searchFrom = idx + "[Message] ".length();
        }
        return null;
    }

    private static String stripControlTail(String content) {
        for (int i = 0; i < content.length(); i++) {
            char c = content.charAt(i);
            if ((c < 0x20 && c != '\r' && c != '\n' && c != '\t') || c == 0x7F) {
                return content.substring(0, i);
            }
        }
        return content;
    }

    /**
     * Loads the latest step-101 completion messages keyed by lowercase sender ID from the parent database.
     *
     * @param parentSessionId Parent conversation session identifier
     * @return map of lowercase subagent sender IDs to their latest completion text
     */
    public Map<String, String> loadParentStep101Completions(String parentSessionId) {
        return loadParentData(parentSessionId).completions();
    }

    private CachedParentData loadParentData(String parentSessionId) {
        Path db = conversationDbPath(parentSessionId);
        if (db == null || !Files.isRegularFile(db)) {
            return CachedParentData.EMPTY;
        }
        // Status polls run every 2 s; copy the parent again only after it changed.
        String stamp = fileStamp(db) + "|" + fileStamp(db.resolveSibling(db.getFileName() + "-wal"));
        CachedParentData cached = parentDataCache.get(db);
        if (cached != null && cached.stamp().equals(stamp)) {
            return cached;
        }
        Map<String, String> completions = new HashMap<>();
        Map<String, List<String>> toolCallChildren = new HashMap<>();
        Connection conn = null;
        Path tempCopy = null;
        try {
            // Copy first: a read-only open of a live WAL database rewrites sidecars.
            tempCopy = historyReader.copyWithSidecarsToTemp(db);
            conn = historyReader.openReadOnlyConnection(tempCopy != null ? tempCopy : db);
            String sql = "SELECT idx, step_type, step_payload FROM steps "
                    + "WHERE step_type IN (101, 132, '101', '132', 'tool') ORDER BY idx DESC";
            try (Statement st = conn.createStatement();
                 ResultSet rs = st.executeQuery(sql)) {
                while (rs.next()) {
                    Object rawType = rs.getObject("step_type");
                    byte[] payload = rs.getBytes("step_payload");
                    if (payload == null || payload.length == 0) {
                        continue;
                    }
                    if (isStep101Type(rawType)) {
                        CompletionMessage msg = parseCompletionEnvelope(payload);
                        if (msg != null && !msg.sender().isEmpty() && !msg.content().isEmpty()) {
                            completions.putIfAbsent(msg.sender().toLowerCase(), msg.content());
                        }
                    } else {
                        GeminiHistoryReader.SubagentToolResult subagentStep =
                                GeminiHistoryReader.extractSubagentToolResult(payload);
                        if (subagentStep != null && !toolCallChildren.containsKey(subagentStep.callId())) {
                            List<String> childIds = extractConversationIds(subagentStep.resultText());
                            if (!childIds.isEmpty()) {
                                toolCallChildren.put(subagentStep.callId(), childIds);
                            }
                        }
                    }
                }
            }
            CachedParentData loaded = new CachedParentData(
                    stamp,
                    Map.copyOf(completions),
                    Map.copyOf(toolCallChildren)
            );
            // On 1-2 s timestamp file systems a write in the same second keeps the stamp.
            if (System.currentTimeMillis() - GeminiHistoryReader.latestDbMtime(db) > MTIME_GRANULARITY_MS) {
                if (parentDataCache.size() >= MAX_CACHED_PARENTS) {
                    parentDataCache.clear();
                }
                parentDataCache.put(db, loaded);
            }
            return loaded;
        } catch (Exception e) {
            LOG.debug("[GeminiSubagentHistoryLoader] Failed to read parent steps from " + parentSessionId + ": " + e.getMessage());
            return new CachedParentData(stamp, Map.copyOf(completions), Map.copyOf(toolCallChildren));
        } finally {
            if (conn != null) {
                try {
                    conn.close();
                } catch (SQLException ignored) {
                }
            }
            if (tempCopy != null) {
                GeminiHistoryReader.deleteTempCopy(tempCopy);
            }
        }
    }

    private static boolean isStep101Type(Object rawType) {
        if (rawType instanceof Number num) {
            return num.intValue() == 101;
        }
        return rawType != null && "101".equals(rawType.toString().trim());
    }

    private static List<String> extractConversationIds(String text) {
        if (text == null || text.isEmpty()) {
            return List.of();
        }
        Matcher matcher = CONVERSATION_ID_PATTERN.matcher(text);
        Set<String> unique = new LinkedHashSet<>();
        while (matcher.find()) {
            String candidate = matcher.group(1);
            if (GeminiHistoryReader.isSafeSessionId(candidate)) {
                unique.add(candidate);
            }
        }
        return unique.isEmpty() ? List.of() : List.copyOf(unique);
    }

    private static String resolveAgentId(
            String requestedAgentId,
            String toolUseId,
            Map<String, List<String>> toolCallChildren
    ) {
        if (requestedAgentId != null && !requestedAgentId.isBlank()) {
            return requestedAgentId.trim();
        }
        if (toolUseId == null || toolUseId.isBlank() || toolCallChildren.isEmpty()) {
            return null;
        }
        String baseCallId = toolUseId.trim();
        int childIndex = 0;
        int sep = baseCallId.lastIndexOf("--");
        if (sep > 0 && sep + 2 < baseCallId.length()) {
            String suffix = baseCallId.substring(sep + 2);
            if (suffix.chars().allMatch(Character::isDigit)) {
                try {
                    childIndex = Integer.parseInt(suffix);
                    baseCallId = baseCallId.substring(0, sep);
                } catch (NumberFormatException ignored) {
                    childIndex = 0;
                }
            }
        }
        List<String> children = toolCallChildren.get(baseCallId);
        if (children != null && childIndex >= 0 && childIndex < children.size()) {
            return children.get(childIndex);
        }
        return null;
    }

    /**
     * Loads lightweight status snapshots for the requested Gemini subagents without reading child message transcripts.
     *
     * @param parentSessionId Parent conversation session identifier
     * @param requests List of subagent status requests to evaluate
     * @return list of lightweight status results in request order
     */
    public List<StatusResult> loadStatuses(String parentSessionId, List<StatusRequest> requests) {
        CachedParentData parentData = parentSessionId != null ? loadParentData(parentSessionId) : CachedParentData.EMPTY;
        Map<String, String> completions = parentData.completions();
        List<String> resolvedIds = new ArrayList<>(requests.size());
        for (StatusRequest req : requests) {
            resolvedIds.add(resolveAgentId(req.agentId(), req.toolUseId(), parentData.toolCallChildren()));
        }
        // A child may wait without a log behind a sibling that still works, so "never started"
        // needs the parent and every requested sibling to be quiet.
        boolean familyQuiet = isStaleDb(conversationDbPath(parentSessionId));
        for (String resolvedId : resolvedIds) {
            Path siblingDb = conversationDbPath(resolvedId);
            if (familyQuiet && siblingDb != null && Files.isRegularFile(siblingDb) && !isStaleDb(siblingDb)) {
                familyQuiet = false;
            }
        }
        List<StatusResult> results = new ArrayList<>(requests.size());
        for (int i = 0; i < requests.size(); i++) {
            StatusRequest req = requests.get(i);
            String toolUseId = req.toolUseId();
            String agentId = resolvedIds.get(i);
            if (agentId == null || agentId.isBlank()) {
                if (toolUseId != null && !toolUseId.isBlank()) {
                    if (familyQuiet) {
                        results.add(new StatusResult(toolUseId, null, true, STATUS_ERROR, true, null, STALE_CHILD_ERROR, List.of()));
                    } else {
                        results.add(new StatusResult(toolUseId, null, false, STATUS_RUNNING, false, null, ERROR_LOG_NOT_FOUND, List.of()));
                    }
                } else {
                    results.add(new StatusResult(toolUseId, req.agentId(), false, STATUS_ERROR, false, null, ERROR_INVALID_AGENT_ID, List.of()));
                }
                continue;
            }
            Path childDb = conversationDbPath(agentId);
            if (childDb == null) {
                results.add(new StatusResult(toolUseId, agentId, false, STATUS_ERROR, false, null, ERROR_INVALID_AGENT_ID, List.of()));
                continue;
            }
            boolean hasChildDb = Files.isRegularFile(childDb);
            String completion = completions.get(agentId.toLowerCase());
            if (completion != null) {
                results.add(new StatusResult(toolUseId, agentId, true, STATUS_COMPLETED, true, completion, null, List.of()));
            } else if (!hasChildDb && familyQuiet) {
                // No child log and nobody in the family writes: the child never started.
                results.add(new StatusResult(toolUseId, agentId, true, STATUS_ERROR, true, null, STALE_CHILD_ERROR, List.of()));
            } else if (!hasChildDb) {
                results.add(new StatusResult(toolUseId, agentId, false, STATUS_RUNNING, false, null, ERROR_LOG_NOT_FOUND, List.of()));
            } else if (isStaleDb(childDb)) {
                results.add(new StatusResult(toolUseId, agentId, true, STATUS_ERROR, true, null, STALE_CHILD_ERROR, List.of()));
            } else {
                results.add(new StatusResult(toolUseId, agentId, true, STATUS_RUNNING, false, null, null, List.of()));
            }
        }
        return results;
    }

    /**
     * Loads the full transcript and completion status for a single Gemini child subagent session.
     *
     * @param parentSessionId Parent conversation session identifier
     * @param toolUseId Parent tool use identifier
     * @param agentId Child subagent conversation identifier
     * @return full child session result including transcript messages
     */
    public SessionResult loadChildSession(String parentSessionId, String toolUseId, String agentId) {
        CachedParentData parentData = parentSessionId != null ? loadParentData(parentSessionId) : CachedParentData.EMPTY;
        String resolvedAgentId = resolveAgentId(agentId, toolUseId, parentData.toolCallChildren());
        if (resolvedAgentId == null || resolvedAgentId.isBlank()) {
            if (toolUseId != null && !toolUseId.isBlank()) {
                return new SessionResult(toolUseId, null, false, STATUS_RUNNING, false, null, ERROR_LOG_NOT_FOUND, List.of());
            }
            return new SessionResult(toolUseId, agentId, false, STATUS_ERROR, false, null, ERROR_INVALID_AGENT_ID, List.of());
        }
        Path childDb = conversationDbPath(resolvedAgentId);
        if (childDb == null) {
            return new SessionResult(toolUseId, resolvedAgentId, false, STATUS_ERROR, false, null, ERROR_INVALID_AGENT_ID, List.of());
        }
        Map<String, String> completions = parentData.completions();
        String completion = completions.get(resolvedAgentId.toLowerCase());
        if (!Files.isRegularFile(childDb)) {
            if (completion != null) {
                return new SessionResult(toolUseId, resolvedAgentId, true, STATUS_COMPLETED, true, completion, null, List.of());
            }
            return new SessionResult(toolUseId, resolvedAgentId, false, STATUS_RUNNING, false, null, ERROR_LOG_NOT_FOUND, List.of());
        }
        List<JsonObject> messages;
        try {
            messages = historyReader.getSessionMessages(resolvedAgentId, null);
        } catch (IOException e) {
            LOG.warn("[GeminiSubagentHistoryLoader] Failed to read session messages for " + resolvedAgentId + ": " + e.getMessage());
            return new SessionResult(toolUseId, resolvedAgentId, false, STATUS_ERROR, false, null, e.getMessage(), List.of());
        }
        if (completion != null) {
            return new SessionResult(toolUseId, resolvedAgentId, true, STATUS_COMPLETED, true, completion, null, messages);
        }
        if (isStaleDb(childDb)) {
            return new SessionResult(toolUseId, resolvedAgentId, true, STATUS_ERROR, true, null, STALE_CHILD_ERROR, messages);
        }
        return new SessionResult(toolUseId, resolvedAgentId, true, STATUS_RUNNING, false, null, null, messages);
    }

    private boolean isStaleDb(Path db) {
        long latestMtime = db != null ? GeminiHistoryReader.latestDbMtime(db) : 0L;
        if (latestMtime <= 0L) {
            return false;
        }
        return System.currentTimeMillis() - latestMtime > staleRunningGraceMs;
    }

    private Path conversationDbPath(String sessionId) {
        if (!GeminiHistoryReader.isSafeSessionId(sessionId)) {
            return null;
        }
        return cliHome.resolve("conversations").resolve(sessionId.trim() + ".db");
    }

    private static String fileStamp(Path path) {
        try {
            return Files.getLastModifiedTime(path) + ":" + Files.size(path);
        } catch (IOException e) {
            return "-";
        }
    }
}
