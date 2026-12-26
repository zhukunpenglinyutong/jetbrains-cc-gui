package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.bridge.NodeDetector;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.HashSet;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Read side of the steer attempt ledger a Codex thread's steered rows are recognised by.
 *
 * The ai-bridge writer stores one attempt id per line at
 * {@code <real home>/.codemoss/steer-ledger/codex-<threadId>.jsonl} (the {@code codex-}
 * prefix keeps a Codex thread's ids separate from a Claude session's). A legacy rollout
 * replay reads that file once per page and stamps a persisted user row whose {@code client_id}
 * matches a recorded id, so the row keeps its steer provenance after an IDE restart.
 *
 * Best effort by design: the ledger is a badge cache, never a delivery receipt, so a missing
 * or unreadable file must never fail the history load.
 */
final class CodexSteerLedger {

    /**
     * The thread id becomes a file name, so it must be a single safe path segment. The
     * writer applies the same rule to a Claude session id (claude/steer-ledger.js), and the
     * read side must not build a path from a value the writer would have rejected.
     */
    private static final Pattern THREAD_ID_PATTERN = Pattern.compile("^[A-Za-z0-9._-]+$");

    /** Test seam: replaces the {@code .codemoss} root. Null means use the real home. */
    private static Path baseDirOverride = null;

    private CodexSteerLedger() {
    }

    /**
     * Every steer attempt id recorded for one Codex thread.
     *
     * @param threadId the native thread the steered rows live in
     * @return the recorded ids; empty when the ledger is missing or unreadable
     */
    static Set<String> readSteerIds(String threadId) {
        return readSteerIds(threadId, baseDirOverride);
    }

    /** Shared path lookup for replay and page-cache dependency checks. */
    static Path ledgerPath(String threadId, Path baseDir) {
        if (threadId == null || threadId.isBlank() || !THREAD_ID_PATTERN.matcher(threadId).matches()) {
            return null;
        }
        Path root = baseDir != null ? baseDir : baseDirOverride;
        if (root == null) {
            String home = NodeDetector.resolveHomeForFileOps();
            if (home == null || home.isBlank()) {
                return null;
            }
            root = Paths.get(home, ".codemoss");
        }
        Path ledger = root.resolve("steer-ledger").resolve("codex-" + threadId + ".jsonl").normalize();
        return ledger.startsWith(root.normalize()) ? ledger : null;
    }

    /**
     * Every steer attempt id recorded for one Codex thread, read from a given root.
     *
     * @param threadId the native thread the steered rows live in
     * @param baseDir the {@code .codemoss} root to read from; null uses the real home
     * @return the recorded ids; empty when the ledger is missing or unreadable
     */
    static Set<String> readSteerIds(String threadId, Path baseDir) {
        Set<String> ids = new HashSet<>();
        try {
            Path ledger = ledgerPath(threadId, baseDir);
            if (ledger == null || !Files.isRegularFile(ledger)) {
                return ids;
            }
            try (var reader = Files.newBufferedReader(ledger, StandardCharsets.UTF_8)) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (line.isBlank()) {
                        continue;
                    }
                    try {
                        JsonObject entry = JsonParser.parseString(line).getAsJsonObject();
                        String id = entry.has("steerId") && !entry.get("steerId").isJsonNull()
                                ? entry.get("steerId").getAsString() : null;
                        if (id == null || id.isBlank()) {
                            id = entry.has("steerUuid") && !entry.get("steerUuid").isJsonNull()
                                    ? entry.get("steerUuid").getAsString() : null;
                        }
                        if (id != null && !id.isBlank()) {
                            ids.add(id);
                        }
                    } catch (RuntimeException ignored) {
                        // One malformed line must not hide the ids recorded around it.
                    }
                }
            }
        } catch (RuntimeException | IOException ignored) {
            // A missing or unreadable ledger simply leaves rows unbadged.
        }
        return ids;
    }

    /** Test seam: replaces the {@code .codemoss} root; pass null to restore the real path. */
    static void setBaseDir(Path baseDir) {
        baseDirOverride = baseDir;
    }
}
