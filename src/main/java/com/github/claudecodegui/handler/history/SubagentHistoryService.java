package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.util.ClaudeConfigDir;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.util.CodexHomeResolver;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.codex.CodexNativeHistoryReader;
import com.github.claudecodegui.provider.gemini.GeminiHistoryReader;
import com.github.claudecodegui.provider.gemini.GeminiSubagentHistoryLoader;
import com.github.claudecodegui.util.PathUtils;
import com.github.claudecodegui.util.JsUtils;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonSyntaxException;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.util.concurrency.AppExecutorUtil;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * Reads Claude Code sidechain subagent logs for display inside Agent cards.
 */
class SubagentHistoryService {

    private static final Logger LOG = Logger.getInstance(SubagentHistoryService.class);
    private static final Pattern SAFE_ID = Pattern.compile("[A-Za-z0-9_-]+");
    private static final Pattern SAFE_REQUEST_ID = Pattern.compile("[A-Za-z0-9_:-]{1,256}");
    // Explicit null retires the prior followup exclusion after a newer native turn appears.
    private static final Gson GSON = new GsonBuilder().serializeNulls().create();
    private static final int MAX_JSONL_LINES = 50_000;
    private static final int STATUS_PARALLELISM = 8;
    private static final long STATUS_BATCH_TIMEOUT_MS = 10_000;
    private static final java.util.concurrent.ExecutorService STATUS_EXECUTOR =
            AppExecutorUtil.createBoundedApplicationPoolExecutor("Codex subagent status", STATUS_PARALLELISM);
    /**
     * How long a torn tail may sit unmodified before the writer is presumed gone.
     * A live writer completes a mid-append line within milliseconds; a line still
     * torn after this grace means the process crashed or was killed, and polling
     * must not report "running" forever.
     */
    private static final long TORN_TAIL_GRACE_MS = 10_000;

    private final HandlerContext context;
    private final CodexSubagentHistoryLoader codexLoader;
    private final GeminiSubagentHistoryLoader geminiLoader;
    private final Set<String> inFlightCodexRequests = ConcurrentHashMap.newKeySet();
    private final Set<String> inFlightCodexStatusSessions = ConcurrentHashMap.newKeySet();
    private final Set<String> inFlightGeminiStatusSessions = ConcurrentHashMap.newKeySet();
    private final java.util.concurrent.atomic.AtomicInteger statusBatchOffset = new java.util.concurrent.atomic.AtomicInteger();

    SubagentHistoryService(HandlerContext context) {
        this(context, new CodexSubagentHistoryLoader(
                CodexHomeResolver.resolve().resolve("sessions")),
                new GeminiSubagentHistoryLoader(GeminiHistoryReader.defaultCliHome()));
    }

    SubagentHistoryService(HandlerContext context, CodexSubagentHistoryLoader codexLoader) {
        this(context, codexLoader, new GeminiSubagentHistoryLoader(GeminiHistoryReader.defaultCliHome()));
    }

    SubagentHistoryService(HandlerContext context, CodexSubagentHistoryLoader codexLoader, GeminiSubagentHistoryLoader geminiLoader) {
        this.context = context;
        this.codexLoader = codexLoader;
        this.geminiLoader = geminiLoader;
    }

    void handleLoadSubagentSession(String content) {
        JsonObject request = parseRequest(content);
        String sessionId = getString(request, "sessionId");
        String agentId = getString(request, "agentId");
        String agentPath = getString(request, "agentPath");
        String toolUseId = getString(request, "toolUseId");
        String description = getString(request, "description");
        String provider = getString(request, "provider");

        JsonObject response = new JsonObject();
        response.addProperty("toolUseId", toolUseId);
        if (agentId != null) {
            response.addProperty("agentId", agentId);
        }
        if (agentPath != null) {
            response.addProperty("agentPath", agentPath);
        }
        response.addProperty("sessionId", sessionId);
        response.addProperty("provider", provider);
        String nativeTaskId = getString(request, "nativeTaskId");
        if (nativeTaskId != null) {
            response.addProperty("nativeTaskId", nativeTaskId);
        }
        String previousTurnId = getString(request, "nativeTaskPreviousTurnId");
        if (previousTurnId != null) {
            response.addProperty("nativeTaskPreviousTurnId", previousTurnId);
        }

        if ("codex".equals(provider)) {
            this.loadCodexSubagentAsync(sessionId, toolUseId, agentPath, agentId, response);
            return;
        }
        if ("gemini".equals(provider)) {
            this.loadGeminiSubagentAsync(sessionId, toolUseId, agentId, response);
            return;
        }
        if (provider != null && !"claude".equals(provider)) {
            response.addProperty("success", false);
            response.addProperty("status", "error");
            response.addProperty("error", "Invalid provider");
            sendResponse(response);
            return;
        }

        try {
            validateId("sessionId", sessionId);

            Path file = agentId != null && !agentId.isEmpty()
                    ? resolveSubagentFile(sessionId, agentId)
                    : resolveSubagentFileByDescription(sessionId, description);
            if (!Files.exists(file) || !Files.isRegularFile(file)) {
                response.addProperty("success", false);
                response.addProperty("status", "running");
                response.addProperty("error", "Subagent log not found");
                sendResponse(response);
                return;
            }

            String resolvedAgentId = extractAgentId(file);
            response.addProperty("agentId", resolvedAgentId);

            TranscriptRead transcript = readTranscript(file);
            JsonArray messages = transcript.messages();
            response.addProperty("truncated", transcript.omittedRecords() > 0);
            response.addProperty("omittedRecords", transcript.omittedRecords());
            response.addProperty("success", true);
            response.addProperty("completed", hasCompleted(messages));
            response.addProperty("status", hasCompleted(messages) ? "completed" : "running");
            response.add("messages", messages);
        } catch (TranscriptIncompleteException e) {
            // The last line is still being appended: the subagent is healthy and
            // the panel's next poll retries. Reported as running with no error —
            // SubagentProcessError renders any error for Claude regardless of
            // status, which would flash a failure banner on a healthy subagent.
            LOG.debug("[SubagentHistory] Subagent log still being written: " + e.getMessage());
            response.addProperty("success", false);
            response.addProperty("completed", false);
            response.addProperty("status", "running");
        } catch (Exception e) {
            LOG.warn("[SubagentHistory] Failed to load subagent log: " + e.getMessage());
            response.addProperty("success", false);
            response.addProperty("status", "error");
            response.addProperty("error", e.getMessage() != null ? e.getMessage() : "Unknown error");
        }

        sendResponse(response);
    }

    private void loadGeminiSubagentAsync(String sessionId, String toolUseId, String agentId, JsonObject response) {
        CompletableFuture.runAsync(() -> {
            try {
                GeminiSubagentHistoryLoader.SessionResult result = this.geminiLoader.loadChildSession(sessionId, toolUseId, agentId);
                if (result.agentId() != null) {
                    response.addProperty("agentId", result.agentId());
                }
                response.addProperty("success", result.success());
                response.addProperty("status", result.status());
                response.addProperty("completed", result.completed());
                if (result.resultText() != null) {
                    response.addProperty("resultText", result.resultText());
                }
                if (result.error() != null) {
                    response.addProperty("error", result.error());
                }
                if (result.success() && result.messages() != null) {
                    JsonArray messagesArray = new JsonArray();
                    for (JsonObject msg : result.messages()) {
                        messagesArray.add(msg);
                    }
                    response.add("messages", messagesArray);
                }
            } catch (Exception e) {
                LOG.warn("[SubagentHistory] Failed to load Gemini subagent session: " + e.getMessage());
                response.addProperty("success", false);
                response.addProperty("status", "error");
                response.addProperty("error", e.getMessage() != null ? e.getMessage() : "Unknown error");
            }
            this.sendResponse(response);
        }, AppExecutorUtil.getAppExecutorService());
    }

    void handleLoadSubagentStatuses(String content) {
        JsonObject response = new JsonObject();
        response.add("statuses", new JsonArray());

        String sessionId = null;
        String provider = null;
        String requestId = null;
        List<CodexSubagentHistoryLoader.StatusRequest> agents;
        JsonArray agentArray = null;
        try {
            JsonObject request = parseRequest(content);
            sessionId = getString(request, "sessionId");
            provider = getString(request, "provider");
            requestId = getString(request, "requestId");
            response.addProperty("sessionId", sessionId);
            response.addProperty("provider", provider);
            response.addProperty("requestId", requestId);

            validateId("sessionId", sessionId);
            validateRequestId(requestId);
            if (!"codex".equals(provider) && !"gemini".equals(provider)) {
                throw new IllegalArgumentException("Invalid provider");
            }
            if (!request.has("agents") || !request.get("agents").isJsonArray()) {
                throw new IllegalArgumentException("Invalid agents");
            }
            agentArray = request.getAsJsonArray("agents");
            if (agentArray.size() > 64) {
                throw new IllegalArgumentException("Too many agents");
            }
            if ("codex".equals(provider)) {
                agents = parseStatusRequests(agentArray);
            } else {
                agents = List.of();
            }
        } catch (Exception e) {
            response.addProperty("success", false);
            response.addProperty("error", e.getMessage() != null ? e.getMessage() : "Invalid request");
            sendStatusesResponse(response);
            return;
        }

        String responseSessionId = sessionId;
        if ("gemini".equals(provider)) {
            if (!this.inFlightGeminiStatusSessions.add(responseSessionId)) {
                response.addProperty("success", false);
                response.addProperty("error", "Gemini subagent status request already in progress");
                sendStatusesResponse(response);
                return;
            }
            List<GeminiSubagentHistoryLoader.StatusRequest> geminiRequests = new ArrayList<>();
            for (JsonElement element : agentArray) {
                if (element.isJsonObject()) {
                    JsonObject agent = element.getAsJsonObject();
                    geminiRequests.add(new GeminiSubagentHistoryLoader.StatusRequest(
                            getString(agent, "toolUseId"),
                            getString(agent, "agentId")
                    ));
                }
            }
            CompletableFuture.runAsync(() -> {
                try {
                    List<GeminiSubagentHistoryLoader.StatusResult> results = this.geminiLoader.loadStatuses(responseSessionId, geminiRequests);
                    JsonArray statuses = new JsonArray();
                    for (GeminiSubagentHistoryLoader.StatusResult res : results) {
                        JsonObject st = new JsonObject();
                        st.addProperty("toolUseId", res.toolUseId());
                        if (res.agentId() != null) {
                            st.addProperty("agentId", res.agentId());
                        }
                        st.addProperty("success", res.success());
                        st.addProperty("status", res.status());
                        st.addProperty("completed", res.completed());
                        if (res.resultText() != null) {
                            st.addProperty("resultText", res.resultText());
                        }
                        if (res.error() != null) {
                            st.addProperty("error", res.error());
                        }
                        statuses.add(st);
                    }
                    response.addProperty("success", true);
                    response.add("statuses", statuses);
                } catch (Exception e) {
                    LOG.warn("[SubagentHistory] Failed to load Gemini subagent statuses: " + e.getMessage());
                    response.addProperty("success", false);
                    response.addProperty("error", e.getMessage() != null ? e.getMessage() : "Unknown error");
                } finally {
                    this.inFlightGeminiStatusSessions.remove(responseSessionId);
                }
                this.sendStatusesResponse(response);
            }, AppExecutorUtil.getAppExecutorService());
            return;
        }

        if (!this.isCurrentCodexRoot(responseSessionId)) {
            return;
        }
        if (!this.inFlightCodexStatusSessions.add(responseSessionId)) {
            response.addProperty("success", false);
            response.addProperty("error", "Codex subagent status request already in progress");
            sendStatusesResponse(response);
            return;
        }
        CompletableFuture.runAsync(() -> {
            try {
                JsonArray statuses = loadStatusBatch(agents, agent -> {
                    if (!this.isCurrentCodexRoot(responseSessionId)) {
                        return pendingStatus(agent);
                    }
                    return this.readNativeSubagent(responseSessionId, agent.agentId(), false, agent.previousTurnId());
                }, batch -> this.isCurrentCodexRoot(responseSessionId)
                        ? codexLoader.loadStatuses(responseSessionId, batch) : List.of(),
                        STATUS_BATCH_TIMEOUT_MS, statusBatchOffset.getAndAdd(STATUS_PARALLELISM));
                response.addProperty("success", true);
                response.add("statuses", statuses);
            } catch (Exception e) {
                LOG.warn("[SubagentHistory] Failed to load Codex subagent statuses: " + e.getMessage());
                response.addProperty("success", false);
                response.addProperty("error", e.getMessage() != null ? e.getMessage() : "Unknown error");
            } finally {
                this.inFlightCodexStatusSessions.remove(responseSessionId);
            }
            if (this.isCurrentCodexRoot(responseSessionId)) {
                this.sendStatusesResponse(response);
            }
        }, AppExecutorUtil.getAppExecutorService());
    }

    @FunctionalInterface
    interface StatusReader {
        JsonObject read(CodexSubagentHistoryLoader.StatusRequest agent) throws Exception;
    }

    @FunctionalInterface
    interface OfflineReader {
        List<CodexSubagentHistoryLoader.StatusResult> read(List<CodexSubagentHistoryLoader.StatusRequest> batch)
                throws IOException;
    }

    private record NativeStatus(int index, JsonObject value) {}

    /** Rotate RPC submission and response together. Only an explicit null authorizes offline reads. */
    static JsonArray loadStatusBatch(List<CodexSubagentHistoryLoader.StatusRequest> agents,
                                     StatusReader reader, OfflineReader offline, long timeoutMillis, int offset)
            throws InterruptedException {
        int count = agents.size();
        if (count == 0) {
            return new JsonArray();
        }
        int start = Math.floorMod(offset, count);
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis);
        var completed = new ExecutorCompletionService<NativeStatus>(STATUS_EXECUTOR);
        List<Future<NativeStatus>> work = new ArrayList<>(count);
        JsonObject[] results = new JsonObject[count];
        List<Integer> fallback = new ArrayList<>();
        try {
            for (int i = 0; i < count; i++) {
                int index = (start + i) % count;
                work.add(completed.submit(() -> new NativeStatus(index, readStatus(agents.get(index), reader))));
            }
            int remaining = count;
            while (remaining > 0 || !fallback.isEmpty()) {
                long left = deadline - System.nanoTime();
                // Flush after a short quiet period so a stalled RPC cannot exhaust the disk read budget.
                long wait = fallback.isEmpty() ? left : Math.min(left / 2, TimeUnit.MILLISECONDS.toNanos(50));
                Future<NativeStatus> next = remaining == 0 ? null : completed.poll(wait, TimeUnit.NANOSECONDS);
                if (next == null) {
                    if (fallback.isEmpty() || left <= 0) {
                        break;
                    }
                    readOfflineStatuses(agents, fallback, results, offline, deadline);
                    fallback.clear();
                    continue;
                }
                remaining--;
                try {
                    NativeStatus status = next.get();
                    if (status.value() == null) {
                        fallback.add(status.index());
                    } else {
                        results[status.index()] = status.value();
                    }
                } catch (ExecutionException ignored) {
                    // No observation: retain pending, never authorize fallback.
                }
            }
        } finally {
            for (var future : work) {
                future.cancel(true);
            }
        }

        JsonArray statuses = new JsonArray();
        for (int i = 0; i < count; i++) {
            int index = (start + i) % count;
            var agent = agents.get(index);
            JsonObject status = results[index] != null ? results[index] : pendingStatus(agent);
            status.addProperty("toolUseId", agent.toolUseId());
            status.addProperty("agentPath", agent.agentPath());
            if (agent.nativeTaskId() != null) {
                status.addProperty("nativeTaskId", agent.nativeTaskId());
            }
            statuses.add(status);
        }
        return statuses;
    }

    private static JsonObject readStatus(CodexSubagentHistoryLoader.StatusRequest agent, StatusReader reader) {
        try {
            JsonObject status = reader.read(agent);
            if (status == null) {
                CodexSubagentHistoryLoader.validateStatusRequest(agent);
            }
            return status;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return pendingStatus(agent);
        } catch (TimeoutException timeout) {
            return pendingStatus(agent);
        } catch (Exception error) {
            return failedStatus(agent, error);
        }
    }

    private static void readOfflineStatuses(List<CodexSubagentHistoryLoader.StatusRequest> agents,
                                            List<Integer> indexes, JsonObject[] results, OfflineReader offline,
                                            long deadline) throws InterruptedException {
        var requests = indexes.stream().map(agents::get).toList();
        if (System.nanoTime() >= deadline) {
            return;
        }
        var read = AppExecutorUtil.getAppExecutorService().submit(() -> offline.read(requests));
        try {
            var rows = read.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS);
            for (int i = 0; i < Math.min(rows.size(), indexes.size()); i++) {
                results[indexes.get(i)] = toJson(rows.get(i));
            }
        } catch (TimeoutException ignored) {
            // A slow disk is not a terminal child status.
        } catch (ExecutionException error) {
            for (int index : indexes) {
                results[index] = failedStatus(agents.get(index), error.getCause());
            }
        } finally {
            read.cancel(true);
        }
    }

    private static JsonObject failedStatus(CodexSubagentHistoryLoader.StatusRequest agent, Throwable error) {
        JsonObject status = pendingStatus(agent);
        status.addProperty("status", "error");
        status.addProperty("error", error.getMessage() != null ? error.getMessage() : "Status read failed");
        return status;
    }

    private static JsonObject pendingStatus(CodexSubagentHistoryLoader.StatusRequest agent) {
        JsonObject status = new JsonObject();
        status.addProperty("toolUseId", agent.toolUseId());
        status.addProperty("agentPath", agent.agentPath());
        status.addProperty("agentId", agent.agentId());
        status.addProperty("success", false);
        status.addProperty("completed", false);
        status.addProperty("status", "running");
        return status;
    }

    private static List<CodexSubagentHistoryLoader.StatusRequest> parseStatusRequests(JsonArray agents) {
        List<CodexSubagentHistoryLoader.StatusRequest> requests = new java.util.ArrayList<>(agents.size());
        for (JsonElement element : agents) {
            if (!element.isJsonObject()) {
                throw new IllegalArgumentException("Invalid agent request");
            }
            JsonObject agent = element.getAsJsonObject();
            requests.add(new CodexSubagentHistoryLoader.StatusRequest(
                    getString(agent, "toolUseId"),
                    getString(agent, "agentPath"),
                    getString(agent, "agentId"),
                    getString(agent, "nativeTaskId"),
                    getString(agent, "nativeTaskPreviousTurnId")
            ));
        }
        return requests;
    }

    private static JsonObject toJson(CodexSubagentHistoryLoader.StatusResult result) {
        JsonObject status = new JsonObject();
        if (result.toolUseId() != null) {
            status.addProperty("toolUseId", result.toolUseId());
        }
        if (result.agentPath() != null) {
            status.addProperty("agentPath", result.agentPath());
        }
        if (result.agentId() != null) {
            status.addProperty("agentId", result.agentId());
        }
        status.addProperty("success", result.success());
        status.addProperty("completed", result.completed());
        status.addProperty("status", result.status());
        if (result.error() != null) {
            status.addProperty("error", result.error());
        }
        return status;
    }

    private void loadCodexSubagentAsync(
            String sessionId,
            String toolUseId,
            String agentPath,
            String agentId,
            JsonObject response
    ) {
        String previousTurnId = getString(response, "nativeTaskPreviousTurnId");
        String requestKey = "codex:" + sessionId + ":" + toolUseId + ":" + agentPath + ":" + agentId + ":"
                + getString(response, "nativeTaskId") + ":" + previousTurnId;
        if (!this.isCurrentCodexRoot(sessionId) || !this.inFlightCodexRequests.add(requestKey)) {
            return;
        }
        CompletableFuture.runAsync(() -> {
            try {
                JsonObject nativeResult = this.readNativeSubagent(sessionId, agentId, true, previousTurnId);
                if (nativeResult != null) {
                    for (var entry : nativeResult.entrySet()) {
                        response.add(entry.getKey(), entry.getValue());
                    }
                    if (this.isCurrentCodexRoot(sessionId)) {
                        this.sendResponse(response);
                    }
                    return;
                }
                CodexSubagentHistoryLoader.Result result = this.codexLoader.load(sessionId, toolUseId, agentPath);
                response.addProperty("success", true);
                response.addProperty("completed", result.completed());
                response.addProperty("status", result.status());
                response.addProperty("agentId", result.agentThreadId());
                response.addProperty("agentPath", result.agentPath());
                response.add("messages", result.messages());
                if (result.error() != null) {
                    response.addProperty("error", result.error());
                }
            } catch (CodexSubagentHistoryLoader.PendingException e) {
                response.addProperty("success", false);
                response.addProperty("completed", false);
                response.addProperty("status", "running");
                response.addProperty("error", e.getMessage());
            } catch (Exception e) {
                LOG.warn("[SubagentHistory] Failed to load Codex subagent log: " + e.getMessage());
                response.addProperty("success", false);
                response.addProperty("completed", false);
                response.addProperty("status", "error");
                response.addProperty("error", e.getMessage() != null ? e.getMessage() : "Unknown error");
            } finally {
                this.inFlightCodexRequests.remove(requestKey);
            }
            if (this.isCurrentCodexRoot(sessionId)) {
                this.sendResponse(response);
            }
        }, AppExecutorUtil.getAppExecutorService());
    }

    private boolean isCurrentCodexRoot(String sessionId) {
        var session = this.context.getSession();
        return session == null || java.util.Objects.equals(sessionId, session.getSessionId());
    }

    private JsonObject readNativeSubagent(String rootThreadId, String agentId, boolean includeHistory, String previousTurnId) throws Exception {
        var bridge = this.context.getCodexSDKBridge();
        if (bridge == null || agentId == null || agentId.isBlank()) {
            return null;
        }
        validateId("sessionId", rootThreadId);
        validateId("agentId", agentId);
        var session = this.context.getSession();
        JsonObject params = new JsonObject();
        params.addProperty("agentId", agentId);
        params.addProperty("includeHistory", includeHistory);
        if (previousTurnId != null) {
            params.addProperty("nativeTaskPreviousTurnId", previousTurnId);
        }
        CompletableFuture<JsonObject> read = bridge.readCodexNative("codex.readSubagent",
                session == null ? "codex" : session.getChannelId(),
                session == null ? this.context.getProject().getBasePath() : session.getCwd(), rootThreadId, params);
        JsonObject result;
        try {
            result = read.get(125, java.util.concurrent.TimeUnit.SECONDS);
        } catch (InterruptedException | java.util.concurrent.TimeoutException error) {
            read.cancel(true);
            throw error;
        }
        if (result == null || result.has("error")) {
            if (!includeHistory && result != null && "timeout".equals(getString(result, "errorCode"))) {
                throw new java.util.concurrent.TimeoutException("Subagent status is still pending");
            }
            String error = result == null ? "Native subagent returned no response" : getString(result, "error");
            if (CodexNativeHistoryReader.permitsOfflineFallback(error)) {
                return null;
            }
            throw new IllegalStateException(error);
        }
        if (includeHistory) {
            JsonArray messages = new JsonArray();
            for (JsonObject message : CodexNativeHistoryReader.normalizeMessages(result.getAsJsonArray("messages"), agentId)) {
                messages.add(message);
            }
            result.add("messages", messages);
        }
        return result;
    }

    private JsonObject parseRequest(String content) {
        if (content == null || content.trim().isEmpty()) {
            return new JsonObject();
        }
        return JsonParser.parseString(content).getAsJsonObject();
    }

    private static String getString(JsonObject object, String key) {
        if (object == null || !object.has(key) || object.get(key).isJsonNull()) {
            return null;
        }
        return object.get(key).getAsString();
    }

    private static void validateId(String name, String value) {
        if (value == null || value.isEmpty() || !SAFE_ID.matcher(value).matches()) {
            throw new IllegalArgumentException("Invalid " + name);
        }
    }

    private static void validateRequestId(String value) {
        if (value == null || !SAFE_REQUEST_ID.matcher(value).matches()) {
            throw new IllegalArgumentException("Invalid requestId");
        }
    }

    private Path resolveSubagentFile(String sessionId, String agentId) {
        validateId("agentId", agentId);
        List<String> projectKeys = projectKeys();
        for (String projectKey : projectKeys) {
            Path file = ClaudeConfigDir.current().resolve("projects").resolve(projectKey)
                    .resolve(sessionId)
                    .resolve("subagents")
                    .resolve("agent-" + agentId + ".jsonl")
                    .normalize();
            if (Files.isRegularFile(file)) {
                return file;
            }
        }
        return ClaudeConfigDir.current().resolve("projects").resolve(projectKeys.get(0))
                .resolve(sessionId)
                .resolve("subagents")
                .resolve("agent-" + agentId + ".jsonl")
                .normalize();
    }

    private Path resolveSubagentFileByDescription(String sessionId, String description) throws IOException {
        if (description == null || description.isEmpty()) {
            throw new IllegalArgumentException("Missing agentId and description");
        }

        List<Path> subagentsDirs = new ArrayList<>();
        for (String projectKey : projectKeys()) {
            Path subagentsDir = ClaudeConfigDir.current().resolve("projects").resolve(projectKey)
                    .resolve(sessionId)
                    .resolve("subagents")
                    .normalize();
            if (Files.isDirectory(subagentsDir)) {
                subagentsDirs.add(subagentsDir);
            }
        }
        if (subagentsDirs.isEmpty()) {
            return ClaudeConfigDir.current().resolve("projects").resolve(projectKeys().get(0))
                    .resolve(sessionId)
                    .resolve("subagents")
                    .resolve("missing.jsonl");
        }

        List<Path> metaFiles = new ArrayList<>();
        for (Path subagentsDir : subagentsDirs) {
            try (Stream<Path> stream = Files.list(subagentsDir)) {
                stream.filter(path -> path.getFileName().toString().endsWith(".meta.json"))
                        .filter(path -> description.equals(readDescription(path)))
                        .forEach(metaFiles::add);
            }
        }
        return metaFiles.stream()
                .max(Comparator.comparingLong(this::lastModifiedMillis))
                .map(this::metaToJsonl)
                .orElse(subagentsDirs.get(0).resolve("missing.jsonl"));
    }

    private String readDescription(Path metaFile) {
        try {
            JsonObject meta = JsonParser.parseString(Files.readString(metaFile, StandardCharsets.UTF_8)).getAsJsonObject();
            return getString(meta, "description");
        } catch (Exception e) {
            return null;
        }
    }

    private long lastModifiedMillis(Path path) {
        try {
            return Files.getLastModifiedTime(path).toMillis();
        } catch (IOException e) {
            return 0L;
        }
    }

    private Path metaToJsonl(Path metaFile) {
        String name = metaFile.getFileName().toString().replaceFirst("\\.meta\\.json$", ".jsonl");
        return metaFile.resolveSibling(name);
    }

    private String extractAgentId(Path jsonlFile) {
        String name = jsonlFile.getFileName().toString();
        if (name.startsWith("agent-") && name.endsWith(".jsonl")) {
            return name.substring("agent-".length(), name.length() - ".jsonl".length());
        }
        return null;
    }

    private List<String> projectKeys() {
        String rawPath = context.getProject().getBasePath();
        String nodePath = NodeDetector.getInstance().getCachedNodePath();
        String basePath = NodeDetector.isWslPath(nodePath) ? NodeDetector.convertToWslPath(rawPath) : rawPath;
        if (basePath == null || basePath.isEmpty()) {
            throw new IllegalStateException("Project base path is null");
        }
        return PathUtils.getSanitizedPathCandidates(basePath);
    }

    /**
     * Return the preferred project key for callers that only need one location.
     *
     * <p>The single-key method remains as a compatibility seam for existing tests and
     * integrations; subagent lookup uses {@link #projectKeys()} to support legacy paths.
     *
     * @return the canonical project key
     */
    private String projectKey() {
        return projectKeys().get(0);
    }

    /**
     * Signals that a transcript's last line is still being written.
     *
     * <p>Distinct from a read failure: the subagent is mid-append, so the caller
     * reports it as still running and lets the next poll retry, instead of
     * surfacing an error for a healthy subagent.</p>
     */
    static class TranscriptIncompleteException extends IOException {

        private static final long serialVersionUID = 1L;

        /**
         * Creates an exception for a transcript whose writer is mid-append.
         *
         * @param message description of the incomplete state
         */
        TranscriptIncompleteException(String message) {
            super(message);
        }
    }

    /**
     * Read a JSONL subagent transcript, skipping interior corruption but refusing
     * a transcript whose last line is torn.
     *
     * <p>Package-private and static so the torn-tail decision is unit-testable
     * without a HandlerContext.</p>
     *
     * @param file transcript to read
     * @return the initial task prompt and latest records, capped at {@link #MAX_JSONL_LINES}
     * @throws IOException when the writer is still mid-append
     */
    static JsonArray readJsonl(Path file) throws IOException {
        return readTranscript(file).messages();
    }

    /** A bounded transcript retains the original Task prompt and identifies omitted middle records. */
    record TranscriptRead(JsonArray messages, long omittedRecords) { }

    static TranscriptRead readTranscript(Path file) throws IOException {
        java.util.ArrayDeque<JsonElement> recentRecords = new java.util.ArrayDeque<>();
        JsonElement initialPrompt = null;
        long initialPromptIndex = -1;
        long parsedRecords = 0;
        // True while the most recent non-blank line failed to parse. A valid line
        // clears it, so this ends up describing the LAST non-blank line alone —
        // which is exactly what a torn tail is: only a malformed final line means
        // the writer is still mid-append. Interior corruption followed by valid
        // lines clears the flag and must not block reads forever, since retries
        // would re-read the same permanently damaged bytes.
        boolean tailMalformed = false;
        // Retain the tail so long-running native workflows keep their newest output
        // and terminal assistant message. A deque bounds memory without shifting
        // 50,000 elements for every additional record. Every line still participates
        // in the torn-tail check.
        // Decode with REPLACE, not Files.lines' REPORT: a mid-append read whose write
        // boundary splits a multi-byte UTF-8 character (CJK text, emoji) must degrade
        // to an unparseable last line — i.e. the torn-tail path below — instead of
        // throwing UncheckedIOException, which the caller cannot tell from a genuine
        // read failure and would surface as an error banner on a healthy subagent.
        // This mirrors the Node bridge, whose utf8 decoding emits U+FFFD.
        try (BufferedReader reader = newBufferedLenientReader(file)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) {
                    continue;
                }
                try {
                    JsonElement parsed = JsonParser.parseString(line);
                    tailMalformed = false;
                    if (initialPrompt == null && isInitialTaskPrompt(parsed)) {
                        initialPrompt = parsed;
                        initialPromptIndex = parsedRecords;
                    }
                    parsedRecords++;
                    if (recentRecords.size() == MAX_JSONL_LINES) {
                        recentRecords.removeFirst();
                    }
                    recentRecords.addLast(parsed);
                } catch (JsonSyntaxException e) {
                    tailMalformed = true;
                    LOG.warn("Malformed JSONL line in subagent history: " + e.getMessage());
                }
            }
        }
        boolean restoreInitialPrompt = initialPrompt != null && initialPromptIndex < parsedRecords - recentRecords.size();
        if (restoreInitialPrompt && recentRecords.size() == MAX_JSONL_LINES) {
            recentRecords.removeFirst();
        }
        JsonArray messages = new JsonArray(recentRecords.size());
        if (restoreInitialPrompt) {
            messages.add(initialPrompt);
        }
        recentRecords.forEach(messages::add);
        TranscriptRead transcript = new TranscriptRead(messages, parsedRecords - messages.size());
        if (tailMalformed) {
            // A live writer finishes its mid-append line within milliseconds. If the
            // file has not changed beyond the grace window, the writer is gone and
            // the tail will never heal: serve the parseable prefix (the interior
            // corruption policy) instead of reporting "running" forever.
            if (isStaleTornTail(file)) {
                LOG.warn("Serving subagent history with a permanently torn tail (writer inactive): " + file);
                return transcript;
            }
            throw new TranscriptIncompleteException(
                    "Subagent history is incomplete; retry after the history writer finishes");
        }
        return transcript;
    }

    private static boolean isInitialTaskPrompt(JsonElement record) {
        if (!record.isJsonObject()) {
            return false;
        }
        JsonObject object = record.getAsJsonObject();
        if (!object.has("type") || !object.get("type").isJsonPrimitive()
                || !"user".equals(object.get("type").getAsString())
                || object.has("isMeta") && object.get("isMeta").isJsonPrimitive() && object.get("isMeta").getAsBoolean()
                || !object.has("message") || !object.get("message").isJsonObject()) {
            return false;
        }
        JsonElement content = object.getAsJsonObject("message").get("content");
        if (content == null) {
            return false;
        }
        if (content.isJsonPrimitive()) {
            return content.getAsJsonPrimitive().isString() && !content.getAsString().isBlank();
        }
        if (content.isJsonArray()) {
            for (JsonElement element : content.getAsJsonArray()) {
                if (element.isJsonObject()) {
                    JsonObject block = element.getAsJsonObject();
                    if (block.has("type") && block.get("type").isJsonPrimitive()
                            && "text".equals(block.get("type").getAsString()) && block.has("text")
                            && block.get("text").isJsonPrimitive() && !block.get("text").getAsString().isBlank()) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    /**
     * Open a reader whose UTF-8 decoder replaces malformed input with U+FFFD
     * instead of throwing.
     */
    private static BufferedReader newBufferedLenientReader(Path file) throws IOException {
        return new BufferedReader(new InputStreamReader(Files.newInputStream(file),
                StandardCharsets.UTF_8.newDecoder()
                        .onMalformedInput(CodingErrorAction.REPLACE)
                        .onUnmappableCharacter(CodingErrorAction.REPLACE)));
    }

    /**
     * Return whether a torn tail has outlived {@link #TORN_TAIL_GRACE_MS}, meaning
     * the writer is presumed dead. An unreadable timestamp fails safe: keep
     * reporting the transcript as incomplete.
     */
    private static boolean isStaleTornTail(Path file) {
        try {
            long ageMs = System.currentTimeMillis() - Files.getLastModifiedTime(file).toMillis();
            return ageMs > TORN_TAIL_GRACE_MS;
        } catch (IOException e) {
            return false;
        }
    }

    static boolean hasCompleted(JsonArray messages) {
        for (int i = messages.size() - 1; i >= 0; i--) {
            if (!messages.get(i).isJsonObject()) {
                continue;
            }
            JsonObject record = messages.get(i).getAsJsonObject();
            if (!"assistant".equals(getString(record, "type"))
                    || !record.has("message") || !record.get("message").isJsonObject()) {
                continue;
            }
            JsonObject message = record.getAsJsonObject("message");
            String stopReason = getString(message, "stop_reason");
            // The sidechain's last assistant stop_reason is the only persisted
            // completion signal (task_notification is a live event, not stored).
            // tool_use means the agent is still mid-turn (waiting on a tool
            // result); a null/missing value means streaming/incomplete. Any
            // other value (end_turn, stop_sequence, max_tokens, pause_turn,
            // refusal) means the agent's turn ended - treat it as terminal so
            // the UI does not stay stuck on "running" after a max_tokens or
            // refusal termination, which would reproduce the bug this fixes.
            return stopReason != null && !"tool_use".equals(stopReason);
        }
        return false;
    }

    private void sendResponse(JsonObject response) {
        if (context.getProject() == null || context.getProject().isDisposed()) {
            return;
        }
        String responseJson = GSON.toJson(response);
        String payload = JsUtils.escapeJs(responseJson);
        if (payload.length() <= HistoryPayloadSplitter.HISTORY_BATCH_TARGET_CHAR_LIMIT) {
            context.callJavaScript("onSubagentHistoryLoaded", payload);
            return;
        }

        String transferId = UUID.randomUUID().toString();
        List<String> chunks = HistoryPayloadSplitter.splitHistoryPayload(responseJson);
        for (int i = 0; i < chunks.size(); i++) {
            context.callJavaScript(
                    "onSubagentHistoryChunk",
                    transferId,
                    JsUtils.escapeJs(chunks.get(i)),
                    String.valueOf(i == chunks.size() - 1)
            );
        }
    }

    private void sendStatusesResponse(JsonObject response) {
        if (context.getProject() == null || context.getProject().isDisposed()) {
            return;
        }
        context.callJavaScript("onSubagentStatusesLoaded", JsUtils.escapeJs(GSON.toJson(response)));
    }
}
