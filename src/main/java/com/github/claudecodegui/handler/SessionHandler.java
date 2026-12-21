package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;

import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.model.NodeDetectionResult;
import com.github.claudecodegui.notifications.ClaudeNotifier;
import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.session.TurnSendPreferences;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.fileEditor.FileEditorManager;
import com.intellij.openapi.vfs.VirtualFile;

import java.io.File;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Session management message handler.
 * Handles sending messages, interrupting, restarting, and creating new sessions.
 */
public class SessionHandler extends BaseMessageHandler {

    private static final Logger LOG = Logger.getInstance(SessionHandler.class);

    /** Steer prompts are copied into every transcript snapshot, so cap their size. */
    static final int MAX_STEER_TEXT_CHARS = 200_000;
    /** Steering reuses the chat attachment path; keep a practical bound. */
    static final int MAX_STEER_ATTACHMENTS = 10;
    /**
     * A steerId is echoed into log lines and daemon stderr, so only an inert
     * charset is allowed: a newline would forge a second log entry.
     */
    static final Pattern STEER_ID_PATTERN = Pattern.compile("[A-Za-z0-9._:-]{1,128}");

    private static final String[] SUPPORTED_TYPES = {
            "send_message",
            "send_message_with_attachments",
            "steer_message",
            "steerCapabilitiesRequest",
            "interrupt_session",
            "restart_session",
            "sync_loading_state",
            "sync_completion_title"
            // Note: create_new_session should not be handled here; it should be handled by ClaudeSDKToolWindow.createNewSession()
    };

    /**
     * Sends accepted from the webview whose turn has not begun yet. The Node
     * check runs first and may take seconds; the session still reports the
     * previous turn's idle state until send() begins the new turn.
     */
    private final AtomicInteger sendsBeforeTurnStart = new AtomicInteger();

    /**
     * Per-session ordering of steer requests: a request enters this queue
     * before its reference resolution, so two concurrent steers for one
     * session reach the daemon in arrival order even though each dispatch
     * runs on its own thread (review round 2, item 6). The lock is released
     * before the daemon's reply wait, so a slow steer never blocks the next.
     */
    private final Map<String, Object> steerOrderLocks = new ConcurrentHashMap<>();

    /**
     * One FIFO single-thread executor per session. A steer task is submitted to
     * its session's executor, so tasks run in the order they arrived even
     * though the handler dispatches them off the UI thread (review round 2,
     * item 6). Using a FIFO executor (not the shared pool, which dequeues in
     * LIFO order) is what makes 0,1,2,3,4 hold.
     */
    private final Map<String, ExecutorService> steerExecutors = new ConcurrentHashMap<>();

    private final Runnable clearPendingPermissions;

    /**
     * A steer request that passed host-side validation.
     */
    public static final class SteerRequest {
        private final String steerId;
        private final String text;
        private final List<ClaudeSession.Attachment> attachments;
        private final List<String> fileTagPaths;
        private final String sessionId;
        private final String runtimeSessionEpoch;
        private final String threadId;
        private final String turnId;
        private final com.google.gson.JsonArray skills;
        private final ClaudeSession session;

        SteerRequest(
                String steerId,
                String text,
                List<ClaudeSession.Attachment> attachments,
                List<String> fileTagPaths,
                String sessionId,
                String runtimeSessionEpoch,
                String threadId,
                String turnId,
                com.google.gson.JsonArray skills,
                ClaudeSession session
        ) {
            this.steerId = steerId;
            this.text = text;
            this.attachments = attachments;
            this.fileTagPaths = fileTagPaths;
            this.sessionId = sessionId;
            this.runtimeSessionEpoch = runtimeSessionEpoch;
            this.threadId = threadId;
            this.turnId = turnId;
            this.skills = skills;
            this.session = session;
        }

        public String getSteerId() {
            return steerId;
        }

        public String getText() {
            return text;
        }

        /** Attachments to carry, or null when the payload had none. */
        public List<ClaudeSession.Attachment> getAttachments() {
            return attachments;
        }

        /** Selected file references for Codex context injection, or null. */
        public List<String> getFileTagPaths() {
            return fileTagPaths;
        }

        /** Selected Codex skill identities, or null when none were selected. */
        public com.google.gson.JsonArray getSkills() {
            return skills;
        }

        /** Native thread captured at click time, or null. */
        public String getThreadId() {
            return threadId;
        }

        /** Native turn captured at click time, or null. */
        public String getTurnId() {
            return turnId;
        }

        public String getSessionId() {
            return sessionId;
        }

        public String getRuntimeSessionEpoch() {
            return runtimeSessionEpoch;
        }

        /** Session captured synchronously on the dispatch thread, may be null. */
        public ClaudeSession getSession() {
            return session;
        }
    }

    public SessionHandler(HandlerContext context) {
        this(context, () -> { });
    }

    public SessionHandler(HandlerContext context, Runnable clearPendingPermissions) {
        super(context);
        this.clearPendingPermissions = clearPendingPermissions;
    }

    @Override
    public String[] getSupportedTypes() {
        return SUPPORTED_TYPES;
    }

    @Override
    public boolean handle(String type, String content) {
        switch (type) {
            case "send_message":
                LOG.debug("[SessionHandler] 处理: send_message");
                handleSendMessage(content);
                return true;
            case "send_message_with_attachments":
                LOG.debug("[SessionHandler] 处理: send_message_with_attachments");
                handleSendMessageWithAttachments(content);
                return true;
            case "steer_message":
                LOG.debug("[SessionHandler] 处理: steer_message");
                handleSteerMessage(content);
                return true;
            case "steerCapabilitiesRequest":
                handleSteerCapabilitiesRequest();
                return true;
            case "interrupt_session":
                LOG.debug("[SessionHandler] 处理: interrupt_session");
                handleInterruptSession();
                return true;
            case "restart_session":
                LOG.debug("[SessionHandler] 处理: restart_session");
                handleRestartSession();
                return true;
            case "sync_loading_state":
                handleSyncLoadingState();
                return true;
            case "sync_completion_title":
                this.handleSyncCompletionTitle(content);
                return true;
            default:
                return false;
        }
    }

    /**
     * Resolves the cached Node.js version, attempting recovery when the cache is stale.
     * If the version is absent but a cached path exists, re-verifies the path to restore
     * the detection result (e.g. after a new window resets the cache via setNodeExecutable).
     *
     * @return the Node.js version string, or null if detection fails entirely
     */
    private String resolveNodeVersion() {
        String nodeVersion = context.getClaudeSDKBridge().getCachedNodeVersion();
        if (nodeVersion != null) {
            return nodeVersion;
        }
        // Version absent — try to recover using the cached path (path may still be valid).
        String cachedPath = context.getClaudeSDKBridge().getCachedNodePath();
        if (cachedPath == null || cachedPath.isEmpty()) {
            return null;
        }
        LOG.info("[SessionHandler] Node version cache miss, re-verifying path: " + cachedPath);
        NodeDetectionResult recovery = context.getClaudeSDKBridge().verifyAndCacheNodePath(cachedPath);
        if (recovery != null && recovery.isFound()) {
            return recovery.getNodeVersion();
        }
        return null;
    }

    /**
     * Validates the Node.js version and reports failures to the webview. Must
     * run on a pooled thread: the cache-miss recovery in resolveNodeVersion
     * spawns probe processes with up to 5s waits, and message dispatch enters
     * this handler synchronously on the JCEF UI thread — an inline call would
     * freeze the webview on the first send after a cache reset.
     */
    private boolean ensureNodeVersionReady() {
        String nodeVersion = resolveNodeVersion();
        if (nodeVersion == null) {
            ApplicationManager.getApplication().invokeLater(() -> {
                callJavaScript("addErrorMessage", escapeJs("未检测到有效的 Node.js 版本，请在设置中配置或重新打开工具窗口。"));
            });
            return false;
        }
        if (!NodeDetector.isVersionSupported(nodeVersion)) {
            int minVersion = NodeDetector.MIN_NODE_MAJOR_VERSION;
            ApplicationManager.getApplication().invokeLater(() -> {
                callJavaScript("addErrorMessage", escapeJs(
                        "Node.js 版本过低 (" + nodeVersion + ")，插件需要 v" + minVersion + " 或更高版本才能正常运行。请在设置中配置正确的 Node.js 路径。"));
            });
            return false;
        }
        return true;
    }

    /**
     * Send message to Claude
     * [FIX] Now parses JSON format to extract text, agent info and file tags
     */
    private void handleSendMessage(String content) {

        // [FIX] Parse JSON format to extract text, agent info and file tags
        String prompt;
        String agentPrompt = null;
        java.util.List<String> fileTagPaths = null;
        TurnSendPreferences preferences = TurnSendPreferences.EMPTY;
        try {
            Gson gson = new Gson();
            JsonObject payload = gson.fromJson(content, JsonObject.class);
            prompt = payload != null && payload.has("text") && !payload.get("text").isJsonNull()
                             ? payload.get("text").getAsString()
                             : content; // Fallback to raw content if not JSON

            // Extract agent prompt from the message
            if (payload != null && payload.has("agent") && !payload.get("agent").isJsonNull()) {
                JsonObject agent = payload.getAsJsonObject("agent");
                if (agent.has("prompt") && !agent.get("prompt").isJsonNull()) {
                    agentPrompt = agent.get("prompt").getAsString();
                    String agentName = agent.has("name") ? agent.get("name").getAsString() : "Unknown";
                    LOG.info("[SessionHandler] Using agent from message: " + agentName);
                }
            }

            // [FIX] Extract file tags from the message (for Codex context injection)
            if (payload != null && payload.has("fileTags") && payload.get("fileTags").isJsonArray()) {
                JsonArray fileTagsArray = payload.getAsJsonArray("fileTags");
                fileTagPaths = new java.util.ArrayList<>();
                for (int i = 0; i < fileTagsArray.size(); i++) {
                    JsonObject fileTag = fileTagsArray.get(i).getAsJsonObject();
                    if (fileTag.has("absolutePath") && !fileTag.get("absolutePath").isJsonNull()) {
                        fileTagPaths.add(fileTag.get("absolutePath").getAsString());
                    }
                }
                if (!fileTagPaths.isEmpty()) {
                    LOG.info("[SessionHandler] Extracted " + fileTagPaths.size() + " file tags for context injection");
                }
            }

            preferences = extractTurnSendPreferences(payload, "payload");
        } catch (Exception e) {
            // If parsing fails, treat content as plain text (backward compatibility)
            LOG.debug("[SessionHandler] Message is plain text, not JSON: " + e.getMessage());
            prompt = content;
        }

        final String finalPrompt = prompt;
        final String finalAgentPrompt = agentPrompt;
        final java.util.List<String> finalFileTagPaths = fileTagPaths;
        final TurnSendPreferences finalPreferences =
                preferences.withResolvedClaudeUltracode(context.getSession().isClaudeUltracode());

        runSendTask(() -> {
            if (!ensureNodeVersionReady()) {
                return;
            }
            String currentWorkingDir = determineWorkingDirectory();
            String previousCwd = context.getSession().getCwd();

            if (!currentWorkingDir.equals(previousCwd)) {
                context.getSession().setCwd(currentWorkingDir);
                LOG.info("[SessionHandler] Updated working directory: " + currentWorkingDir);
            }

            // Capture project for use in async callbacks
            var project = context.getProject();
            if (project != null) {
                ClaudeNotifier.setWaiting(project);
            }

            // [FIX] Pass agent prompt and file tags directly to session
            context.getSession().sendWithPreferences(
                            finalPrompt, null, finalAgentPrompt, finalFileTagPaths, finalPreferences)
                .thenRun(() -> {
                    // Claude now triggers success on actual stream_end callback.
                    // Codex has no stream_end event, keep success trigger at completion.
                    var session = context.getSession();
                    if (project != null
                            && "codex".equals(session.getProvider())
                            && !session.isManuallyInterrupted()) {
                        ClaudeNotifier.showSuccess(
                            project,
                            ClaudeNotifier.buildTitleFromSession(session),
                            ClaudeNotifier.buildPreviewFromSession(session, "Task completed"),
                            context.notificationSource());
                    }
                })
                .exceptionally(ex -> {
                    LOG.error("Failed to send message", ex);
                    if (project != null) {
                        ClaudeNotifier.showError(project, "Task failed: " + ex.getMessage());
                    }
                    ApplicationManager.getApplication().invokeLater(() -> {
                        callJavaScript("addErrorMessage", escapeJs("发送失败: " + ex.getMessage()));
                    });
                    return null;
                    });
        });
    }

    /**
     * Send message with attachments.
     * [FIX] Now extracts agent info and file tags from payload.
     */
    private void handleSendMessageWithAttachments(String content) {
        try {
            Gson gson = new Gson();
            JsonObject payload = gson.fromJson(content, JsonObject.class);
            String text = payload != null && payload.has("text") && !payload.get("text").isJsonNull()
                                  ? payload.get("text").getAsString()
                                  : "";

            java.util.List<ClaudeSession.Attachment> atts = new java.util.ArrayList<>();
            if (payload != null && payload.has("attachments") && payload.get("attachments").isJsonArray()) {
                JsonArray arr = payload.getAsJsonArray("attachments");
                for (int i = 0; i < arr.size(); i++) {
                    JsonObject a = arr.get(i).getAsJsonObject();
                    String fileName = a.has("fileName") && !a.get("fileName").isJsonNull()
                                              ? a.get("fileName").getAsString()
                                              : ("attachment-" + System.currentTimeMillis());
                    String mediaType = a.has("mediaType") && !a.get("mediaType").isJsonNull()
                                               ? a.get("mediaType").getAsString()
                                               : "application/octet-stream";
                    String data = a.has("data") && !a.get("data").isJsonNull()
                                          ? a.get("data").getAsString()
                                          : "";
                    atts.add(new ClaudeSession.Attachment(fileName, mediaType, data));
                }
            }

            // [FIX] Extract agent prompt from the payload for per-tab agent selection
            String agentPrompt = null;
            if (payload != null && payload.has("agent") && !payload.get("agent").isJsonNull()) {
                JsonObject agent = payload.getAsJsonObject("agent");
                if (agent.has("prompt") && !agent.get("prompt").isJsonNull()) {
                    agentPrompt = agent.get("prompt").getAsString();
                    String agentName = agent.has("name") ? agent.get("name").getAsString() : "Unknown";
                    LOG.info("[SessionHandler] Using agent from attachment message: " + agentName);
                }
            }

            // [FIX] Extract file tags from the payload (for Codex context injection)
            java.util.List<String> fileTagPaths = null;
            if (payload != null && payload.has("fileTags") && payload.get("fileTags").isJsonArray()) {
                JsonArray fileTagsArray = payload.getAsJsonArray("fileTags");
                fileTagPaths = new java.util.ArrayList<>();
                for (int i = 0; i < fileTagsArray.size(); i++) {
                    JsonObject fileTag = fileTagsArray.get(i).getAsJsonObject();
                    if (fileTag.has("absolutePath") && !fileTag.get("absolutePath").isJsonNull()) {
                        fileTagPaths.add(fileTag.get("absolutePath").getAsString());
                    }
                }
                if (!fileTagPaths.isEmpty()) {
                    LOG.info("[SessionHandler] Extracted " + fileTagPaths.size() + " file tags for attachment message");
                }
            }

            TurnSendPreferences preferences = extractTurnSendPreferences(payload, "attachment payload");
            sendMessageWithAttachments(text, atts, agentPrompt, fileTagPaths, preferences);
        } catch (Exception e) {
            LOG.error("[SessionHandler] 解析附件负载失败: " + e.getMessage(), e);
            handleSendMessage(content);
        }
    }

    /**
     * Send message with attachments to Claude
     * [FIX] Now accepts agent prompt and file tags parameters
     */
    private void sendMessageWithAttachments(
        String prompt,
        List<ClaudeSession.Attachment> attachments,
        String agentPrompt,
        java.util.List<String> fileTagPaths,
        TurnSendPreferences preferences
    ) {
        // Version check (consistent with handleSendMessage) — runs inside the
        // async block below; see ensureNodeVersionReady for why it must not
        // block the JCEF UI thread.
        final String finalAgentPrompt = agentPrompt;
        final java.util.List<String> finalFileTagPaths = fileTagPaths;
        final TurnSendPreferences finalPreferences =
                preferences.withResolvedClaudeUltracode(context.getSession().isClaudeUltracode());

        runSendTask(() -> {
            if (!ensureNodeVersionReady()) {
                return;
            }
            String currentWorkingDir = determineWorkingDirectory();
            String previousCwd = context.getSession().getCwd();
            if (!currentWorkingDir.equals(previousCwd)) {
                context.getSession().setCwd(currentWorkingDir);
                LOG.info("[SessionHandler] Updated working directory: " + currentWorkingDir);
            }

            // Capture project for use in async callbacks
            var project = context.getProject();
            if (project != null) {
                ClaudeNotifier.setWaiting(project);
            }

            // [FIX] Pass agent prompt and file tags directly to session
            context.getSession().sendWithPreferences(
                            prompt, attachments, finalAgentPrompt, finalFileTagPaths, finalPreferences)
                .thenRun(() -> {
                    // Claude now triggers success on actual stream_end callback.
                    // Codex has no stream_end event, keep success trigger at completion.
                    var session = context.getSession();
                    if (project != null
                            && "codex".equals(session.getProvider())
                            && !session.isManuallyInterrupted()) {
                        ClaudeNotifier.showSuccess(
                            project,
                            ClaudeNotifier.buildTitleFromSession(session),
                            ClaudeNotifier.buildPreviewFromSession(session, "Task completed"),
                            context.notificationSource());
                    }
                })
                .exceptionally(ex -> {
                    LOG.error("Failed to send message with attachments", ex);
                    if (project != null) {
                        ClaudeNotifier.showError(project, "Task failed: " + ex.getMessage());
                    }
                    ApplicationManager.getApplication().invokeLater(() -> {
                        callJavaScript("addErrorMessage", escapeJs("发送失败: " + ex.getMessage()));
                    });
                    return null;
                    });
        });
    }

    /**
     * Run a send off the UI thread, counting it as pending until send() has
     * begun its turn (send() does that synchronously) or the send gave up.
     */
    private void runSendTask(Runnable task) {
        sendsBeforeTurnStart.incrementAndGet();
        CompletableFuture.runAsync(() -> {
            try {
                task.run();
            } finally {
                sendsBeforeTurnStart.decrementAndGet();
            }
        });
    }

    /**
     * Answer a capability probe from the webview.
     *
     * <p>The daemon owns the steer gate, so the answer is a live probe rather
     * than a cached flag. It runs off the JCEF UI thread: the probe reaches the
     * daemon and may wait for its reply.
     */
    private void handleSteerCapabilitiesRequest() {
        ClaudeSession session = context.getSession();
        if (session == null) {
            return;
        }
        CompletableFuture.runAsync(() -> {
            try {
                session.requestSteerCapabilities();
            } catch (Throwable t) {
                LOG.warn("[SessionHandler] steer capability probe failed: " + t.getMessage());
            }
        });
    }

    /**
     * Validate a steer request and hand it to the bound session.
     *
     * <p>Runs on the JCEF UI thread: parsing and the bound checks are cheap, and
     * the session is captured here so the background dispatch cannot act on a
     * different session than the one the request arrived under. The dispatch
     * itself always runs off this thread; nothing here waits for it.
     *
     * <p>Every rejection answers with a {@code rejected} receipt carrying the
     * same steerId, because the webview row and its optimistic bubble are only
     * settled by a receipt.
     *
     * @param content JSON payload with steerId, text, attachments, sessionId,
     *                runtimeSessionEpoch
     */
    private void handleSteerMessage(String content) {
        Gson gson = new Gson();
        JsonObject payload;
        try {
            payload = gson.fromJson(content, JsonObject.class);
        } catch (Exception e) {
            LOG.warn("[SessionHandler] Failed to parse steer_message: " + e.getMessage());
            notifySteerRejected(extractSteerId(content), "invalid_steer_id");
            return;
        }
        if (payload == null || !payload.isJsonObject()) {
            LOG.warn("[SessionHandler] steer_message payload is not a JSON object");
            notifySteerRejected(extractSteerId(content), "invalid_steer_id");
            return;
        }

        String steerId = stringOrEmpty(payload, "steerId");
        String text = stringOrEmpty(payload, "text");
        // The bound session is read synchronously, before any async hop.
        ClaudeSession session = context.getSession();
        String sessionId = session != null ? session.getSessionId() : null;
        // Forward the identity the webview steered under, not the one bound when
        // this handler runs. If the turn already rolled over (session id rewritten
        // by a launch backfill, or epoch rotated) the daemon must see the mismatch
        // and refuse instead of injecting into the new turn.
        String payloadSessionId = stringOrEmpty(payload, "sessionId");
        String runtimeSessionEpoch = stringOrEmpty(payload, "runtimeSessionEpoch");
        if (runtimeSessionEpoch.isBlank() && session != null) {
            runtimeSessionEpoch = session.getRuntimeSessionEpoch();
        }

        if (!STEER_ID_PATTERN.matcher(steerId).matches()) {
            // Never log the raw value: the pattern exists to keep log lines inert.
            LOG.warn("[SessionHandler] Rejecting steer with a malformed steerId ("
                    + steerId.length() + " chars)");
            notifySteerRejected(steerId, sessionId, "invalid_steer_id");
            return;
        }
        if (text.length() > MAX_STEER_TEXT_CHARS) {
            LOG.warn("[SessionHandler] Rejecting oversized steer (" + text.length() + " chars)");
            notifySteerRejected(steerId, sessionId, "message_too_large");
            return;
        }

        List<ClaudeSession.Attachment> attachments;
        try {
            attachments = parseSteerAttachments(payload);
        } catch (Exception e) {
            LOG.warn("[SessionHandler] Failed to read steer attachments: " + e.getMessage());
            notifySteerRejected(steerId, sessionId, "invalid_steer_id");
            return;
        }
        if (attachments.size() > MAX_STEER_ATTACHMENTS) {
            LOG.warn("[SessionHandler] Rejecting steer with " + attachments.size() + " attachments");
            notifySteerRejected(steerId, sessionId, "attachment_limit");
            return;
        }

        if (session == null || sessionId == null || sessionId.isBlank()) {
            LOG.info("[SessionHandler] Rejecting steer without a bound session");
            notifySteerRejected(steerId, sessionId, "invalid_session");
            return;
        }

        // Selected file references travel the same context-injection path as a
        // normal send: the session resolves them into the steered message text.
        List<String> fileTagPaths = parseSteerFileTags(payload);
        // The native turn the webview recorded when the steer was clicked. The
        // daemon validates these against its active turn so a steer aimed at a
        // finished turn is refused instead of folding into a newer one.
        String clickThreadId = stringOrEmpty(payload, "threadId");
        String clickTurnId = stringOrEmpty(payload, "turnId");
        // Selected Codex skill identities ride along so the daemon keeps them
        // as native skill items (review round 2, item 7).
        JsonArray skills = parseSteerSkills(payload);

        SteerRequest request = new SteerRequest(
                steerId,
                text,
                attachments.isEmpty() ? null : attachments,
                fileTagPaths,
                payloadSessionId.isBlank() ? sessionId : payloadSessionId,
                runtimeSessionEpoch,
                clickThreadId.isBlank() ? null : clickThreadId,
                clickTurnId.isBlank() ? null : clickTurnId,
                skills,
                session
        );
        final String finalSteerId = steerId;
        final String finalSessionId = request.getSessionId();
        final ClaudeSession finalSession = session;
        // Serialize dispatch entry per session before any reference resolution,
        // so two concurrent steers reach the daemon in arrival order (review
        // round 2, item 6). The lock covers the session.steer call (reference
        // resolution + dispatch start) and is released before the daemon reply
        // wait, so a slow steer never blocks the next one from starting.
        Object orderLock = orderLockFor(request.getSessionId());
        steerExecutorFor(request.getSessionId()).execute(() -> {
            CompletableFuture<Void> dispatch;
            try {
                synchronized (orderLock) {
                    dispatch = finalSession.steer(
                            request.getSteerId(),
                            request.getText(),
                            request.getAttachments(),
                            request.getFileTagPaths(),
                            request.getSessionId(),
                            request.getRuntimeSessionEpoch(),
                            request.getThreadId(),
                            request.getTurnId(),
                            request.getSkills());
                }
            } catch (Throwable t) {
                notifySteerRejected(finalSteerId, finalSessionId, "runtime_closed");
                LOG.warn("[SessionHandler] steer dispatch threw: " + t.getMessage());
                return;
            }
            dispatch.exceptionally(error -> {
                // The dispatcher failed before it could settle the steer;
                // answer here so the row is not left steering forever.
                notifySteerRejected(finalSteerId, finalSessionId, "runtime_closed");
                LOG.warn("[SessionHandler] steer dispatch failed: " + error.getMessage());
                return null;
            });
        });
    }

    /**
     * The per-session monitor that orders steer dispatches by arrival.
     *
     * @param sessionId the session the steer is bound to
     * @return a stable monitor for that session
     */
    private Object orderLockFor(String sessionId) {
        return steerOrderLocks.computeIfAbsent(
                sessionId != null ? sessionId : "", ignored -> new Object());
    }

    /**
     * The per-session FIFO executor that runs steer dispatches in arrival
     * order. Lazy creation keeps the common case (no steers) from paying for
     * an executor; callers never shut these down, matching the handler's
     * per-session lifetime.
     */
    private ExecutorService steerExecutorFor(String sessionId) {
        String key = sessionId != null ? sessionId : "";
        ExecutorService existing = steerExecutors.get(key);
        if (existing != null) {
            return existing;
        }
        ExecutorService created = Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "steer-order-" + key);
            thread.setDaemon(true);
            return thread;
        });
        ExecutorService raced = steerExecutors.putIfAbsent(key, created);
        return raced != null ? raced : created;
    }

    /**
     * Read the optional Codex skill identities of a steer payload.
     *
     * @param payload steer payload
     * @return skill identity entries, or null when none were selected
     */
    private static JsonArray parseSteerSkills(JsonObject payload) {
        if (!payload.has("skills") || !payload.get("skills").isJsonArray()) {
            return null;
        }
        return payload.getAsJsonArray("skills").deepCopy();
    }

    /**
     * Read the optional attachment array of a steer payload.
     *
     * @param payload steer payload
     * @return parsed attachments, never null
     */
    private static List<ClaudeSession.Attachment> parseSteerAttachments(JsonObject payload) {
        List<ClaudeSession.Attachment> attachments = new ArrayList<>();
        if (!payload.has("attachments") || !payload.get("attachments").isJsonArray()) {
            return attachments;
        }
        JsonArray array = payload.getAsJsonArray("attachments");
        for (JsonElement element : array) {
            if (!element.isJsonObject()) {
                continue;
            }
            JsonObject attachment = element.getAsJsonObject();
            String fileName = stringOrDefault(attachment, "fileName",
                    "attachment-" + System.currentTimeMillis());
            String mediaType = stringOrDefault(attachment, "mediaType", "application/octet-stream");
            String data = stringOrEmpty(attachment, "data");
            attachments.add(new ClaudeSession.Attachment(fileName, mediaType, data));
        }
        return attachments;
    }

    /**
     * Read the optional file-tag references of a steer payload so the session
     * can inject their content into the steered message, exactly like a normal
     * Codex send.
     *
     * @param payload steer payload
     * @return selected absolute paths, or null when none were selected
     */
    private static List<String> parseSteerFileTags(JsonObject payload) {
        if (!payload.has("fileTags") || !payload.get("fileTags").isJsonArray()) {
            return null;
        }
        List<String> paths = new ArrayList<>();
        JsonArray array = payload.getAsJsonArray("fileTags");
        for (JsonElement element : array) {
            if (!element.isJsonObject()) {
                continue;
            }
            JsonObject fileTag = element.getAsJsonObject();
            if (fileTag.has("absolutePath") && !fileTag.get("absolutePath").isJsonNull()) {
                paths.add(fileTag.get("absolutePath").getAsString());
            }
        }
        return paths.isEmpty() ? null : paths;
    }

    /**
     * Best-effort steerId extraction when the payload could not be parsed.
     *
     * @param content raw steer_message content
     * @return steerId, or empty when unavailable
     */
    static String extractSteerId(String content) {
        if (content == null) {
            return "";
        }
        try {
            JsonObject payload = new Gson().fromJson(content, JsonObject.class);
            if (payload != null && payload.has("steerId") && !payload.get("steerId").isJsonNull()) {
                return payload.get("steerId").getAsString();
            }
        } catch (Exception ignored) {
            // Fall through to the regex path for partially malformed JSON.
        }
        Matcher matcher = Pattern.compile("\"steerId\"\\s*:\\s*\"([^\"]+)\"").matcher(content);
        return matcher.find() ? matcher.group(1) : "";
    }

    /**
     * Settle a steer that never reached the dispatcher, so the webview can
     * restore its queue row and retract the optimistic bubble. Uses the session
     * bound right now.
     *
     * @param steerId frontend correlation id, echoed back unchanged
     * @param reason  reject reason translated by the webview
     */
    private void notifySteerRejected(String steerId, String reason) {
        notifySteerRejected(steerId, contextSessionId(), reason);
    }

    private String contextSessionId() {
        ClaudeSession session = context.getSession();
        return session != null ? session.getSessionId() : null;
    }

    /**
     * Settle a steer against an already-captured session id.
     *
     * @param steerId   frontend correlation id, echoed back unchanged
     * @param sessionId session the request was captured under, may be null
     * @param reason    reject reason translated by the webview
     */
    private void notifySteerRejected(String steerId, String sessionId, String reason) {
        JsonObject receipt = new JsonObject();
        receipt.addProperty("steerId", steerId != null ? steerId : "");
        receipt.addProperty("sessionId", sessionId != null ? sessionId : "");
        receipt.addProperty("status", "rejected");
        receipt.addProperty("reason", reason);
        // Route the receipt through the bound session instead of writing to the
        // webview directly: the session owns the callback chain and can drop a
        // receipt for a session that is no longer bound.
        ClaudeSession session = context.getSession();
        if (session != null) {
            session.publishSteerReceipt(receipt);
            return;
        }
        callJavaScript("onSteerReceipt", escapeJs(receipt.toString()));
    }

    private void handleSyncCompletionTitle(String content) {
        ClaudeSession session = this.context.getSession();
        if (session == null) {
            return;
        }
        JsonObject payload;
        try {
            payload = new Gson().fromJson(content, JsonObject.class);
        } catch (JsonParseException e) {
            LOG.warn("[SessionHandler] Invalid sync_completion_title payload");
            return;
        }
        // Only an explicit blank string may clear a previously synchronized title.
        if (payload == null || !isString(payload.get("sessionId")) || !isString(payload.get("title"))) {
            return;
        }
        session.getState().syncCompletionTitle(payload.get("sessionId").getAsString(), payload.get("title").getAsString());
    }

    private static boolean isString(JsonElement value) {
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString();
    }

    private static String stringOrEmpty(JsonObject object, String name) {
        return stringOrDefault(object, name, "");
    }

    private static String stringOrDefault(JsonObject object, String name, String fallback) {
        if (!object.has(name) || object.get(name).isJsonNull()) {
            return fallback;
        }
        String value = object.get(name).getAsString();
        return value != null ? value : fallback;
    }

    /**
     * Re-send the real loading state. The webview asks when a send it
     * dispatched has not started streaming within its immunity window: the
     * loading reset it swallowed meanwhile may have been that turn's only one.
     */
    private void handleSyncLoadingState() {
        ClaudeSession session = context.getSession();
        if (session == null) {
            return;
        }
        boolean loading = session.isLoading() || sendsBeforeTurnStart.get() > 0;
        callJavaScript("showLoading", String.valueOf(loading));
    }

    /**
     * Interrupt the current session.
     */
    private void handleInterruptSession() {
        ClaudeSession session = this.context.getSession();
        SessionState state = session.getState();
        Object turnOwner;
        CompletableFuture<Void> interrupted;
        synchronized (state.getMessageStateLock()) {
            turnOwner = state.getTurnOwner();
            interrupted = session.interrupt();
        }
        interrupted.thenRun(() -> ApplicationManager.getApplication().invokeLater(() -> {
            synchronized (state.getMessageStateLock()) {
                // Native activity can release queued input before the Stop reply
                // reaches the EDT. Only the interrupted turn may consume this cleanup.
                if (this.context.getSession() != session || !state.isCurrentTurn(turnOwner) || this.sendsBeforeTurnStart.get() > 0) {
                    return;
                }
                // The Gemini bridge has already answered agy's pending approval as cancelled.
                if ("gemini".equals(session.getProvider())) {
                    this.clearPendingPermissions.run();
                }
                this.context.callJavaScript("onStreamEnd");
                this.context.callJavaScript("showLoading", "false");
            }
        }));
    }

    /**
     * Restart the session.
     */
    private void handleRestartSession() {
        context.getSession().restart().thenRun(() -> {
            ApplicationManager.getApplication().invokeLater(() -> {});
        });
    }

    /**
     * Determine the appropriate working directory.
     */
    private String determineWorkingDirectory() {
        ClaudeSession session = this.context.getSession();
        if (session != null && "codex".equals(session.getProvider())
                && session.getSessionId() != null && session.getCwd() != null && !session.getCwd().isBlank()) {
            return session.getCwd();
        }
        String projectPath = context.getProject().getBasePath();

        // Prefer the user-configured working directory first, normalized so that
        // relative segments (e.g. "..") are collapsed. This must match the directory
        // history is stored under (see WorkingDirectoryManager#resolveEffectiveWorkingDirectory).
        if (projectPath != null && new File(projectPath).exists()) {
            try {
                com.github.claudecodegui.settings.CodemossSettingsService settingsService =
                        new com.github.claudecodegui.settings.CodemossSettingsService();
                String resolvedPath = settingsService.getEffectiveWorkingDirectory(projectPath);
                if (resolvedPath != null && !resolvedPath.isEmpty()) {
                    LOG.info("[SessionHandler] Using working directory: " + resolvedPath);
                    return resolvedPath;
                }
            } catch (Exception e) {
                LOG.warn("[SessionHandler] Failed to resolve working directory: " + e.getMessage());
            }
        }

        // When projectPath is invalid (null or missing), try the active file's
        // parent directory first — typical case: single-file temporary project
        // (projectPath in /tmp) while the actual file is under the user's home.
        if (projectPath == null || !new File(projectPath).exists()) {
            String activeFileDir = resolveWorkingDirectoryFromActiveFile(projectPath);
            if (activeFileDir != null && !activeFileDir.isEmpty()) {
                return activeFileDir;
            }
            String userHome = NodeDetector.resolveHomeForFileOps();
            LOG.warn("[SessionHandler] Using user home directory as fallback: " + userHome);
            return userHome;
        }

        // Use project root as the default working directory.
        return projectPath;
    }

    private TurnSendPreferences extractTurnSendPreferences(JsonObject payload, String sourceLabel) {
        String requestedPermissionMode = null;
        if (payload != null && payload.has("permissionMode") && !payload.get("permissionMode").isJsonNull()) {
            String mode = payload.get("permissionMode").getAsString();
            if (SessionState.isValidPermissionMode(mode)) {
                requestedPermissionMode = mode;
            } else {
                LOG.warn("[SessionHandler] Ignoring invalid permissionMode from " + sourceLabel + ": " + mode);
            }
        }
        String requestedCodexFastMode = payload != null && payload.has("codexFastMode")
                && !payload.get("codexFastMode").isJsonNull()
                ? payload.get("codexFastMode").getAsString()
                : null;
        String clientMessageId = payload != null && payload.has("clientMessageId")
                && !payload.get("clientMessageId").isJsonNull()
                ? payload.get("clientMessageId").getAsString()
                : null;
        return new TurnSendPreferences(
                requestedPermissionMode,
                extractReasoningEffort(payload),
                requestedCodexFastMode,
                extractDshPreset(payload),
                extractOmpApprovalMode(payload),
                clientMessageId,
                extractNativeCodexSettings(payload),
                extractClaudeUltracode(payload),
                extractGeminiSandbox(payload)
        );
    }

    static Boolean extractClaudeUltracode(JsonObject payload) {
        return extractBooleanField(payload, "claudeUltracode");
    }

    static Boolean extractGeminiSandbox(JsonObject payload) {
        return extractBooleanField(payload, "geminiSandbox");
    }

    private static Boolean extractBooleanField(JsonObject payload, String fieldName) {
        if (payload == null || !payload.has(fieldName)) {
            return null;
        }
        var value = payload.get(fieldName);
        return value.isJsonPrimitive() && value.getAsJsonPrimitive().isBoolean()
                ? value.getAsBoolean() : null;
    }

    private String extractReasoningEffort(JsonObject payload) {
        if (payload == null || !payload.has("reasoningEffort") || payload.get("reasoningEffort").isJsonNull()) {
            return null;
        }
        return payload.get("reasoningEffort").getAsString();
    }

    private String extractDshPreset(JsonObject payload) {
        if (payload == null || !payload.has("dshPreset") || payload.get("dshPreset").isJsonNull()) {
            return null;
        }
        String preset = payload.get("dshPreset").getAsString();
        return SessionState.isValidDshPreset(preset) ? preset.trim() : null;
    }

    /**
     * The OMP approval mode this message was sent with ("" = OMP's own setting),
     * or null when the payload states none.
     */
    private String extractOmpApprovalMode(JsonObject payload) {
        if (payload == null || !payload.has("ompApprovalMode") || payload.get("ompApprovalMode").isJsonNull()) {
            return null;
        }
        return SessionState.normalizeOmpApprovalMode(payload.get("ompApprovalMode").getAsString());
    }

    private JsonObject extractNativeCodexSettings(JsonObject payload) {
        JsonObject result = new JsonObject();
        result.addProperty("cwdExplicit", this.context.getSession() != null
                && this.context.getSession().getState().isCodexCwdExplicit());
        if (payload == null || !payload.has("codexSettings")
                || !payload.get("codexSettings").isJsonObject()) {
            return result;
        }
        JsonObject source = payload.getAsJsonObject("codexSettings");
        for (String key : new String[] {"collaborationMode", "approvalPreset", "sandboxSelection"}) {
            if (source.has(key) && source.get(key).isJsonPrimitive()) {
                String value = source.get(key).getAsString();
                if (value != null && !value.trim().isEmpty()) {
                    result.addProperty(key, value.trim());
                }
            }
        }
        if (source.has("skills") && source.get("skills").isJsonArray()) {
            JsonArray skills = new JsonArray();
            for (JsonElement entry : source.getAsJsonArray("skills")) {
                if (!entry.isJsonObject()) {
                    continue;
                }
                JsonObject skill = entry.getAsJsonObject();
                if (skill.has("name") && skill.get("name").isJsonPrimitive()
                        && skill.has("path") && skill.get("path").isJsonPrimitive()) {
                    JsonObject identity = new JsonObject();
                    identity.add("name", skill.get("name").deepCopy());
                    identity.add("path", skill.get("path").deepCopy());
                    skills.add(identity);
                }
            }
            result.add("skills", skills);
        }
        return result;
    }

    /**
     * Tries to infer a working directory from the currently active file.
     * Returns the parent directory only when the file is outside project root;
     * otherwise returns null.
     */
    private String resolveWorkingDirectoryFromActiveFile(String projectPath) {
        try {
            VirtualFile[] selectedFiles = ApplicationManager.getApplication().runReadAction(
                    (com.intellij.openapi.util.Computable<VirtualFile[]>) () ->
                            FileEditorManager.getInstance(context.getProject()).getSelectedFiles()
            );
            if (selectedFiles == null || selectedFiles.length == 0) {
                return null;
            }

            for (VirtualFile selectedFile : selectedFiles) {
                if (selectedFile == null || !selectedFile.isInLocalFileSystem()) {
                    continue;
                }

                String selectedPath = selectedFile.getPath();
                if (selectedPath == null || selectedPath.isEmpty()) {
                    continue;
                }

                File localFile = new File(selectedPath);
                if (!localFile.exists()) {
                    continue;
                }

                String filePath = localFile.getAbsolutePath();
                String candidateDir = localFile.isDirectory()
                        ? filePath
                        : localFile.getParent();
                if (candidateDir == null || candidateDir.isEmpty()) {
                    continue;
                }

                if (projectPath != null && !projectPath.isEmpty() && isPathWithin(filePath, projectPath)) {
                    continue;
                }

                LOG.info("[SessionHandler] Active file is outside project root, using its parent as working directory: "
                        + candidateDir + " (activeFile=" + filePath + ", projectPath=" + projectPath + ")");
                return candidateDir;
            }
        } catch (Exception e) {
            LOG.debug("[SessionHandler] Failed to resolve working directory from active file: " + e.getMessage());
        }

        return null;
    }

    /**
     * Checks whether childPath is inside basePath (including equality).
     */
    private boolean isPathWithin(String childPath, String basePath) {
        if (childPath == null || basePath == null) {
            return false;
        }

        try {
            Path child = Paths.get(childPath).toAbsolutePath().normalize();
            Path base = Paths.get(basePath).toAbsolutePath().normalize();
            return child.startsWith(base);
        } catch (Exception ignored) {
            return childPath.startsWith(basePath);
        }
    }
}
