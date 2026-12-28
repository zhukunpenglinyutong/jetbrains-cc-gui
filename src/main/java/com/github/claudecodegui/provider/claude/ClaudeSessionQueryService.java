package com.github.claudecodegui.provider.claude;

import com.github.claudecodegui.bridge.EnvironmentConfigurator;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.bridge.NodeProcessRunner;
import com.github.claudecodegui.bridge.ProcessManager;
import com.github.claudecodegui.provider.common.SessionHistoryIncompleteException;
import com.github.claudecodegui.provider.common.SessionHistoryNotFoundException;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;
import java.util.function.Supplier;

/**
 * Reads persisted Claude session history via the Node bridge.
 */
class ClaudeSessionQueryService {

    private static final String CHANNEL_SCRIPT = "channel-manager.js";
    private static final int PROCESS_TIMEOUT_SECONDS = 30;
    private static final Pattern VALID_SESSION_ID = Pattern.compile("[a-zA-Z0-9_\\-]+");

    private final Logger log;
    private final Gson gson;
    private final NodeDetector nodeDetector;
    private final Supplier<File> sdkDirSupplier;
    private final ProcessManager processManager;
    private final EnvironmentConfigurator envConfigurator;
    private final ClaudeJsonOutputExtractor outputExtractor;
    private final int processTimeoutSeconds;

    ClaudeSessionQueryService(
            Logger log,
            Gson gson,
            NodeDetector nodeDetector,
            Supplier<File> sdkDirSupplier,
            ProcessManager processManager,
            EnvironmentConfigurator envConfigurator,
            ClaudeJsonOutputExtractor outputExtractor
    ) {
        this(log, gson, nodeDetector, sdkDirSupplier, processManager, envConfigurator, outputExtractor,
                PROCESS_TIMEOUT_SECONDS);
    }

    ClaudeSessionQueryService(
            Logger log,
            Gson gson,
            NodeDetector nodeDetector,
            Supplier<File> sdkDirSupplier,
            ProcessManager processManager,
            EnvironmentConfigurator envConfigurator,
            ClaudeJsonOutputExtractor outputExtractor,
            int processTimeoutSeconds
    ) {
        this.log = log;
        this.gson = gson;
        this.nodeDetector = nodeDetector;
        this.sdkDirSupplier = sdkDirSupplier;
        this.processManager = processManager;
        this.envConfigurator = envConfigurator;
        this.outputExtractor = outputExtractor;
        this.processTimeoutSeconds = processTimeoutSeconds;
    }

    List<JsonObject> getSessionMessages(String sessionId, String cwd) {
        return getSessionMessages(sessionId, cwd, () -> false);
    }

    List<JsonObject> getSessionMessages(String sessionId, String cwd, BooleanSupplier cancellation) {
        try {
            JsonObject jsonResult = runSessionQuery(
                    "getSession", sessionId, cwd, "getSessionMessages", cancellation);

            if (jsonResult.has("missing") && jsonResult.get("missing").getAsBoolean()) {
                throw new SessionHistoryNotFoundException(sessionId, cwd);
            }

            if (jsonResult.has("success") && jsonResult.get("success").getAsBoolean()) {
                List<JsonObject> messages = new ArrayList<>();
                if (jsonResult.has("messages")) {
                    JsonArray messagesArray = jsonResult.getAsJsonArray("messages");
                    for (var msg : messagesArray) {
                        checkCancellation(cancellation);
                        messages.add(normalizeClaudeHistoryMessage(msg.getAsJsonObject()));
                    }
                }
                return messages;
            }

            // The bridge retries a torn JSONL tail in-process before answering
            // (HISTORY_READ_RETRIES in session-service.js), so an `incomplete`
            // response means the writer is still appending to a transcript that the
            // live state already reflects. It is reported as its own exception so
            // the caller keeps the live transcript instead of surfacing a failure.
            if (jsonResult.has("incomplete") && jsonResult.get("incomplete").getAsBoolean()) {
                throw new SessionHistoryIncompleteException(
                        jsonResult.has("error") && !jsonResult.get("error").isJsonNull()
                                ? jsonResult.get("error").getAsString()
                                : "Session history is still being written");
            }

            String errorMsg = (jsonResult.has("error") && !jsonResult.get("error").isJsonNull())
                    ? jsonResult.get("error").getAsString()
                    : "Unknown error";
            throw new RuntimeException("Get session failed: " + errorMsg);
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException("Failed to get session messages: " + e.getMessage(), e);
        }
    }

    /**
     * Load a page of session history messages (turn-based pagination).
     *
     * @param sessionId the session to load
     * @param cwd the working directory
     * @param beforeTurn null for the latest page, or the turn index to load before
     * @param limit max turns per page
     * @return the page payload, or null on failure (caller should fall back to getSessionMessages)
     * @throws SessionHistoryNotFoundException when the transcript is missing
     */
    JsonObject getSessionMessagesPage(String sessionId, String cwd, Integer beforeTurn, int limit) {
        return getSessionMessagesPage(sessionId, cwd, beforeTurn, limit, () -> false);
    }

    JsonObject getSessionMessagesPage(String sessionId, String cwd, Integer beforeTurn, int limit,
                                      BooleanSupplier cancellation) {
        try {
            JsonObject jsonResult = runSessionQuery("getSessionPage", sessionId, cwd, "getSessionMessagesPage",
                    cancellation, beforeTurn == null ? "" : String.valueOf(beforeTurn), String.valueOf(limit));

            // Missing history must clear the stale ID without another bridge read.
            if (jsonResult.has("missing") && jsonResult.get("missing").getAsBoolean()) {
                throw new SessionHistoryNotFoundException(sessionId, cwd);
            }

            if (jsonResult.has("success") && jsonResult.get("success").getAsBoolean()) {
                // Normalize messages in-place
                if (jsonResult.has("messages")) {
                    JsonArray messagesArray = jsonResult.getAsJsonArray("messages");
                    for (int i = 0; i < messagesArray.size(); i++) {
                        checkCancellation(cancellation);
                        messagesArray.set(i, normalizeClaudeHistoryMessage(messagesArray.get(i).getAsJsonObject()));
                    }
                }
                return jsonResult;
            }

            String errorMsg = (jsonResult.has("error") && !jsonResult.get("error").isJsonNull())
                    ? jsonResult.get("error").getAsString()
                    : "Unknown error";
            log.warn("[getSessionMessagesPage] Page query failed: " + errorMsg);
            return null;
        } catch (CancellationException | SessionHistoryNotFoundException e) {
            throw e;
        } catch (Exception e) {
            log.warn("[getSessionMessagesPage] Page query error: " + e.getMessage(), e);
            return null;
        }
    }

    JsonObject getLatestUserMessage(String sessionId, String cwd) {
        try {
            JsonObject jsonResult = runSessionQuery("getLatestUserMessage", sessionId, cwd, "getLatestUserMessage");

            if (jsonResult.has("success") && jsonResult.get("success").getAsBoolean()) {
                if (jsonResult.has("message") && jsonResult.get("message").isJsonObject()) {
                    return normalizeClaudeHistoryMessage(jsonResult.getAsJsonObject("message"));
                }
                return null;
            }

            String errorMsg = (jsonResult.has("error") && !jsonResult.get("error").isJsonNull())
                    ? jsonResult.get("error").getAsString()
                    : "Unknown error";
            throw new RuntimeException("Get latest user message failed: " + errorMsg);
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException("Failed to get latest user message: " + e.getMessage(), e);
        }
    }

    private JsonObject runSessionQuery(String commandName, String sessionId, String cwd, String logPrefix) throws Exception {
        return runSessionQuery(commandName, sessionId, cwd, logPrefix, () -> false, new String[0]);
    }

    private JsonObject runSessionQuery(String commandName, String sessionId, String cwd, String logPrefix, String... extraArgs) throws Exception {
        return runSessionQuery(commandName, sessionId, cwd, logPrefix, () -> false, extraArgs);
    }

    private JsonObject runSessionQuery(
            String commandName,
            String sessionId,
            String cwd,
            String logPrefix,
            BooleanSupplier cancellation
    ) throws Exception {
        return runSessionQuery(commandName, sessionId, cwd, logPrefix, cancellation, new String[0]);
    }

    private JsonObject runSessionQuery(
            String commandName,
            String sessionId,
            String cwd,
            String logPrefix,
            BooleanSupplier cancellation,
            String... extraArgs
    ) throws Exception {
        if (sessionId == null || !VALID_SESSION_ID.matcher(sessionId).matches()) {
            throw new IllegalArgumentException("Invalid sessionId: " + sessionId);
        }

        String node = nodeDetector.findNodeExecutable();

        File workDir = sdkDirSupplier.get();
        if (workDir == null || !workDir.exists()) {
            throw new RuntimeException("Bridge directory not ready or invalid");
        }

        List<String> command = NodeDetector.buildNodeScriptCommand(
                node, new File(workDir, CHANNEL_SCRIPT).getAbsolutePath());
        command.add("claude");
        command.add(commandName);
        command.add(sessionId);
        // Only translate the cwd to a WSL path when the active node is a WSL binary,
        // mirroring ClaudeSDKBridge#normalizeCwdForNode; a native node keeps the cwd as-is.
        String cwdArg = "";
        if (cwd != null) {
            cwdArg = NodeDetector.isWslPath(node) ? NodeDetector.convertToWslPath(cwd) : cwd;
        }
        command.add(cwdArg);
        for (String extraArg : extraArgs) {
            command.add(extraArg);
        }

        ProcessBuilder pb = new ProcessBuilder(command);
        pb.directory(workDir);
        pb.redirectErrorStream(true);
        envConfigurator.updateProcessEnvironment(pb, node);

        // L5 fix: register with ProcessManager so cleanupAllProcesses sees this child.
        NodeProcessRunner.Result result = NodeProcessRunner.run(
                prepareProcessBuilder(pb), processManager, "claude-session-query", null, processTimeoutSeconds, cancellation);

        String outputStr = result.output().trim();
        log.debug("[" + logPrefix + "] Raw output length: " + outputStr.length());
        if (log.isDebugEnabled()) {
            log.debug("[" + logPrefix + "] Raw output (first 300 chars): "
                    + (outputStr.length() > 300 ? outputStr.substring(0, 300) + "..." : outputStr));
        }

        String jsonStr = outputExtractor.extractLastJsonLine(outputStr);
        if (jsonStr == null) {
            log.error("[" + logPrefix + "] Failed to extract JSON from output");
            throw new RuntimeException("Failed to extract JSON from Node.js output");
        }

        // A well-formed JSON object must end with '}'. If it doesn't, the Node child
        // exited before its stdout buffer fully drained (a known race for large
        // getSession payloads) and the JSON was truncated mid-stream. Log the lengths
        // so the failure is diagnosable instead of leaving only a cryptic Gson error.
        // extractLastJsonLine already trims its return value, so no trim is needed here
        // (avoiding an O(n) copy of the multi-megabyte payload on every getSession).
        if (!jsonStr.endsWith("}")) {
            log.warn("[" + logPrefix + "] Extracted JSON appears truncated: jsonLength="
                    + jsonStr.length() + ", rawOutputLength=" + outputStr.length());
        }

        if (log.isDebugEnabled()) {
            log.debug("[" + logPrefix + "] Extracted JSON: "
                    + (jsonStr.length() > 500 ? jsonStr.substring(0, 500) + "..." : jsonStr));
        }
        JsonObject jsonResult = gson.fromJson(jsonStr, JsonObject.class);
        log.debug("[" + logPrefix + "] JSON parsed successfully, success="
                + (jsonResult.has("success") ? jsonResult.get("success").getAsBoolean() : "null"));
        return jsonResult;
    }

    ProcessBuilder prepareProcessBuilder(ProcessBuilder configured) {
        return configured;
    }

    private void checkCancellation(BooleanSupplier cancellation) {
        if (cancellation != null && cancellation.getAsBoolean()) {
            throw new CancellationException("Claude session query was cancelled");
        }
    }

    static JsonObject normalizeClaudeHistoryMessage(JsonObject originalMessage) {
        return ClaudeHistoryContent.normalize(originalMessage);
    }
}
