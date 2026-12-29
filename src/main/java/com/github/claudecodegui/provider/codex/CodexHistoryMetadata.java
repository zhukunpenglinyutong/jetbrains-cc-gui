package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.cache.SessionIndexManager;
import com.github.claudecodegui.provider.codex.CodexHistoryReader.SessionInfo;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Maps both metadata sources and merges duplicate IDs without modifying the input records. */
final class CodexHistoryMetadata {
    private CodexHistoryMetadata() {
    }

    static SessionInfo restoreEntry(SessionIndexManager.SessionIndexEntry entry) {
        SessionInfo session = new SessionInfo();
        session.sessionId = entry.sessionId;
        session.title = entry.title;
        session.messageCount = entry.messageCount;
        session.lastTimestamp = entry.lastTimestamp;
        session.firstTimestamp = entry.firstTimestamp;
        session.cwd = entry.cwd;
        session.fileSize = entry.fileSize;
        return session;
    }

    static List<SessionInfo> restoreSessionsFromIndex(SessionIndexManager.ProjectIndex projectIndex) {
        List<SessionInfo> sessions = new ArrayList<>();
        for (SessionIndexManager.SessionIndexEntry entry : projectIndex.sessions) {
            sessions.add(restoreEntry(entry));
        }
        return deduplicateSessions(sessions);
    }

    /**
     * Convert lite-read result to SessionInfo.
     */
    static SessionInfo convertToSessionInfo(CodexSessionLiteReader.CodexLiteSessionInfo liteInfo) {
        SessionInfo session = new SessionInfo();
        session.sessionId = liteInfo.sessionId;
        session.title = liteInfo.summary;
        session.messageCount = liteInfo.messageCount;
        session.lastTimestamp = liteInfo.lastModified;
        session.firstTimestamp = liteInfo.createdAt;
        session.cwd = liteInfo.cwd;
        session.fileSize = liteInfo.fileSize;
        return session;
    }

    static List<SessionInfo> deduplicateSessions(List<SessionInfo> sessions) {
        Map<String, SessionInfo> deduplicated = new LinkedHashMap<>();

        for (SessionInfo session : sessions) {
            if (session == null || session.sessionId == null || session.sessionId.isEmpty()) {
                continue;
            }

            SessionInfo existing = deduplicated.get(session.sessionId);
            deduplicated.put(session.sessionId, mergeSessionInfo(existing, session));
        }

        List<SessionInfo> result = new ArrayList<>(deduplicated.values());
        result.sort((a, b) -> Long.compare(b.lastTimestamp, a.lastTimestamp));
        return result;
    }

    private static SessionInfo mergeSessionInfo(
            SessionInfo existing,
            SessionInfo incoming
    ) {
        if (existing == null) {
            return copySession(incoming);
        }

        SessionInfo preferred = incoming.lastTimestamp >= existing.lastTimestamp ? incoming : existing;
        SessionInfo fallback = preferred == incoming ? existing : incoming;
        SessionInfo merged = copySession(preferred);

        merged.lastTimestamp = Math.max(existing.lastTimestamp, incoming.lastTimestamp);
        if (merged.firstTimestamp == 0 || (fallback.firstTimestamp > 0 && fallback.firstTimestamp < merged.firstTimestamp)) {
            merged.firstTimestamp = fallback.firstTimestamp;
        }
        merged.messageCount = Math.max(existing.messageCount, incoming.messageCount);
        if ((merged.title == null || merged.title.isEmpty()) && fallback.title != null && !fallback.title.isEmpty()) {
            merged.title = fallback.title;
        }
        if ((merged.cwd == null || merged.cwd.isEmpty()) && fallback.cwd != null && !fallback.cwd.isEmpty()) {
            merged.cwd = fallback.cwd;
        }
        merged.fileSize = Math.max(existing.fileSize, incoming.fileSize);

        return merged;
    }

    private static SessionInfo copySession(SessionInfo session) {
        SessionInfo copy = new SessionInfo();
        copy.sessionId = session.sessionId;
        copy.title = session.title;
        copy.messageCount = session.messageCount;
        copy.lastTimestamp = session.lastTimestamp;
        copy.firstTimestamp = session.firstTimestamp;
        copy.cwd = session.cwd;
        copy.fileSize = session.fileSize;
        return copy;
    }
}
