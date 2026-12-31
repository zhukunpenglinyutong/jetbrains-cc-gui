package com.github.claudecodegui.provider.claude;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SteerReceiptMapper;
import com.github.claudecodegui.model.NodeDetectionResult;
import com.github.claudecodegui.provider.common.BaseSDKBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.provider.common.SDKResult;

import java.io.File;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Claude Agent SDK bridge.
 * Handles Java to Node.js SDK communication, supports async and streaming responses.
 */
public class ClaudeSDKBridge extends BaseSDKBridge {

    // Native turns can wait for hours. Keep their blocking waits and Stop control
    // off the shared ForkJoinPool so low-core hosts can always interrupt a turn.
    private static final java.util.concurrent.ExecutorService CLAUDE_EXECUTOR =
            java.util.concurrent.Executors.newCachedThreadPool(task -> {
                Thread thread = new Thread(task, "ClaudeBridge-worker");
                thread.setDaemon(true);
                return thread;
            });

    public static java.util.concurrent.Executor claudeExecutor() {
        return CLAUDE_EXECUTOR;
    }

    private final ClaudeStreamAdapter streamAdapter;
    private final ClaudeRequestParamsBuilder requestParamsBuilder;
    private final ClaudeJsonOutputExtractor jsonOutputExtractor;
    private final ClaudeDaemonCoordinator daemonCoordinator;
    private final ClaudeProcessInvoker processInvoker;
    private final ClaudeQueryExecutor queryExecutor;
    private final ClaudeSessionQueryService sessionQueryService;
    private final ClaudeMcpQueryService mcpQueryService;
    private final ClaudeRewindService rewindService;
    private final ClaudeDaemonRequestExecutor daemonRequestExecutor;

    public ClaudeSDKBridge() {
        super(ClaudeSDKBridge.class);

        // Shared dependencies extracted once to avoid repeated lambda allocation
        java.util.function.Supplier<File> sdkDirSupplier = () -> getDirectoryResolver().findSdkDir();

        this.streamAdapter = new ClaudeStreamAdapter(gson);
        this.requestParamsBuilder = new ClaudeRequestParamsBuilder(gson);
        this.jsonOutputExtractor = new ClaudeJsonOutputExtractor();
        ClaudeLogSanitizer logSanitizer = new ClaudeLogSanitizer();

        this.daemonCoordinator = new ClaudeDaemonCoordinator(
                LOG, nodeDetector, this::getDirectoryResolver, envConfigurator
        );
        this.processInvoker = new ClaudeProcessInvoker(
                LOG, gson, nodeDetector, sdkDirSupplier, processManager,
                envConfigurator, requestParamsBuilder, logSanitizer, streamAdapter
        );
        this.queryExecutor = new ClaudeQueryExecutor(
                gson, nodeDetector, sdkDirSupplier, processManager,
                envConfigurator, jsonOutputExtractor
        );
        this.sessionQueryService = new ClaudeSessionQueryService(
                LOG, gson, nodeDetector, sdkDirSupplier, processManager,
                envConfigurator, jsonOutputExtractor
        );
        this.mcpQueryService = new ClaudeMcpQueryService(
                LOG, gson, nodeDetector, sdkDirSupplier, processManager,
                envConfigurator, jsonOutputExtractor
        );
        this.rewindService = new ClaudeRewindService(
                LOG, gson, nodeDetector, sdkDirSupplier, processManager,
                envConfigurator, jsonOutputExtractor
        );
        this.daemonRequestExecutor = new ClaudeDaemonRequestExecutor(
                LOG, requestParamsBuilder, streamAdapter, jsonOutputExtractor
        );
    }

    public void setProjectTrustSupplier(java.util.function.Predicate<String> projectTrust) {
        requestParamsBuilder.setProjectTrust(projectTrust);
    }

    public void setSessionSupplierResolver(java.util.function.Supplier<String> resolver) {
        this.requestParamsBuilder.setSessionSupplierResolver(resolver);
    }

    /**
     * Resolves the SSH connection the session's Claude CLI runs on, password included,
     * or null for this machine. Called for every request that may start a runtime.
     */
    public void setRemoteTargetResolver(java.util.concurrent.Callable<JsonObject> resolver) {
        this.requestParamsBuilder.setRemoteTargetResolver(() -> {
            try {
                return resolver.call();
            } catch (java.io.IOException | RuntimeException e) {
                throw e;
            } catch (Exception e) {
                throw new java.io.IOException(e.getMessage(), e);
            }
        });
    }

    /**
     * "Test connection" for an SSH connection: the daemon connects, enters the remote
     * folder and asks the remote CLI for its version.
     *
     * @param remoteTarget the {@code remoteTarget} request parameter, password included
     * @return {@code {success, version?, error?}}
     */
    public CompletableFuture<JsonObject> testRemoteConnection(JsonObject remoteTarget) {
        DaemonBridge db = this.daemonCoordinator.getDaemonBridge();
        if (db == null) {
            JsonObject error = new JsonObject();
            error.addProperty("success", false);
            error.addProperty("error", "The background bridge is not running yet. Try again in a few seconds.");
            return CompletableFuture.completedFuture(error);
        }
        JsonObject params = new JsonObject();
        params.add("remoteTarget", remoteTarget);
        AtomicReference<JsonObject> resultRef = new AtomicReference<>();
        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();
        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override
            public void onLine(String line) {
                try {
                    JsonObject parsed = ClaudeSDKBridge.this.gson.fromJson(line, JsonObject.class);
                    if (parsed != null && parsed.has("success")) {
                        resultRef.set(parsed);
                    }
                } catch (Exception ignored) {
                }
            }
            @Override
            public void onStderr(String text) { }
            @Override
            public void onError(String error) {
                JsonObject err = new JsonObject();
                err.addProperty("success", false);
                err.addProperty("error", error);
                resultFuture.complete(err);
            }
            @Override
            public void onComplete(boolean success) {
                JsonObject result = resultRef.get();
                if (result == null) {
                    result = new JsonObject();
                    result.addProperty("success", false);
                    result.addProperty("error", "No response from the connection test.");
                }
                resultFuture.complete(result);
            }
        };
        try {
            db.sendCommand("claude.testRemote", params, callback);
        } catch (Exception e) {
            callback.onError(e.getMessage());
        }
        return resultFuture.completeOnTimeout(timeoutResult(), 60, TimeUnit.SECONDS);
    }

    private static JsonObject timeoutResult() {
        JsonObject err = new JsonObject();
        err.addProperty("success", false);
        err.addProperty("error", "The connection test timed out.");
        return err;
    }

    /**
     * Register a listener for custom daemon events (e.g., AI title generation).
     * Multiple listeners may coexist; callers MUST pair this with
     * {@link #removeDaemonEventListener} on disposal to avoid leaks.
     */
    public void addDaemonEventListener(DaemonBridge.DaemonEventListener listener) {
        this.daemonCoordinator.addDaemonEventListener(listener);
    }

    /**
     * Unregister a previously added daemon event listener.
     */
    public void removeDaemonEventListener(DaemonBridge.DaemonEventListener listener) {
        this.daemonCoordinator.removeDaemonEventListener(listener);
    }

    /**
     * Call after the Claude SDK on disk is installed or updated, or after another input a daemon
     * reads only at launch changes (the Claude config directory). Every Claude daemon in the IDE
     * keeps what it loaded, so each one restarts before its next request, never in the middle of one.
     */
    public static void markSdkChanged() {
        ClaudeDaemonCoordinator.markSdkChanged();
    }

    /**
     * Shut down the daemon process.
     */
    public void shutdownDaemon() {
        daemonCoordinator.shutdownDaemon();
    }

    /**
     * Returns the currently active daemon bridge (or null if no daemon is running).
     * Read-only access for the Node process management panel — do not start/stop
     * via this reference; use shutdownDaemon() or sendCommand() through the bridge instead.
     */
    public DaemonBridge getCurrentDaemonBridgeForInspection() {
        return daemonCoordinator.getCurrentDaemonBridge();
    }

    /** Replay native follow-up activity without starting a process for an idle transcript. */
    public void replayFollowUpActivity(String sessionId, String runtimeSessionEpoch, Consumer<Boolean> enqueue) {
        DaemonBridge daemon = this.daemonCoordinator.getCurrentDaemonBridge();
        if (daemon == null) {
            enqueue.accept(false);
        } else {
            daemon.replayClaudeFollowUpActivity(sessionId, runtimeSessionEpoch, enqueue);
        }
    }

    public void prewarmDaemonAsync(String cwd) {
        prewarmDaemonAsync(cwd, null);
    }

    /**
     * Prewarm daemon asynchronously to reduce first-message latency.
     */
    public void prewarmDaemonAsync(String cwd, String runtimeSessionEpoch) {
        prewarmDaemonAsync(cwd, runtimeSessionEpoch, null);
    }

    /**
     * Prewarm daemon asynchronously for a specific session.
     * Creates a runtime that loads the session's context via --resume.
     *
     * @param cwd Working directory
     * @param runtimeSessionEpoch Session epoch for cache invalidation
     * @param sessionId The historical session ID to resume
     */
    public void prewarmDaemonAsync(String cwd, String runtimeSessionEpoch, String sessionId) {
        ClaudeRequestParamsBuilder.RequestCwd requestCwd = resolveRequestCwd(cwd);
        daemonCoordinator.prewarmDaemonAsync(requestCwd.nodeCwd(), runtimeSessionEpoch, sessionId,
                requestCwd.projectTrusted());
    }

    public void resetPersistentRuntime(String runtimeSessionEpoch) {
        daemonCoordinator.resetPersistentRuntime(runtimeSessionEpoch);
    }

    @Override
    public void cleanupAllProcesses() {
        shutdownDaemon();
        super.cleanupAllProcesses();
    }

    /**
     * Interrupt a channel. In daemon mode, sends an abort command to cancel the
     * active request. Also delegates to ProcessManager for per-process fallback.
     */
    @Override
    public void interruptChannel(String channelId) {
        DaemonBridge db = daemonCoordinator.getCurrentDaemonBridge();
        if (db != null && db.isAlive()) {
            LOG.info("[ClaudeSDKBridge] Sending daemon abort for channel: " + channelId);
            try {
                db.sendAbort();
            } catch (Exception e) {
                LOG.error("[ClaudeSDKBridge] Daemon abort failed: " + e.getMessage());
            }
        }
        // Also try per-process interrupt (covers per-process fallback mode)
        super.interruptChannel(channelId);
    }

    /** Stops the captured native runtime, including workflows running between foreground turns. */
    public void interruptChannel(String channelId, String sessionId, String runtimeSessionEpoch) {
        DaemonBridge db = daemonCoordinator.getCurrentDaemonBridge();
        try {
            if (db != null && db.isAlive()) {
                JsonObject params = new JsonObject();
                params.addProperty("sessionId", sessionId);
                params.addProperty("runtimeSessionEpoch", runtimeSessionEpoch);
                Boolean acknowledged = db.sendCommand("claude.abortTurn", params, new DaemonBridge.DaemonOutputCallback() {
                    @Override public void onLine(String line) { }
                    @Override public void onStderr(String text) { }
                    @Override public void onError(String error) { LOG.warn("[ClaudeSDKBridge] Abort failed: " + error); }
                    @Override public void onComplete(boolean success) { }
                }).orTimeout(10, java.util.concurrent.TimeUnit.SECONDS).join();
                // An already-retired runtime is a successful control no-op. The original
                // send's terminal event, not this control Boolean, proves cancellation.
                if (!Boolean.TRUE.equals(acknowledged)) {
                    throw new IllegalStateException("Claude runtime could not be interrupted");
                }
            }
        } finally {
            // Per-process fallback retains its channel-scoped process ownership.
            super.interruptChannel(channelId);
        }
    }

    // ============================================================================
    // Abstract method implementations
    // ============================================================================

    @Override
    protected String getProviderName() {
        return "claude";
    }

    @Override
    protected void configureProviderEnv(Map<String, String> env, String stdinJson) {
        env.put("CLAUDE_USE_STDIN", "true");
    }

    @Override
    protected void processOutputLine(
            String line,
            MessageCallback callback,
            SDKResult result,
            StringBuilder assistantContent,
            AtomicBoolean hadSendError,
            AtomicReference<String> lastNodeError
    ) {
        if (line.startsWith("[STDIN_ERROR]")
                || line.startsWith("[STDIN_PARSE_ERROR]")
                || line.startsWith("[GET_SESSION_ERROR]")
                || line.startsWith("[PERSIST_ERROR]")) {
            LOG.warn("[Node.js ERROR] " + line);
        }
        streamAdapter.processOutputLine(line, callback, result, assistantContent, hadSendError, lastNodeError);
    }

    // ============================================================================
    // Node.js detection methods (Claude-specific extensions)
    // ============================================================================

    /**
     * Detect Node.js and return detailed results.
     */
    public NodeDetectionResult detectNodeWithDetails() {
        return nodeDetector.detectNodeWithDetails();
    }

    /**
     * Clear Node.js detection cache.
     */
    public void clearNodeCache() {
        nodeDetector.clearCache();
    }

    /**
     * Verify Node.js path and return version.
     */
    public String verifyNodePath(String path) {
        return nodeDetector.verifyNodePath(path);
    }

    /**
     * Get cached Node.js version.
     */
    public String getCachedNodeVersion() {
        return nodeDetector.getCachedNodeVersion();
    }

    /**
     * Get cached Node.js path.
     */
    public String getCachedNodePath() {
        return nodeDetector.getCachedNodePath();
    }

    /**
     * Verify and cache Node.js path.
     */
    public NodeDetectionResult verifyAndCacheNodePath(String path) {
        return nodeDetector.verifyAndCacheNodePath(path);
    }

    // ============================================================================
    // Bridge directory methods
    // ============================================================================

    /**
     * Set claude-bridge directory path manually.
     */
    public void setSdkTestDir(String path) {
        getDirectoryResolver().setSdkDir(path);
    }

    /**
     * Get current claude-bridge directory.
     */
    public File getSdkTestDir() {
        return getDirectoryResolver().getSdkDir();
    }

    // ============================================================================
    // Sync query methods (Claude-specific)
    // ============================================================================

    /**
     * Execute query synchronously (blocking).
     */
    public SDKResult executeQuerySync(String prompt) {
        return executeQuerySync(prompt, 60);
    }

    /**
     * Execute query synchronously with timeout.
     */
    public SDKResult executeQuerySync(String prompt, int timeoutSeconds) {
        return queryExecutor.executeQuerySync(prompt, timeoutSeconds);
    }

    /**
     * Execute query asynchronously.
     */
    public CompletableFuture<SDKResult> executeQueryAsync(String prompt) {
        return queryExecutor.executeQueryAsync(prompt);
    }

    /**
     * Execute query with streaming.
     */
    public CompletableFuture<SDKResult> executeQueryStream(String prompt, MessageCallback callback) {
        return queryExecutor.executeQueryStream(prompt, callback);
    }

    // ============================================================================
    // Multi-turn interaction support
    // ============================================================================

    /**
     * Send message in existing channel (streaming response).
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String sessionId,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            MessageCallback callback
    ) {
        return sendMessage(channelId, message, sessionId, null, cwd, attachments, null, null, null, null, null, false, callback);
    }

    /**
     * Send message in existing channel (streaming response, with permission mode and model selection).
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String sessionId,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            JsonObject openedFiles,
            String agentPrompt,
            MessageCallback callback
    ) {
        return sendMessage(channelId, message, sessionId, null, cwd, attachments, permissionMode, model, openedFiles, agentPrompt, null, false, callback);
    }

    /**
     * Send message in existing channel (streaming response, with all options including streaming flag).
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String sessionId,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            JsonObject openedFiles,
            String agentPrompt,
            Boolean streaming,
            MessageCallback callback
    ) {
        return sendMessage(channelId, message, sessionId, null, cwd, attachments, permissionMode, model, openedFiles, agentPrompt, streaming, false, callback);
    }

    /**
     * Send message in existing channel (streaming response, with all options including streaming flag and disableThinking).
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String sessionId,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            JsonObject openedFiles,
            String agentPrompt,
            Boolean streaming,
            Boolean disableThinking,
            MessageCallback callback
    ) {
        return sendMessage(channelId, message, sessionId, null, cwd, attachments, permissionMode,
                model, openedFiles, agentPrompt, streaming, disableThinking, callback);
    }

    /**
     * Send message in existing channel (streaming response, with all options including streaming flag and disableThinking).
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String sessionId,
            String runtimeSessionEpoch,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            JsonObject openedFiles,
            String agentPrompt,
            Boolean streaming,
            Boolean disableThinking,
            MessageCallback callback
    ) {
        return sendMessage(channelId, message, sessionId, runtimeSessionEpoch, cwd, attachments, permissionMode,
                model, openedFiles, agentPrompt, streaming, disableThinking, null, callback);
    }

    /**
     * Send message in existing channel (streaming response, with all options including streaming flag, disableThinking, and reasoningEffort).
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String sessionId,
            String runtimeSessionEpoch,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            JsonObject openedFiles,
            String agentPrompt,
            Boolean streaming,
            Boolean disableThinking,
            String reasoningEffort,
            MessageCallback callback
    ) {
        return sendMessage(channelId, message, sessionId, runtimeSessionEpoch, cwd, attachments,
                permissionMode, model, openedFiles, agentPrompt, streaming, disableThinking,
                reasoningEffort, false, callback);
    }

    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String sessionId,
            String runtimeSessionEpoch,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            JsonObject openedFiles,
            String agentPrompt,
            Boolean streaming,
            Boolean disableThinking,
            String reasoningEffort,
            boolean ultracode,
            MessageCallback callback
    ) {
        ClaudeRequestParamsBuilder.RequestCwd requestCwd = resolveRequestCwd(cwd);
        String normalizedCwd = requestCwd.nodeCwd();
        boolean projectTrusted = requestCwd.projectTrusted();

        // Try daemon mode first (avoids per-request Node.js process spawning)
        DaemonBridge db = daemonCoordinator.getDaemonBridge();
        if (db != null) {
            return sendMessageViaDaemon(db, channelId, message, sessionId, runtimeSessionEpoch, normalizedCwd,
                    attachments, permissionMode, model, openedFiles, agentPrompt,
                    streaming, disableThinking, reasoningEffort, ultracode, projectTrusted, callback);
        }

        // The per-process script has no SSH launcher: it would silently run the CLI here.
        String remoteRefusal = remoteSessionRefusal();
        if (remoteRefusal != null) {
            SDKResult refused = new SDKResult();
            refused.success = false;
            refused.error = remoteRefusal;
            callback.onError(remoteRefusal);
            return CompletableFuture.completedFuture(refused);
        }

        // Fallback: per-process mode (spawns a new Node.js process per request)
        LOG.info("[ClaudeSDKBridge] Using per-process mode (daemon not available)");
        return processInvoker.sendMessage(
                channelId,
                message,
                sessionId,
                runtimeSessionEpoch,
                normalizedCwd,
                attachments,
                permissionMode,
                model,
                openedFiles,
                agentPrompt,
                streaming,
                disableThinking,
                reasoningEffort,
                ultracode,
                projectTrusted,
                callback
        );
    }

    /**
     * Get session history messages.
     */
    public List<JsonObject> getSessionMessages(String sessionId, String cwd) {
        return sessionQueryService.getSessionMessages(sessionId, cwd);
    }

    /**
     * Get a paginated page of session history messages.
     * Returns null on failure; the caller should fall back to getSessionMessages.
     */
    public JsonObject getSessionMessagesPage(String sessionId, String cwd, Integer beforeTurn, int limit) {
        return sessionQueryService.getSessionMessagesPage(sessionId, cwd, beforeTurn, limit);
    }

    public JsonObject getSessionMessagesPage(String sessionId, String cwd, Integer beforeTurn, int limit,
                                             BooleanSupplier cancellation) {
        return sessionQueryService.getSessionMessagesPage(sessionId, cwd, beforeTurn, limit, cancellation);
    }

    public List<JsonObject> getSessionMessages(String sessionId, String cwd, BooleanSupplier cancellation) {
        return sessionQueryService.getSessionMessages(sessionId, cwd, cancellation);
    }

    public JsonObject getLatestClaudeUserMessage(String sessionId, String cwd) {
        return sessionQueryService.getLatestUserMessage(sessionId, cwd);
    }

    /**
     * Get MCP server connection status.
     */
    public CompletableFuture<List<JsonObject>> getMcpServerStatus(String cwd) {
        ClaudeRequestParamsBuilder.RequestCwd requestCwd = resolveRequestCwd(cwd);
        return mcpQueryService.getMcpServerStatus(requestCwd.nodeCwd(), requestCwd.projectTrusted());
    }

    /**
     * Get MCP server tools list.
     */
    public CompletableFuture<JsonObject> getMcpServerTools(String serverId) {
        return mcpQueryService.getMcpServerTools(serverId, null, false);
    }

    /**
     * Get MCP server tools list with working directory for project-specific config resolution.
     */
    public CompletableFuture<JsonObject> getMcpServerTools(String serverId, String cwd) {
        ClaudeRequestParamsBuilder.RequestCwd requestCwd = resolveRequestCwd(cwd);
        return mcpQueryService.getMcpServerTools(serverId, requestCwd.nodeCwd(), requestCwd.projectTrusted());
    }

    // ============================================================================
    // Rewind files support
    // ============================================================================

    /**
     * Rewind files to a specific user message state.
     * Uses the SDK's rewindFiles() API to restore files to their state at a given message.
     *
     * @param sessionId The session ID
     * @param userMessageId The user message UUID to rewind to
     * @param cwd Working directory for the session
     * @return CompletableFuture with the result
     */
    public CompletableFuture<JsonObject> rewindFiles(String sessionId, String userMessageId, String cwd) {
        // Rewind restores local files from a local checkpoint; a remote session has neither.
        boolean remote;
        try {
            remote = requestParamsBuilder.resolveRemoteTarget() != null;
        } catch (IllegalStateException e) {
            remote = true;
        }
        if (remote) {
            JsonObject response = new JsonObject();
            response.addProperty("success", false);
            response.addProperty("error", "Rewinding files is not available for sessions on an SSH connection.");
            return CompletableFuture.completedFuture(response);
        }
        return rewindService.rewindFiles(sessionId, userMessageId, cwd);
    }

    public CompletableFuture<JsonObject> rewindFiles(String sessionId, String userMessageId) {
        return rewindFiles(sessionId, userMessageId, null);
    }

    // ============================================================================
    // Context usage query
    // ============================================================================

    /**
     * Get context window usage breakdown from the active Claude runtime.
     * Calls the SDK's getContextUsage() API via the daemon process.
     *
     * @param sessionId The session ID to query context for
     * @param cwd Working directory
     * @param model The model ID to use for the runtime (e.g., "claude-opus-4-8")
     * @return CompletableFuture with context usage data as JsonObject
     */
    public CompletableFuture<JsonObject> getContextUsage(String sessionId, String cwd, String model) {
        DaemonBridge db = this.daemonCoordinator.getDaemonBridge();
        if (db == null) {
            JsonObject error = new JsonObject();
            error.addProperty("success", false);
            error.addProperty("error", "Daemon not available. Context usage requires daemon mode.");
            return CompletableFuture.completedFuture(error);
        }

        ClaudeRequestParamsBuilder.RequestCwd requestCwd = resolveRequestCwd(cwd);
        JsonObject params = buildContextUsageParams(sessionId, requestCwd, model);
        this.requestParamsBuilder.addSessionSupplier(params);
        try {
            this.requestParamsBuilder.addRemoteTarget(params);
        } catch (IllegalStateException e) {
            JsonObject error = new JsonObject();
            error.addProperty("success", false);
            error.addProperty("error", e.getMessage());
            return CompletableFuture.completedFuture(error);
        }

        AtomicReference<JsonObject> resultRef = new AtomicReference<>();
        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();

        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override
            public void onLine(String line) {
                try {
                    JsonObject parsed = ClaudeSDKBridge.this.gson.fromJson(line, JsonObject.class);
                    resultRef.set(parsed);
                } catch (Exception ignored) {
                }
            }
            @Override
            public void onStderr(String text) { }
            @Override
            public void onError(String error) {
                if (!resultFuture.isDone()) {
                    JsonObject err = new JsonObject();
                    err.addProperty("success", false);
                    err.addProperty("error", error);
                    resultFuture.complete(err);
                }
            }
            @Override
            public void onComplete(boolean success) {
                if (!resultFuture.isDone()) {
                    if (success) {
                        JsonObject result = resultRef.get();
                        if (result != null) {
                            resultFuture.complete(result);
                        } else {
                            JsonObject err = new JsonObject();
                            err.addProperty("success", false);
                            err.addProperty("error", "No response received");
                            resultFuture.complete(err);
                        }
                    } else {
                        JsonObject err = new JsonObject();
                        err.addProperty("success", false);
                        err.addProperty("error", "getContextUsage command failed");
                        resultFuture.complete(err);
                    }
                }
            }
        };

        try {
            CompletableFuture<Boolean> commandFuture = db.sendCommand("claude.getContextUsage", params, callback);
            commandFuture.exceptionally(ex -> {
                if (!resultFuture.isDone()) {
                    JsonObject err = new JsonObject();
                    err.addProperty("success", false);
                    err.addProperty("error", ex.getMessage());
                    resultFuture.complete(err);
                }
                return false;
            });
        } catch (Exception e) {
            LOG.error("[ClaudeSDKBridge] getContextUsage failed: " + e.getMessage(), e);
            JsonObject err = new JsonObject();
            err.addProperty("success", false);
            err.addProperty("error", e.getMessage());
            return CompletableFuture.completedFuture(err);
        }

        return resultFuture.orTimeout(180, TimeUnit.SECONDS).exceptionally(ex -> {
            JsonObject err = new JsonObject();
            err.addProperty("success", false);
            err.addProperty("error", "getContextUsage timed out after 180 seconds (SDK may be loading)");
            return err;
        });
    }

    public record SideQuestion(String question, JsonArray history, String sessionId, String cwd, String model,
                               String runtimeSessionEpoch, String supplierId, String permissionMode,
                               String reasoningEffort, Boolean streaming) {}

    /** Called on the bridge worker. A cold start may outlive the original session or panel. */
    public CompletableFuture<JsonObject> askSideQuestion(
            SideQuestion request, BooleanSupplier stillCurrent, CompletableFuture<Void> cancelled) {
        DaemonBridge db = daemonCoordinator.getDaemonBridge();
        if (db == null) {
            return CompletableFuture.completedFuture(sideQuestionError("daemon_unavailable", "Daemon unavailable"));
        }
        ClaudeRequestParamsBuilder.RequestCwd cwd = resolveRequestCwd(request.cwd());
        JsonObject params = gson.toJsonTree(request).getAsJsonObject();
        params.addProperty("cwd", cwd.nodeCwd());
        params.addProperty("projectTrusted", cwd.projectTrusted());
        try {
            requestParamsBuilder.addRemoteTarget(params);
        } catch (IllegalStateException e) {
            return CompletableFuture.completedFuture(sideQuestionError("remote_unavailable", e.getMessage()));
        }
        String id = UUID.randomUUID().toString();
        params.addProperty("sideQuestionId", id);
        CompletableFuture<JsonObject> answer = new CompletableFuture<>();
        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override public void onLine(String line) {}
            @Override public void onStderr(String text) {}

            @Override
            public void onResult(JsonObject envelope) {
                if (envelope == null) {
                    return;
                }
                JsonObject payload = envelope.has("result") && envelope.get("result").isJsonObject()
                        ? envelope.getAsJsonObject("result") : envelope;
                JsonObject result = payload.deepCopy();
                if (!result.has("success")) {
                    result.addProperty("success", true);
                }
                // Preserve the daemon's error code before its generic onError callback.
                answer.complete(result);
            }

            @Override public void onError(String error) {
                answer.complete(sideQuestionError("daemon_error", error));
            }
            @Override public void onComplete(boolean success) {
                if (!answer.isDone()) {
                    answer.complete(sideQuestionError("daemon_no_response", "No response received"));
                }
            }
        };

        // Do not auto-start a second generation after the final ownership check.
        if (!stillCurrent.getAsBoolean()) {
            return CompletableFuture.completedFuture(sideQuestionError("side_question_stale", "Session changed"));
        }
        db.sendCommandToRunning("claude.askSideQuestion", params, callback)
                .exceptionally(ex -> answer.complete(sideQuestionError("daemon_error", ex.getMessage())));
        Runnable cancelRequest = () -> {
            JsonObject cancel = new JsonObject();
            cancel.addProperty("sideQuestionId", id);
            db.sendCommandToRunning("claude.cancelSideQuestion", cancel, new DaemonBridge.DaemonOutputCallback() {
                @Override public void onLine(String line) {}
                @Override public void onStderr(String text) {}
                @Override public void onError(String error) {}
                @Override public void onComplete(boolean success) {}
            });
        };
        cancelled.thenRunAsync(cancelRequest, claudeExecutor());
        return answer.orTimeout(180, TimeUnit.SECONDS).exceptionally(ex -> {
            if (!cancelled.isDone()) {
                claudeExecutor().execute(cancelRequest);
            }
            return sideQuestionError("daemon_timeout", "Side question timed out");
        });
    }

    private static JsonObject sideQuestionError(String code, String message) {
        JsonObject err = new JsonObject();
        err.addProperty("success", false);
        err.addProperty("code", code);
        err.addProperty("error", message != null ? message : "Unknown error");
        return err;
    }

    /**
     * Regenerate a session's AI title from its conversation content.
     * Calls the daemon's claude.regenerateTitle command (read-only bypass,
     * never queued behind an active turn) and returns its result envelope:
     * {success, title} on success or {success:false, code} on failure.
     *
     * @param sessionId  The session whose title should be regenerated
     * @param cwd        Working directory used to locate the session file
     * @param supplierId Supplier the conversation is bound to, or null for the global profile
     * @return CompletableFuture with the daemon response as JsonObject
     */
    public CompletableFuture<JsonObject> regenerateSessionTitle(String sessionId, String cwd, String supplierId) {
        DaemonBridge db = this.daemonCoordinator.getDaemonBridge();
        if (db == null) {
            return CompletableFuture.completedFuture(regenerationError("daemon_unavailable",
                    "Daemon not available. Title regeneration requires daemon mode."));
        }

        JsonObject params = new JsonObject();
        params.addProperty("sessionId", sessionId);
        if (cwd != null && !cwd.isEmpty()) {
            params.addProperty("cwd", cwd);
        }
        if (supplierId != null && !supplierId.isBlank()) {
            params.addProperty("supplierId", supplierId);
        }

        AtomicReference<JsonObject> resultRef = new AtomicReference<>();
        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();

        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override
            public void onLine(String line) {
                try {
                    resultRef.set(ClaudeSDKBridge.this.gson.fromJson(line, JsonObject.class));
                } catch (Exception ignored) {
                }
            }
            @Override
            public void onStderr(String text) { }
            @Override
            public void onResult(JsonObject response) {
                resultRef.set(response);
            }
            @Override
            public void onError(String error) {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(regenerationError("daemon_error", error));
                }
            }
            @Override
            public void onComplete(boolean success) {
                if (!resultFuture.isDone()) {
                    JsonObject result = resultRef.get();
                    if (result != null) {
                        resultFuture.complete(result);
                    } else {
                        resultFuture.complete(regenerationError("daemon_no_response",
                                success ? "No response received" : "Title regeneration command failed"));
                    }
                }
            }
        };

        try {
            CompletableFuture<Boolean> commandFuture = db.sendCommand("claude.regenerateTitle", params, callback);
            commandFuture.exceptionally(ex -> {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(regenerationError("daemon_error", ex.getMessage()));
                }
                return false;
            });
        } catch (Exception e) {
            LOG.error("[ClaudeSDKBridge] regenerateSessionTitle failed: " + e.getMessage(), e);
            return CompletableFuture.completedFuture(regenerationError("daemon_error", e.getMessage()));
        }

        return resultFuture.orTimeout(90, TimeUnit.SECONDS).exceptionally(ex -> regenerationError(
                "daemon_timeout", "Title regeneration timed out after 90 seconds"));
    }

    private static JsonObject regenerationError(String code, String message) {
        JsonObject err = new JsonObject();
        err.addProperty("success", false);
        err.addProperty("code", code);
        err.addProperty("error", message != null ? message : "Unknown error");
        return err;
    }

    /**
     * Hot-swap the permission mode of the live daemon runtime mid-conversation.
     *
     * Pushes the new mode to the SDK query and the reactive state the PreToolUse
     * hook reads, so subsequent tool calls in the current turn honor it
     * immediately instead of waiting for the next user message.
     *
     * Fire-and-forget with a short guard timeout: when no daemon or no live
     * runtime is present this is a graceful no-op, and the next send_message
     * already carries the mode via the request payload.
     *
     * @param sessionId           The session whose runtime should be updated.
     * @param runtimeSessionEpoch The runtime epoch for logging/diagnostics (optional).
     * @param permissionMode      The normalized permission mode to apply.
     */
    public CompletableFuture<JsonObject> setPermissionModeLive(
            String sessionId, String runtimeSessionEpoch, String permissionMode) {
        // Use the non-spawning accessor: this is a best-effort push to whatever
        // daemon is already running. Spawning a fresh daemon here would block the
        // JCEF message thread and serve no purpose — a freshly started daemon has
        // no live runtime, so setPermissionModePersistent would be a no-op anyway.
        DaemonBridge db = this.daemonCoordinator.getCurrentDaemonBridge();
        if (db == null || !db.isAlive()) {
            JsonObject skipped = new JsonObject();
            skipped.addProperty("success", true);
            skipped.addProperty("applied", false);
            skipped.addProperty("reason", "no-daemon");
            return CompletableFuture.completedFuture(skipped);
        }

        JsonObject params = new JsonObject();
        if (sessionId != null && !sessionId.isEmpty()) {
            params.addProperty("sessionId", sessionId);
        }
        if (runtimeSessionEpoch != null && !runtimeSessionEpoch.isEmpty()) {
            params.addProperty("runtimeSessionEpoch", runtimeSessionEpoch);
        }
        if (permissionMode != null && !permissionMode.isEmpty()) {
            params.addProperty("permissionMode", permissionMode);
        }

        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();

        // The setPermissionMode path only emits a {id, done, success} signal —
        // no streaming line output — so onLine is never invoked; we complete
        // purely from onComplete/onError.
        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override
            public void onLine(String line) { }
            @Override
            public void onStderr(String text) { }
            @Override
            public void onError(String error) {
                if (!resultFuture.isDone()) {
                    JsonObject err = new JsonObject();
                    err.addProperty("success", false);
                    err.addProperty("error", error);
                    resultFuture.complete(err);
                }
            }
            @Override
            public void onComplete(boolean success) {
                if (!resultFuture.isDone()) {
                    JsonObject ok = new JsonObject();
                    ok.addProperty("success", success);
                    resultFuture.complete(ok);
                }
            }
        };

        try {
            CompletableFuture<Boolean> commandFuture = db.sendCommand("claude.setPermissionMode", params, callback);
            commandFuture.exceptionally(ex -> {
                if (!resultFuture.isDone()) {
                    JsonObject err = new JsonObject();
                    err.addProperty("success", false);
                    err.addProperty("error", ex.getMessage());
                    resultFuture.complete(err);
                }
                return false;
            });
        } catch (Exception e) {
            LOG.error("[ClaudeSDKBridge] setPermissionModeLive failed: " + e.getMessage(), e);
            JsonObject err = new JsonObject();
            err.addProperty("success", false);
            err.addProperty("error", e.getMessage());
            return CompletableFuture.completedFuture(err);
        }

        return resultFuture.orTimeout(10, TimeUnit.SECONDS).exceptionally(ex -> {
            JsonObject err = new JsonObject();
            err.addProperty("success", false);
            err.addProperty("error", "setPermissionMode timed out after 10 seconds");
            return err;
        });
    }

    // ============================================================================
    // Live steer
    // ============================================================================

    /**
     * Inject a queued message into the live foreground turn of the session.
     *
     * <p>The {@code done} line only says whether the daemon accepted the
     * injection; it is not a delivery confirmation. A later out-of-band
     * {@code steer_result} event settles the steer as folded or undelivered.
     *
     * <p>Uses the non-spawning accessor like {@link #setPermissionModeLive}:
     * {@link DaemonBridge#sendCommand} calls {@code ensureRunning()} first, which
     * would start a daemon and block the JCEF message thread. A freshly started
     * daemon has no live runtime, so a steer against it could never be accepted.
     *
     * @param steerId             webview attempt id, echoed back unchanged
     * @param text                user text, already quote-expanded by the webview
     * @param attachments         optional attachments
     * @param sessionId           session whose runtime should receive the steer
     * @param runtimeSessionEpoch runtime epoch the webview steered under
     * @return daemon {@code done} result, or a local reject when no daemon is live
     */
    static final long STEER_REPLY_TIMEOUT_MS = 10_000;

    public CompletableFuture<JsonObject> steerLive(
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            String sessionId,
            String runtimeSessionEpoch
    ) {
        return steerLive(steerId, text, attachments, sessionId, runtimeSessionEpoch, STEER_REPLY_TIMEOUT_MS);
    }

    /** Test seam: the reply timeout is injectable so a late rejection can be exercised. */
    CompletableFuture<JsonObject> steerLive(
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            String sessionId,
            String runtimeSessionEpoch,
            long replyTimeoutMs
    ) {
        DaemonBridge db = this.daemonCoordinator.getCurrentDaemonBridge();
        if (db == null || !db.isAlive()) {
            return CompletableFuture.completedFuture(steerReject(steerId, "no_active_turn"));
        }

        JsonObject params = new JsonObject();
        params.addProperty("steerId", steerId != null ? steerId : "");
        params.addProperty("message", text != null ? text : "");
        params.addProperty("sessionId", sessionId != null ? sessionId : "");
        params.addProperty("runtimeSessionEpoch", runtimeSessionEpoch != null ? runtimeSessionEpoch : "");
        JsonArray serialized = serializeSteerAttachments(attachments);
        if (serialized != null) {
            params.add("attachments", serialized);
        }

        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();
        // Once the 10 s future has timed out the daemon reply can still arrive
        // (attachment processing may take longer). A late explicit reject is
        // authoritative — the CLI never took the message — so forward it as a
        // process-level steer_result event that settles the webview row even
        // though the original future is already done (review item R1).
        final AtomicBoolean settled = new AtomicBoolean(false);
        final Consumer<JsonObject> lateReceiptSink = receipt -> {
            JsonObject event = new JsonObject();
            event.addProperty("type", "daemon");
            event.addProperty("event", "steer_result");
            event.addProperty("sessionId", sessionId != null ? sessionId : "");
            event.addProperty("runtimeSessionEpoch", runtimeSessionEpoch != null ? runtimeSessionEpoch : "");
            for (String key : new String[] {"steerId", "status", "reason", "steerUuid"}) {
                if (receipt.has(key) && receipt.get(key).isJsonPrimitive()) {
                    event.add(key, receipt.get(key));
                }
            }
            db.dispatchSyntheticDaemonEvent("steer_result", event);
        };
        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            private void settle(JsonObject result) {
                // Exactly one terminal resolution: the first reply (onResult,
                // onError or onComplete) wins. A late reply after the timeout
                // is still forwarded so the webview can restore the row.
                if (!settled.compareAndSet(false, true)) {
                    return;
                }
                // complete() is the authority, not isCompletedExceptionally():
                // the timeout can fire between that check and complete(), and
                // complete() then returns false while the reply is lost. Always
                // forward when the future did not take this result (R8).
                if (resultFuture.complete(result)) {
                    return;
                }
                SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);
                JsonObject receipt = new JsonObject();
                receipt.addProperty("steerId", steerId != null ? steerId : "");
                receipt.addProperty("sessionId", sessionId != null ? sessionId : "");
                receipt.addProperty("status", outcome.getStatus());
                if (SteerReceiptMapper.REJECTED.equals(outcome.getStatus())) {
                    receipt.addProperty("reason", outcome.getReason());
                }
                lateReceiptSink.accept(receipt);
            }
            @Override
            public void onLine(String line) {
                // The steer command emits no streaming lines; its answer is the
                // done line delivered through onResult.
            }
            @Override
            public void onStderr(String text) { }
            @Override
            public void onResult(JsonObject response) {
                JsonObject result = response != null && response.has("result")
                        && response.get("result").isJsonObject()
                        ? response.getAsJsonObject("result")
                        : null;
                settle(result != null ? result : steerReject(steerId, "no_active_turn"));
            }
            @Override
            public void onError(String error) {
                settle(steerReject(steerId, "runtime_closed"));
            }
            @Override
            public void onComplete(boolean success) {
                // Completed without a result object: the daemon never answered
                // with an acceptance decision.
                settle(steerReject(steerId, "no_active_turn"));
            }
        };

        try {
            CompletableFuture<Boolean> commandFuture = db.sendCommandToRunning("claude.steer", params, callback);
            commandFuture.exceptionally(ex -> {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(steerReject(steerId, "runtime_closed"));
                }
                return false;
            });
        } catch (Exception e) {
            LOG.error("[ClaudeSDKBridge] steerLive failed: " + e.getMessage(), e);
            return CompletableFuture.completedFuture(steerReject(steerId, "runtime_closed"));
        }

        // Java stops waiting after 10 s, but the daemon request is not
        // cancelled: the callback above keeps listening and forwards a late
        // explicit reject as a process-level steer_result receipt (R1).
        resultFuture.orTimeout(replyTimeoutMs, TimeUnit.MILLISECONDS);
        // A timeout is not a reject: SteerReceiptMapper turns the null result
        // into an unconfirmed accept so the webview keeps the row steering.
        return resultFuture.exceptionally(ex -> null);
    }

    /**
     * Probe whether the live runtime can accept a steer.
     *
     * <p>This is the single source of truth for the webview's
     * {@code capabilities.steer}. Nothing is cached here: the daemon owns the
     * gate, and a stale copy would look like a permission check nobody enforces.
     *
     * @param sessionId session to probe, or null for the active turn
     * @return the daemon result {@code {steer:boolean}}, never null
     */
    public CompletableFuture<JsonObject> getCapabilities(String sessionId) {
        DaemonBridge db = this.daemonCoordinator.getCurrentDaemonBridge();
        if (db == null || !db.isAlive()) {
            return CompletableFuture.completedFuture(capabilities(false));
        }

        JsonObject params = new JsonObject();
        if (sessionId != null && !sessionId.isEmpty()) {
            params.addProperty("sessionId", sessionId);
        }

        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();
        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override
            public void onLine(String line) {
                // The capability probe answers on its done line only.
            }
            @Override
            public void onStderr(String text) { }
            @Override
            public void onResult(JsonObject response) {
                if (resultFuture.isDone()) {
                    return;
                }
                JsonObject result = response != null && response.has("result")
                        && response.get("result").isJsonObject()
                        ? response.getAsJsonObject("result")
                        : null;
                resultFuture.complete(capabilities(readSteerCapability(result)));
            }
            @Override
            public void onError(String error) {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(capabilities(false));
                }
            }
            @Override
            public void onComplete(boolean success) {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(capabilities(false));
                }
            }
        };

        try {
            CompletableFuture<Boolean> commandFuture = db.sendCommandToRunning("claude.getCapabilities", params, callback);
            commandFuture.exceptionally(ex -> {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(capabilities(false));
                }
                return false;
            });
        } catch (Exception e) {
            LOG.error("[ClaudeSDKBridge] getCapabilities failed: " + e.getMessage(), e);
            return CompletableFuture.completedFuture(capabilities(false));
        }

        // Timeout and failure both mean "not known to be steerable": the gate
        // stays closed rather than advertising a capability nobody verified.
        return resultFuture.orTimeout(10, TimeUnit.SECONDS)
                .exceptionally(ex -> capabilities(false));
    }

    private static boolean readSteerCapability(JsonObject result) {
        return result != null
                && result.has("steer")
                && !result.get("steer").isJsonNull()
                && result.get("steer").isJsonPrimitive()
                && result.get("steer").getAsJsonPrimitive().isBoolean()
                && result.get("steer").getAsBoolean();
    }

    private static JsonObject capabilities(boolean steer) {
        JsonObject caps = new JsonObject();
        caps.addProperty("steer", steer);
        return caps;
    }

    /**
     * Build a local reject in the daemon's own {@code done} result shape so
     * {@link SteerReceiptMapper} classifies it exactly like a daemon answer.
     */
    private static JsonObject steerReject(String steerId, String reason) {
        JsonObject reject = new JsonObject();
        reject.addProperty("accepted", false);
        reject.addProperty("steerId", steerId != null ? steerId : "");
        reject.addProperty("reason", reason);
        return reject;
    }

    /**
     * Serialize attachments in the shape the daemon's {@code loadAttachments}
     * accepts (fileName/mediaType/data), or null when there are none.
     */
    private static JsonArray serializeSteerAttachments(List<ClaudeSession.Attachment> attachments) {
        if (attachments == null || attachments.isEmpty()) {
            return null;
        }
        JsonArray array = new JsonArray();
        for (ClaudeSession.Attachment attachment : attachments) {
            if (attachment == null) {
                continue;
            }
            JsonObject entry = new JsonObject();
            entry.addProperty("fileName", attachment.fileName);
            entry.addProperty("mediaType", attachment.mediaType);
            entry.addProperty("data", attachment.data);
            array.add(entry);
        }
        return array.isEmpty() ? null : array;
    }

    // ============================================================================
    // Daemon mode message sending
    // ============================================================================

    /**
     * Send message via the long-running daemon process.
     * This avoids the ~5-10s overhead of spawning a new Node.js process per request.
     */
    private CompletableFuture<SDKResult> sendMessageViaDaemon(
            DaemonBridge daemon,
            String channelId,
            String message,
            String sessionId,
            String runtimeSessionEpoch,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            JsonObject openedFiles,
            String agentPrompt,
            Boolean streaming,
            Boolean disableThinking,
            String reasoningEffort,
            boolean ultracode,
            boolean projectTrusted,
            MessageCallback callback
    ) {
        return daemonRequestExecutor.sendMessageViaDaemon(
                daemon,
                channelId,
                message,
                sessionId,
                runtimeSessionEpoch,
                cwd,
                attachments,
                permissionMode,
                model,
                openedFiles,
                agentPrompt,
                streaming,
                disableThinking,
                reasoningEffort,
                ultracode,
                projectTrusted,
                callback
        );
    }

    /**
     * Why a remote session cannot use the per-process fallback, or null when the session
     * runs locally.
     */
    private String remoteSessionRefusal() {
        try {
            if (requestParamsBuilder.resolveRemoteTarget() == null) {
                return null;
            }
        } catch (IllegalStateException e) {
            return e.getMessage();
        }
        return "Sessions on an SSH connection need the background bridge, which is not running. "
                + "Wait a moment and send again, or restart the IDE.";
    }

    /** The cwd Node runs in, with trust decided on the IDE's form of the same path. */
    private ClaudeRequestParamsBuilder.RequestCwd resolveRequestCwd(String cwd) {
        return requestParamsBuilder.resolveRequestCwd(cwd, this::normalizeCwdForNode);
    }

    static JsonObject buildContextUsageParams(String sessionId, ClaudeRequestParamsBuilder.RequestCwd requestCwd, String model) {
        JsonObject params = new JsonObject();
        if (sessionId != null && !sessionId.isEmpty()) {
            params.addProperty("sessionId", sessionId);
        }
        String nodeCwd = requestCwd.nodeCwd();
        if (nodeCwd != null && !nodeCwd.isEmpty()) {
            params.addProperty("cwd", nodeCwd);
        }
        if (model != null && !model.isEmpty()) {
            params.addProperty("model", model);
        }
        params.addProperty("projectTrusted", requestCwd.projectTrusted());
        return params;
    }

    /**
     * Converts a Windows-style cwd to a WSL path when the active node executable is a WSL binary.
     * On non-WSL setups this is a no-op.
     */
    private String normalizeCwdForNode(String cwd) {
        if (cwd == null || cwd.isEmpty()) {
            LOG.info("[ClaudeSDKBridge.normalizeCwdForNode] cwd is null/empty, no-op");
            return cwd;
        }
        String nodePath = nodeDetector.getCachedNodePath();
        boolean isWsl = nodePath != null && NodeDetector.isWslPath(nodePath);
        String result = isWsl ? NodeDetector.convertToWslPath(cwd) : cwd;
        LOG.info("[ClaudeSDKBridge.normalizeCwdForNode] cwd=" + cwd
                + " nodePath=" + nodePath
                + " isWsl=" + isWsl
                + " result=" + result);
        return result;
    }
}
