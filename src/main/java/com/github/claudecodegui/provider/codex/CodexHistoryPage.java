package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.provider.codex.CodexHistoryReader.SessionInfo;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** A cold scan skips duplicate IDs before counting offsets. Indexed pages start with merged rows. */
final class CodexHistoryPage {
    /**
     * Candidate session file for stat-first sorting.
     */
    record SessionCandidate(String sessionId, Path filePath, long mtime) {
    }

    private final int limit;
    private final int offset;
    private final Set<String> seen = new HashSet<>();
    private final List<SessionInfo> sessions = new ArrayList<>();

    CodexHistoryPage(int limit, int offset) {
        this.limit = limit > 0 ? limit : Integer.MAX_VALUE;
        this.offset = offset;
    }

    static void sortCandidates(List<SessionCandidate> candidates) {
        // Sort by mtime descending
        candidates.sort((a, b) -> {
            if (b.mtime != a.mtime) {
                return Long.compare(b.mtime, a.mtime);
            }
            return b.sessionId.compareTo(a.sessionId);
        });
    }

    boolean isFull() {
        return sessions.size() >= limit;
    }

    /** True only for rows whose file metadata should be retained for this page. */
    boolean accept(SessionInfo info) {
        if (info == null || !seen.add(info.sessionId) || seen.size() <= offset) {
            return false;
        }
        sessions.add(info);
        return true;
    }

    List<SessionInfo> results() {
        return CodexHistoryMetadata.deduplicateSessions(sessions);
    }

    /**
     * Apply sort and limit to existing session list.
     */
    static List<SessionInfo> fromIndex(
            List<SessionInfo> sessions,
            int limit,
            int offset
    ) {
        sessions.sort((a, b) -> Long.compare(b.lastTimestamp, a.lastTimestamp));

        if (offset > 0) {
            sessions = new ArrayList<>(sessions.subList(Math.min(offset, sessions.size()), sessions.size()));
        }

        if (limit > 0 && sessions.size() > limit) {
            sessions = new ArrayList<>(sessions.subList(0, limit));
        }

        return CodexHistoryMetadata.deduplicateSessions(sessions);
    }
}
