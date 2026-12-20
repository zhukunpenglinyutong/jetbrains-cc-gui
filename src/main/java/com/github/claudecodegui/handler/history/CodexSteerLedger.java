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

    private CodexSteerLedger() {
    }

    /**
     * Every steer attempt id recorded for one Codex thread.
     *
     * @param threadId the native thread the steered rows live in
     * @return the recorded ids; empty when the ledger is missing or unreadable
     */
    static Set<String> readSteerIds(String threadId) {
        Set<String> ids = new HashSet<>();
        if (threadId == null || threadId.isBlank()) {
            return ids;
        }
        try {
            String home = NodeDetector.resolveHomeForFileOps();
            if (home == null || home.isBlank()) {
                return ids;
            }
            Path ledger = Paths.get(home, ".codemoss", "steer-ledger", "codex-" + threadId + ".jsonl")
                    .normalize();
            if (!Files.isRegularFile(ledger)) {
                return ids;
            }
            for (String line : Files.readAllLines(ledger, StandardCharsets.UTF_8)) {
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
        } catch (RuntimeException | IOException ignored) {
            // A missing or unreadable ledger simply leaves rows unbadged.
        }
        return ids;
    }
}
