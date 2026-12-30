package com.github.claudecodegui.session;

import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.permission.PermissionManager;
import com.github.claudecodegui.permission.PermissionRequest;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.grok.GrokSDKBridge;
import com.github.claudecodegui.provider.common.MarkerCliBridge;
import com.github.claudecodegui.provider.pi.PiCliBridge;
import com.github.claudecodegui.provider.zcode.ZcodeSDKBridge;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.settings.SessionSupplierCatalog;
import com.github.claudecodegui.settings.SessionSupplierStateService;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.Project;

import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BooleanSupplier;

/**
 * Session management for Claude conversations.
 * Maintains state and message history for a single chat session.
 */
public class ClaudeSession {

    private static final Logger LOG = Logger.getInstance(ClaudeSession.class);

    private final Gson gson = new Gson();
    private final Project project;
    /** Start time of the latest submitted turn, retained across Webview rebuilds. */
    private volatile long lastTurnStartedAtMillis;

    /**
     * Flag set when the user manually interrupts the current turn (clicks Stop).
     * Checked by {@link com.github.claudecodegui.ui.toolwindow.ClaudeChatWindow#onStreamEnded()}
     * to suppress the task-completion notification sound for manual stops.
     * Reset to {@code false} at the start of each new {@link #send} call.
     */
    private volatile boolean manuallyInterrupted = false;

    /**
     * Turn owner claimed when a Codex control operation started waiting.
     * Ending the wait may only clear the waiting state while
     * no send has claimed it in the meantime; guarded by messageStateLock.
     */
    private volatile long codexStopRevision;

    public long getCodexStopRevision() {
        return codexStopRevision;
    }

    private Object codexControlWaitingTurnOwner;
    private String codexControlWaitingSessionEpoch;

    // Session state manager
    private final com.github.claudecodegui.session.SessionState state;

    // Message processors
    private final com.github.claudecodegui.session.MessageParser messageParser;
    private final com.github.claudecodegui.session.MessageMerger messageMerger;

    // Context collector
    private final SessionContextService contextService;
    private final GrokSDKBridge grokSDKBridge;
    private final ZcodeSDKBridge zcodeSDKBridge;
    private final SessionProviderRouter providerRouter;
    private final SessionSendService sendService;
    private final SessionMessageOrchestrator messageOrchestrator;
    private final SessionSteerService steerService;

    // Callback facade
    private final SessionCallbackFacade callbackFacade;

    // SDK bridges
    private final ClaudeSDKBridge claudeSDKBridge;
    private final CodexSDKBridge codexSDKBridge;
    private final PiCliBridge piCliBridge;

    // Permission manager
    private final PermissionManager permissionManager = new PermissionManager();

    /**
     * Represents a single message in the conversation.
     */
    public static class Message {
        public enum Type {
            USER, ASSISTANT, SYSTEM, ERROR
        }

        public Type type;
        // Provider callbacks and history reloads share SessionState's message lock;
        // transport snapshots are captured while that lock is held before any async
        // serialization begins.
        public volatile String content;
        public long timestamp;
        public volatile JsonObject raw; // Raw message data from SDK

        public Message(Type type, String content) {
            this.type = type;
            this.content = content;
            this.timestamp = System.currentTimeMillis();
        }

        public Message(Type type, String content, JsonObject raw) {
            this(type, content);
            this.raw = raw;
        }

        /**
         * Creates an error row carrying the submission that failed.
         *
         * @param content error text
         * @param clientMessageId submission identity, when available
         * @return error message
         */
        public static Message error(String content, String clientMessageId) {
            Message message = new Message(Type.ERROR, content);
            if (clientMessageId != null) {
                // A failed startup can reach the page without its user-message prefix.
                message.raw = new JsonObject();
                message.raw.addProperty("clientMessageId", clientMessageId);
            }
            return message;
        }
    }

    /**
     * Callback interface for session events.
     */
    public interface SessionCallback {
        void onMessageUpdate(List<Message> messages);

        void onStateChange(boolean busy, boolean loading, String error);

        default void onStatusMessage(String message) {
        }

        /** Publishes an identity, or an empty string when a missing transcript retires it. */
        void onSessionIdReceived(String sessionId);

        default void onSessionIdReceived(String sessionId, String transitionToken) {
            onSessionIdReceived(sessionId);
        }

        void onPermissionRequested(PermissionRequest request);

        void onThinkingStatusChanged(boolean isThinking);

        void onSlashCommandsReceived(List<String> slashCommands);

        void onNodeLog(String log);

        void onSummaryReceived(String summary);

        // Streaming callback methods (with default implementations for backward compatibility)
        default void onStreamStart() {
        }

        default void onStreamEnd() {
        }

        default void onContentDelta(String delta) {
        }

        default void onThinkingDelta(String delta) {
        }

        /**
         * Called when a block reset signal is received during streaming.
         * This indicates a new assistant message has started within the stream
         * (e.g., after a tool_use loop iteration), so the frontend can record
         * the boundary while retaining cumulative streaming content for reconciliation.
         */
        default void onBlockReset() {
        }

        /**
         * Called when the assistant transcript is divided by a compaction boundary.
         * Deltas received before this callback belong to the previous assistant row;
         * deltas after it start a new row following the compaction rows.
         */
        default void onCompactionBoundary() {
        }

        default void onUsageUpdate(int usedTokens, int maxTokens) {
        }

        default void onUserMessageUuidPatched(String content, String uuid) {
        }

        /** Correlate delayed UUID updates with the original submission when its ID is known. */
        default void onUserMessageUuidPatched(String content, String uuid, String clientMessageId) {
            this.onUserMessageUuidPatched(content, uuid);
        }

        /**
         * Called when a Claude Code task_* SDK system event is received
         * (task_started / task_progress / task_notification).
         *
         * <p>Async subagents (Agent/Task tool invoked with run_in_background:true) run
         * in a background sidechain whose detailed
         * messages never enter the main SDK stream. The main stream only carries these
         * lightweight system events, which carry the agent's lifecycle signals: launch,
         * per-tool progress, and terminal completion (with result + usage). Forwarding
         * them to the frontend lets the subagent list reflect real running/completed
         * state instead of being stuck on the launch summary.</p>
         */
        default void onTaskEvent(String eventJson) {
        }

        /**
         * Called when the ai-bridge perpetual reader forwards an assistant
         * message body produced by a background follow-up turn (inter-turn).
         *
         * <p>These bodies never ride the normal [MESSAGE] stream because no user
         * turn is active when the CLI generates them, and the session_updated
         * reload that also recovers them from JSONL is best-effort. Forwarding
         * them live lets the chat surface the AI's analysis of a completed
         * background task without a manual reload.</p>
         */
        default void onInterTurnMessage(String messageJson) {
        }

        /**
         * Called when the native Codex app-server emits a structured runtime event.
         *
         * @param eventJson serialized event envelope
         */
        default void onCodexRuntimeEvent(String eventJson) {
        }

        /**
         * Called when Claude history page metadata is available (for pagination).
         * @param sessionId the session ID
         * @param fromTurn the first turn index in the current page
         * @param totalTurns total number of turns in the session
         * @param hasMore whether there are more pages to load
         * @param cursorReset true when the server rejected the client cursor and
         *        returned the latest page instead; the client must treat the
         *        current transcript as replaced, not prepended
         * @param sessionTitle CLI-derived session title (customTitle/aiTitle/
         *        summary/lastPrompt/firstPrompt chain) carried with the page, or
         *        null when the transcript has none; lets the header stay stable
         *        when the loaded page does not include the session's first prompt
         */
        default void onClaudeHistoryPageInfo(String sessionId, int fromTurn, int totalTurns, boolean hasMore, boolean cursorReset, String sessionTitle) {
        }

        /**
         * Called when an earlier Claude history page fails to load.
         * @param sessionId the session ID, or null when unknown
         * @param message human-readable error description
         */
        default void onClaudeHistoryPageError(String sessionId, String message) {
        }

        /**
         * Called with an authoritative steer receipt (accepted, folded,
         * undelivered or rejected).
         *
         * @param receipt {steerId, sessionId, status, steerUuid?, rowUuid?,
         *                atResult?, reason?}
         */
        default void onSteerReceipt(JsonObject receipt) {
        }

        /**
         * Called with the live runtime's steer capability, the only source for
         * the webview's {@code capabilities.steer}.
         *
         * @param capabilities {sessionId, steer}
         */
        default void onSteerCapabilities(JsonObject capabilities) {
        }
    }

    public ClaudeSession(
            Project project,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            Map<String, MarkerCliBridge> cliBridges
    ) {
        this(project, claudeSDKBridge, codexSDKBridge, cliBridges, null);
    }

    public ClaudeSession(
            Project project,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            Map<String, MarkerCliBridge> cliBridges,
            GrokSDKBridge grokSDKBridge
    ) {
        this(project, claudeSDKBridge, codexSDKBridge, cliBridges, grokSDKBridge, null);
    }

    public ClaudeSession(
            Project project,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            Map<String, MarkerCliBridge> cliBridges,
            GrokSDKBridge grokSDKBridge,
            ZcodeSDKBridge zcodeSDKBridge
    ) {
        this.project = project;
        this.claudeSDKBridge = claudeSDKBridge;
        this.codexSDKBridge = codexSDKBridge;
        this.piCliBridge = cliBridges != null && cliBridges.get("pi") instanceof PiCliBridge bridge
                ? bridge : null;

        // Initialize managers
        this.state = new com.github.claudecodegui.session.SessionState();
        if (project != null) {
            initializeSupplierDefaults();
        }
        this.messageParser = new com.github.claudecodegui.session.MessageParser();
        this.messageMerger = new com.github.claudecodegui.session.MessageMerger();
        this.callbackFacade = new SessionCallbackFacade(project);
        this.contextService = new SessionContextService(project);
        this.grokSDKBridge = grokSDKBridge;
        this.zcodeSDKBridge = zcodeSDKBridge;
        this.providerRouter = new SessionProviderRouter(
                claudeSDKBridge, codexSDKBridge, cliBridges, this.grokSDKBridge, this.zcodeSDKBridge);
        this.steerService = new SessionSteerService(
                claudeSDKBridge, codexSDKBridge, this.piCliBridge, callbackFacade::notifySteerReceipt);
        this.sendService = new SessionSendService(
                project,
                state,
                callbackFacade,
                messageParser,
                messageMerger,
                gson,
                claudeSDKBridge,
                codexSDKBridge,
                cliBridges,
                contextService,
                this.grokSDKBridge,
                this.zcodeSDKBridge);
        this.messageOrchestrator = new SessionMessageOrchestrator(
                project,
                state,
                messageParser,
                callbackFacade,
                new SessionMessageOrchestrator.SessionHistoryAccess() {
                    @Override
                    public List<JsonObject> getProviderSessionMessages(String provider, String sessionId, String cwd) {
                        return ClaudeSession.this.providerRouter.getSessionMessages(provider, sessionId, cwd,
                                ClaudeSession.this.state.getChannelId());
                    }

                    @Override
                    public List<JsonObject> getProviderSessionMessages(
                            String provider,
                            String sessionId,
                            String cwd,
                            BooleanSupplier cancellation
                    ) {
                        return providerRouter.getSessionMessages(provider, sessionId, cwd,
                                ClaudeSession.this.state.getChannelId(), cancellation);
                    }

                    @Override
                    public JsonObject getLatestClaudeUserMessage(String sessionId, String cwd) {
                        return claudeSDKBridge.getLatestClaudeUserMessage(sessionId, cwd);
                    }

                    @Override
                    public JsonObject getProviderSessionMessagesPage(String sessionId, String cwd, Integer beforeTurn, int limit) {
                        return claudeSDKBridge.getSessionMessagesPage(sessionId, cwd, beforeTurn, limit);
                    }

                    @Override
                    public JsonObject getProviderSessionMessagesPage(
                            String sessionId,
                            String cwd,
                            Integer beforeTurn,
                            int limit,
                            BooleanSupplier cancellation
                    ) {
                        return claudeSDKBridge.getSessionMessagesPage(
                                sessionId, cwd, beforeTurn, limit, cancellation);
                    }
                }
        );

        // Set up permission manager callback
        permissionManager.setOnPermissionRequestedCallback(request -> {
            SessionExecutionOwnership execution = state.currentExecutionOwnership();
            if (execution != null) {
                execution.bindInteraction(SessionExecutionState.WaitReason.PERMISSION, request.getResultFuture());
            }
            callbackFacade.notifyPermissionRequested(request);
        });
    }

    public void setCallback(SessionCallback callback) {
        callbackFacade.setCallback(callback);
    }

    /** Creates a Codex control receiver fenced to the current operation and session. */
    public com.github.claudecodegui.provider.common.MessageCallback createCodexControlCallback() {
        return new CodexMessageHandler(this.state, this.callbackFacade.getCallbackHandler(), false);
    }

    /**
     * Claims an idle session's waiting state for a native control operation.
     *
     * @param waiting whether to begin or end the control wait
     * @return whether the control wait was accepted or released
     */
    public boolean setCodexControlWaiting(boolean waiting) {
        synchronized (this.state.getMessageStateLock()) {
            if (waiting) {
                if (this.state.isBusy() || this.state.isLoading()) {
                    return false;
                }
                // Controls claim their own turn so a trailing terminal cannot
                // release a newer send or another control's waiting state.
                this.codexControlWaitingTurnOwner = this.state.beginTurn();
                this.codexControlWaitingSessionEpoch = this.state.getRuntimeSessionEpoch();
            } else {
                Object owner = this.codexControlWaitingTurnOwner;
                String epoch = this.codexControlWaitingSessionEpoch;
                this.codexControlWaitingTurnOwner = null;
                this.codexControlWaitingSessionEpoch = null;
                if (owner == null || !this.state.isCurrentTurn(owner)
                        || !Objects.equals(epoch, this.state.getRuntimeSessionEpoch())) {
                    return false;
                }
                // The operation has completed, so no further evidence can arrive. A still-live turn was
                // rejected before any callback, or Stop deferred its failure; a settled turn keeps its outcome.
                this.state.getExecutionState().finish(this.state.executionTurnForOwner(owner),
                        SessionExecutionState.Outcome.FAILED, true);
                this.state.setBusy(false);
                this.state.setLoading(false);
            }
        }
        this.callbackFacade.notifyStateChange(this.state.isBusy(), this.state.isLoading(), null);
        return true;
    }

    EditorContextCollector createContextCollector(QuickFixTarget target) {
        EditorContextCollector collector = new EditorContextCollector(project, target);
        sendService.prepareContextCollector(collector);
        return collector;
    }

    public SessionMessageOrchestrator getOrchestrator() {
        return messageOrchestrator;
    }

    // Getters - delegated to SessionState
    public String getSessionId() {
        return state.getSessionId();
    }

    public String getChannelId() {
        return state.getChannelId();
    }

    public boolean isBusy() {
        return state.isBusy();
    }

    public boolean isLoading() {
        return state.isLoading();
    }

    public String getError() {
        return state.getError();
    }

    /**
     * Returns whether the current (or most recent) turn was manually interrupted
     * by the user clicking Stop. Used to suppress the task-completion sound.
     *
     * @return {@code true} if the user manually interrupted the current turn
     */
    public boolean isManuallyInterrupted() {
        return manuallyInterrupted;
    }

    public List<Message> getMessages() {
        return state.getMessages();
    }

    /**
     * Return a deep snapshot that can safely cross asynchronous transport boundaries.
     *
     * @return an independent message snapshot
     */
    public List<Message> getMessagesSnapshot() {
        return state.getMessagesSnapshot();
    }

    /**
     * Append an inter-turn row forwarded by the ai-bridge perpetual reader to
     * this session's message list.
     *
     * <p>These rows never ride the normal stream — no user turn is active when
     * the CLI generates them — so without this the next {@code updateMessages}
     * snapshot would be shorter than the frontend list (which appends its own
     * live copy) and the positional shrink guard would misalign. Parsing goes
     * through {@link MessageParser#parseServerMessage} so the live path and a
     * history reload agree on what is a real row: sidechain rows, the
     * {@code "No response requested."} placeholder and command-tag user rows
     * are dropped, and a tool_result-only user row becomes the
     * {@code "[tool_result]"} marker row the frontend already understands.</p>
     *
     * @param raw the SDK message object forwarded by the daemon
     * @return false when a user turn already owns the tail, so the caller must
     *         not forward the row either
     */
    public boolean appendInterTurnMessage(JsonObject raw) {
        if (raw == null) {
            return true;
        }
        Message parsed;
        try {
            parsed = messageParser.parseServerMessage(raw);
        } catch (RuntimeException e) {
            // A malformed row must not abort the caller: ClaudeChatWindow
            // forwards the same payload to the webview immediately after this
            // call, so throwing here would drop the live message entirely.
            LOG.debug("[ClaudeSession] Skipping unparseable inter-turn message", e);
            return true;
        }
        SessionState sessionState = state;
        synchronized (sessionState.getMessageStateLock()) {
            // A still-running send already published its question under this lock.
            // Once its native result has arrived, a non-streaming send may still
            // await daemon completion, but its transcript is ready for the follow-up.
            if (sessionState.isBusy() && sessionState.getExecutionState().hasLiveTurn()) {
                return false;
            }
            if (parsed == null) {
                return true;
            }
            String uuid = rawUuid(parsed);
            if (uuid != null) {
                for (Message existing : sessionState.getMessagesReference()) {
                    if (uuid.equals(rawUuid(existing))) {
                        return true;
                    }
                }
            }
            sessionState.addMessage(parsed);
        }
        return true;
    }

    /**
     * Read the CLI-assigned uuid of a message, or null when it carries none.
     */
    private static String rawUuid(Message message) {
        JsonObject raw = message.raw;
        if (raw == null || !raw.has("uuid") || raw.get("uuid").isJsonNull()) {
            return null;
        }
        return raw.get("uuid").getAsString();
    }

    /**
     * 提供底层会话状态访问，用于历史恢复等需要直接重建会话内存态的场景。
     */
    public SessionState getState() {
        return state;
    }

    public String getSummary() {
        return state.getSummary();
    }

    public long getLastModifiedTime() {
        return state.getLastModifiedTime();
    }

    /**
     * Set session ID and working directory (used for session restoration).
     *
     * @param sessionId selected session or native thread id
     * @param cwd restored working directory
     */
    public void setSessionInfo(String sessionId, String cwd) {
        setSessionInfo(sessionId, cwd, null);
    }

    /** Correlates restored identity with the history transition that accepted it. */
    public void setSessionInfo(String sessionId, String cwd, String transitionToken) {
        setSessionInfo(sessionId, cwd, transitionToken, null);
    }

    /** Restore an explicit tab binding before publishing the restored session identity. */
    public void setSessionInfo(String sessionId, String cwd, String transitionToken, String restoredSupplierId) {
        synchronized (this.state.getMessageStateLock()) {
            if (restoredSupplierId != null && SessionSupplierCatalog.supports(state.getProvider())) {
                state.setSupplierId(state.getProvider(), restoredSupplierId);
            } else if (project != null && sessionId != null && SessionSupplierCatalog.supports(state.getProvider())) {
                SessionSupplierStateService bindings = SessionSupplierStateService.getInstance();
                String savedSupplier = bindings == null ? null : bindings.getSupplier(state.getProvider(), sessionId);
                if (savedSupplier != null) {
                    state.setSupplierId(state.getProvider(), savedSupplier);
                } else if (!Objects.equals(sessionId, state.getSessionId())) {
                    state.setSupplierId(state.getProvider(), SessionSupplierCatalog.defaultId(new CodemossSettingsService(), state.getProvider()));
                }
            }
            if ("codex".equals(this.state.getProvider())
                    && !Objects.equals(sessionId, this.state.getSessionId())) {
                // Codex history reuses this facade. Retire the old receiver and
                // wait before publishing the newly selected thread's history.
                this.state.rotateRuntimeSessionEpoch();
                this.codexControlWaitingTurnOwner = null;
                this.codexControlWaitingSessionEpoch = null;
                this.state.setBusy(false);
                this.state.setLoading(false);
                this.state.setError(null);
            }
            this.state.setCodexCwdExplicit(false);
            this.state.setRestoredSessionId(sessionId);
            // A pending steer belongs to the session it was injected into; it must
            // not settle (or be retried) against the newly selected one.
            this.steerService.onSessionReplaced(sessionId);
            if (sessionId != null && !sessionId.trim().isEmpty()) {
                // Restored controls already use this default route before a send exists.
                // Keep Stop and the next send on that same runtime instead of claiming another writer.
                if ("codex".equals(this.state.getProvider()) && this.state.getChannelId() == null) {
                    this.state.setChannelId("codex");
                }
                this.callbackFacade.notifySessionIdReceived(sessionId, transitionToken);
            }
            if (cwd != null) {
                this.setCwd(cwd);
            } else {
                this.state.setCwd(null);
            }
        }
    }

    /**
     * Get the current working directory.
     */
    public String getCwd() {
        return state.getCwd();
    }

    /**
     * Set the working directory.
     */
    public void setCwd(String cwd) {
        state.setCwd(cwd);
        LOG.info("Working directory updated to: " + cwd);
    }

    /**
     * Launch Claude agent.
     * Reuses existing channelId if available, otherwise creates a new one.
     */
    public CompletableFuture<String> launchClaude() {
        if (state.getChannelId() != null) {
            return CompletableFuture.completedFuture(state.getChannelId());
        }

        state.setError(null);
        state.setChannelId(UUID.randomUUID().toString());

        return CompletableFuture.supplyAsync(() -> {
                    try {
                        // Validate and clean invalid sessionId (e.g., path instead of UUID)
                        String currentSessionId = state.getSessionId();
                        if (currentSessionId != null && (currentSessionId.contains("/") || currentSessionId.contains("\\"))) {
                            LOG.warn("sessionId looks like a path, resetting: " + currentSessionId);
                            state.setSessionId(null);
                            currentSessionId = null;
                        }

                        // Select SDK based on provider
                        String currentProvider = state.getProvider();
                        String currentChannelId = state.getChannelId();
                        String currentCwd = state.getCwd();
                        JsonObject result = providerRouter.launchChannel(
                                currentProvider,
                                currentChannelId,
                                currentSessionId,
                                currentCwd
                        );

                        // Check if sessionId exists and is not null
                        if (result.has("sessionId") && !result.get("sessionId").isJsonNull()) {
                            String newSessionId = result.get("sessionId").getAsString();
                            // Validate sessionId format (should be UUID format)
                            if (!newSessionId.contains("/") && !newSessionId.contains("\\")) {
                                state.setSessionId(newSessionId);
                                callbackFacade.notifySessionIdReceived(newSessionId);
                            } else {
                                LOG.warn("Ignoring invalid sessionId: " + newSessionId);
                            }
                        }

                        return currentChannelId;
                    } catch (Exception e) {
                        state.setError(e.getMessage());
                        state.setChannelId(null);
                        callbackFacade.notifyStateChange(state.isBusy(), state.isLoading(), state.getError());
                        throw new RuntimeException("Failed to launch: " + e.getMessage(), e);
                    }
                }).orTimeout(com.github.claudecodegui.config.TimeoutConfig.QUICK_OPERATION_TIMEOUT,
                        com.github.claudecodegui.config.TimeoutConfig.QUICK_OPERATION_UNIT)
                .exceptionally(ex -> {
                    if (ex instanceof java.util.concurrent.TimeoutException) {
                        String timeoutMsg = "Channel launch timed out (" +
                                com.github.claudecodegui.config.TimeoutConfig.QUICK_OPERATION_TIMEOUT + "s), please retry";
                        LOG.warn(timeoutMsg);
                        state.setError(timeoutMsg);
                        state.setChannelId(null);
                        callbackFacade.notifyStateChange(state.isBusy(), state.isLoading(), state.getError());
                        throw new RuntimeException(timeoutMsg);
                    }
                    throw new RuntimeException(ex.getCause());
                });
    }

    /**
     * Send a message using global agent settings.
     *
     * @deprecated Use {@link #send(String, String)} with explicit agent prompt instead.
     */
    @Deprecated
    public CompletableFuture<Void> send(String input) {
        return send(input, (List<Attachment>) null, null);
    }

    /**
     * Send a message with a specific agent prompt.
     * Used for per-tab independent agent selection.
     */
    public CompletableFuture<Void> send(String input, String agentPrompt) {
        return send(input, null, agentPrompt, null, null);
    }

    /**
     * Send a message with a specific agent prompt and file tags.
     * Used for Codex context injection.
     */
    public CompletableFuture<Void> send(String input, String agentPrompt, List<String> fileTagPaths) {
        return send(input, null, agentPrompt, fileTagPaths, null);
    }

    /**
     * Send a message with a specific agent prompt, file tags and requested permission mode.
     * requestedPermissionMode priority: payload > sessionMode > default.
     */
    public CompletableFuture<Void> send(String input, String agentPrompt, List<String> fileTagPaths, String requestedPermissionMode) {
        return send(input, null, agentPrompt, fileTagPaths, requestedPermissionMode, null, null);
    }

    /**
     * Send a message with a specific agent prompt, file tags, requested permission mode,
     * and requested reasoning effort.
     */
    public CompletableFuture<Void> send(
            String input,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort
    ) {
        return send(input, null, agentPrompt, fileTagPaths, requestedPermissionMode, requestedReasoningEffort, null);
    }

    /**
     * Send a message with a specific agent prompt, file tags, requested permission mode,
     * requested reasoning effort, and Codex fast mode.
     * The Codex fast mode maps to the official service tier used by Codex CLI /fast.
     */
    public CompletableFuture<Void> send(
            String input,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode
    ) {
        return send(input, null, agentPrompt, fileTagPaths, requestedPermissionMode,
                requestedReasoningEffort, requestedCodexFastMode, null);
    }

    /**
     * Send a message with an optional DSH agent preset.
     */
    public CompletableFuture<Void> send(
            String input,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset
    ) {
        return send(input, null, agentPrompt, fileTagPaths, requestedPermissionMode,
                requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset);
    }

    /**
     * Send a message while preserving a frontend-generated client identity.
     *
     * @param input user input text
     * @param agentPrompt application role instructions
     * @param fileTagPaths selected file references
     * @param requestedPermissionMode requested permission mode
     * @param requestedReasoningEffort requested reasoning effort
     * @param requestedCodexFastMode requested Codex service tier
     * @param requestedDshPreset requested DSH preset
     * @param clientMessageId frontend submission identity
     * @return future completed after the provider turn
     */
    public CompletableFuture<Void> send(
            String input,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset,
            String clientMessageId
    ) {
        return send(input, null, agentPrompt, fileTagPaths, requestedPermissionMode,
                requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset, null, clientMessageId, null);
    }

    /**
     * Send a text turn with a filtered native Codex settings snapshot.
     *
     * @param input user input text
     * @param agentPrompt application role instructions
     * @param fileTagPaths selected file references
     * @param requestedPermissionMode legacy compatibility mode
     * @param requestedReasoningEffort requested reasoning effort
     * @param requestedCodexFastMode requested Codex service tier
     * @param requestedDshPreset requested DSH preset
     * @param requestedOmpApprovalMode OMP approval mode of this message, or null when none is stated
     * @param clientMessageId frontend submission identity
     * @param nativeCodexSettings filtered native Codex settings
     * @return future completed after the provider turn
     */
    public CompletableFuture<Void> send(
            String input,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset,
            String requestedOmpApprovalMode,
            String clientMessageId,
            JsonObject nativeCodexSettings
    ) {
        return send(input, null, agentPrompt, fileTagPaths, requestedPermissionMode,
                requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset,
                requestedOmpApprovalMode, clientMessageId, nativeCodexSettings);
    }

    public CompletableFuture<Void> send(
            String input, String agentPrompt, List<String> fileTagPaths,
            String requestedPermissionMode, String requestedReasoningEffort,
            String requestedCodexFastMode, String requestedDshPreset, String clientMessageId,
            JsonObject nativeCodexSettings, Boolean requestedClaudeUltracode
    ) {
        return send(input, null, agentPrompt, fileTagPaths, requestedPermissionMode,
                requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset,
                null, clientMessageId, nativeCodexSettings, requestedClaudeUltracode);
    }

    /**
     * Send a message with attachments using global agent settings.
     *
     * @deprecated Use {@link #send(String, List, String)} with explicit agent prompt instead.
     */
    @Deprecated
    public CompletableFuture<Void> send(String input, List<Attachment> attachments) {
        return send(input, attachments, null, null, null);
    }

    /**
     * Send a message with attachments and a specific agent prompt.
     * Used for per-tab independent agent selection.
     *
     * @param input       User input text
     * @param attachments List of attachments (nullable)
     * @param agentPrompt Agent prompt (falls back to global setting if null)
     */
    public CompletableFuture<Void> send(String input, List<Attachment> attachments, String agentPrompt) {
        return send(input, attachments, agentPrompt, null, null);
    }

    /**
     * Send a message with attachments, agent prompt, and file tags.
     * Used for Codex context injection.
     *
     * @param input        User input text
     * @param attachments  List of attachments (nullable)
     * @param agentPrompt  Agent prompt (falls back to global setting if null)
     * @param fileTagPaths File tag paths for Codex context injection
     */
    public CompletableFuture<Void> send(String input, List<Attachment> attachments, String agentPrompt, List<String> fileTagPaths) {
        return send(input, attachments, agentPrompt, fileTagPaths, null);
    }

    /**
     * Send a message with attachments, agent prompt, file tags, and a requested permission mode.
     * The effective mode is resolved with priority:
     * Priority: requestedPermissionMode > sessionMode > default.
     */
    public CompletableFuture<Void> send(
            String input,
            List<Attachment> attachments,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode
    ) {
        return send(input, attachments, agentPrompt, fileTagPaths, requestedPermissionMode, null, null);
    }

    /**
     * Send a message with attachments, agent prompt, file tags, requested permission mode,
     * requested reasoning effort, and Codex fast mode.
     * The effective mode is resolved with priority:
     * Priority: requestedPermissionMode > sessionMode > default.
     * The Codex fast mode maps to the official service tier used by Codex CLI /fast.
     */
    public CompletableFuture<Void> send(
            String input,
            List<Attachment> attachments,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode
    ) {
        return send(input, attachments, agentPrompt, fileTagPaths, requestedPermissionMode,
                requestedReasoningEffort, requestedCodexFastMode, null);
    }

    /**
     * Send a message with attachments and an optional DSH agent preset.
     */
    public CompletableFuture<Void> send(
            String input,
            List<Attachment> attachments,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset
    ) {
        return send(input, attachments, agentPrompt, fileTagPaths, requestedPermissionMode,
                requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset, null);
    }

    /**
     * Send an attachment-aware message with a stable frontend client identity.
     *
     * @param input user input text
     * @param attachments user attachments
     * @param agentPrompt application role instructions
     * @param fileTagPaths selected file references
     * @param requestedPermissionMode requested permission mode
     * @param requestedReasoningEffort requested reasoning effort
     * @param requestedCodexFastMode requested Codex service tier
     * @param requestedDshPreset requested DSH preset
     * @param requestedClientMessageId frontend submission identity
     * @return future completed after the provider turn
     */
    public CompletableFuture<Void> send(
            String input,
            List<Attachment> attachments,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset,
            String requestedClientMessageId
    ) {
        return send(input, attachments, agentPrompt, fileTagPaths, requestedPermissionMode,
                requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset,
                null, requestedClientMessageId, null);
    }

    /**
     * Send an attachment-aware turn with a filtered native Codex settings snapshot.
     *
     * @param input user input text
     * @param attachments user attachments
     * @param agentPrompt application role instructions
     * @param fileTagPaths selected file references
     * @param requestedPermissionMode legacy compatibility mode
     * @param requestedReasoningEffort requested reasoning effort
     * @param requestedCodexFastMode requested Codex service tier
     * @param requestedDshPreset requested DSH preset
     * @param requestedOmpApprovalMode OMP approval mode of this message, or null when none is stated
     * @param requestedClientMessageId frontend submission identity
     * @param nativeCodexSettings filtered native Codex settings
     * @return future completed after the provider turn
     */
    public CompletableFuture<Void> send(
            String input,
            List<Attachment> attachments,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset,
            String requestedOmpApprovalMode,
            String requestedClientMessageId,
            JsonObject nativeCodexSettings
    ) {
        return send(input, attachments, agentPrompt, fileTagPaths, requestedPermissionMode,
                requestedReasoningEffort, requestedCodexFastMode, requestedDshPreset,
                requestedOmpApprovalMode, requestedClientMessageId, nativeCodexSettings, null);
    }

    /** Sends a turn with the Claude workflow mode captured at submission time. */
    public CompletableFuture<Void> send(
            String input,
            List<Attachment> attachments,
            String agentPrompt,
            List<String> fileTagPaths,
            String requestedPermissionMode,
            String requestedReasoningEffort,
            String requestedCodexFastMode,
            String requestedDshPreset,
            String requestedOmpApprovalMode,
            String requestedClientMessageId,
            JsonObject nativeCodexSettings,
            Boolean requestedClaudeUltracode
    ) {
        TurnSendPreferences preferences = new TurnSendPreferences(
                requestedPermissionMode,
                requestedReasoningEffort,
                requestedCodexFastMode,
                requestedDshPreset,
                requestedOmpApprovalMode,
                requestedClientMessageId,
                nativeCodexSettings,
                requestedClaudeUltracode,
                null
        );
        return sendWithPreferences(input, attachments, agentPrompt, fileTagPaths, preferences);
    }

    /**
     * Keeps explicit per-turn preferences with the message across asynchronous context collection.
     */
    public CompletableFuture<Void> sendWithPreferences(
            String input,
            List<Attachment> attachments,
            String agentPrompt,
            List<String> fileTagPaths,
            TurnSendPreferences preferences
    ) {
        return sendTurn(input, attachments, agentPrompt, fileTagPaths, preferences, null);
    }

    /** Send a Quick Fix for the original editor without changing subsequent chat turns. */
    public CompletableFuture<Void> sendQuickFix(String input, QuickFixTarget target) {
        return sendTurn(input, null, null, null, TurnSendPreferences.EMPTY, Objects.requireNonNull(target));
    }

    private CompletableFuture<Void> sendTurn(String input, List<Attachment> attachments, String agentPrompt,
            List<String> fileTagPaths, TurnSendPreferences preferences, QuickFixTarget target) {
        TurnSendPreferences effectivePrefs = preferences != null ? preferences : TurnSendPreferences.EMPTY;
        lastTurnStartedAtMillis = System.currentTimeMillis();
        initializeSupplierDefaults();
        // Reset the manual-interrupt flag at the start of a new turn so that
        // a fresh send is not mistaken for a user-initiated stop.
        manuallyInterrupted = false;
        String normalizedInput = (input != null) ? input.trim() : "";
        Message userMessage = contextService.buildUserMessage(normalizedInput, attachments);
        String requestedClientMessageId = effectivePrefs.clientMessageId();
        String clientMessageId = requestedClientMessageId == null || requestedClientMessageId.trim().isEmpty()
                ? "cm-" + UUID.randomUUID() : requestedClientMessageId;
        // Claude can expand references before the first snapshot, so text alone cannot identify the optimistic send.
        String provider = this.state.getProvider();
        if (userMessage.raw != null && ("codex".equals(provider) || "claude".equals(provider))) {
            userMessage.raw.addProperty("clientMessageId", clientMessageId);
        }
        Object turnOwner = sendService.updateSessionStateForSend(userMessage, normalizedInput);
        SessionExecutionOwnership execution = state.executionOwnershipForOwner(turnOwner);

        TurnSendPreferences resolvedPrefs =
                effectivePrefs.withResolvedDefaults(clientMessageId, state.isClaudeUltracode());

        CompletableFuture<String> launch = launchClaude();
        if (execution != null) {
            execution.bindLifecycle(launch);
        }
        return launch.thenCompose(chId -> {
            if (!sendService.canSend(turnOwner)) {
                return CompletableFuture.completedFuture(null);
            }
            EditorContextCollector collector = createContextCollector(target);
            CompletableFuture<JsonObject> read = collector.collectContext();
            sendService.trackEditorRead(turnOwner, read);

            // Provider setup must not run under the read lock or on the shared timeout thread.
            return awaitBoundedEditorContext(read, EditorContextCollector.EDITOR_CONTEXT_MAX_WAIT_MS)
                    .thenComposeAsync(context -> {
                        if (!sendService.canSend(turnOwner)) {
                            return CompletableFuture.completedFuture(null);
                        }
                        JsonObject files = collector.contextForDispatch(context);
                        if (target != null && files == null) {
                            return CompletableFuture.failedFuture(new IllegalStateException(
                                    ClaudeCodeGuiBundle.message("quickfix.targetUnavailable")));
                        }
                        return sendService.sendMessageToProvider(chId, userMessage.content, attachments, files,
                                agentPrompt, fileTagPaths, resolvedPrefs, turnOwner);
                    }).thenCompose(v -> sendService.canSend(turnOwner)
                            ? this.messageOrchestrator.syncUserMessageUuidsAfterSend(turnOwner) : CompletableFuture.completedFuture(null));
        }).exceptionally(ex -> {
            if (execution != null) {
                execution.observeFailure(ex);
            }
            synchronized (state.getMessageStateLock()) {
                if (sendService.canSend(turnOwner)) {
                    state.setError(ex instanceof CompletionException && ex.getCause() != null
                            ? ex.getCause().getMessage() : ex.getMessage());
                    state.setBusy(false);
                    state.setLoading(false);
                    callbackFacade.notifyStateChange(state.isBusy(), state.isLoading(), state.getError());
                }
            }
            return null;
        }).whenComplete((ignored, failure) -> sendService.finishPendingSend(turnOwner));
    }

    static CompletableFuture<JsonObject> awaitBoundedEditorContext(
            CompletableFuture<JsonObject> contextFuture,
            long maxWaitMillis
    ) {
        if (contextFuture == null) {
            return CompletableFuture.completedFuture(new JsonObject());
        }
        return contextFuture
                .orTimeout(maxWaitMillis, TimeUnit.MILLISECONDS)
                .exceptionally(ex -> {
                    Throwable cause = ex instanceof CompletionException && ex.getCause() != null
                            ? ex.getCause() : ex;
                    if (cause instanceof TimeoutException) {
                        LOG.warn("Editor context not ready after " + maxWaitMillis + " ms");
                    } else if (!(cause instanceof java.util.concurrent.CancellationException)) {
                        LOG.warn("Editor context collection failed", cause);
                    }
                    return new JsonObject();
                });
    }

    static String readClientMessageId(JsonObject raw) {
        return primitiveField(raw, "clientMessageId");
    }

    /** Only the current prompt can own a new echo. Callers hold the message-state lock. */
    static Message pendingUserPrompt(List<Message> messages) {
        for (int i = messages.size() - 1; i >= 0; i--) {
            Message message = messages.get(i);
            if (message.type != Message.Type.USER || "[tool_result]".equals(message.content)
                    || MessageParser.isCompactSummaryRaw(message.raw)
                    || (message.raw != null && message.raw.has("steerId"))) {
                continue;
            }
            return message.content != null && !message.content.isEmpty() && rawUuid(message) == null ? message : null;
        }
        return null;
    }

    /** Capture the callback arguments before releasing the message-state lock. */
    record UserUuidPatch(String content, String uuid, String clientMessageId) { }

    /** Both sources can repeat a previous UUID before the new prompt reaches history. */
    static UserUuidPatch patchUserPromptUuid(List<Message> messages, String text, JsonObject row, String handlerClientId) {
        Message prompt = pendingUserPrompt(messages);
        String uuid = primitiveField(row, "uuid");
        if (prompt == null || !prompt.content.equals(text) || uuid == null || uuid.isBlank()) {
            return null;
        }
        String promptId = readClientMessageId(prompt.raw);
        String rowId = readClientMessageId(row);
        if ((handlerClientId != null && !handlerClientId.equals(promptId))
                || (rowId != null && !rowId.equals(promptId))) {
            return null;
        }
        boolean repeatedSend = false;
        for (Message message : messages) {
            if (message.type != Message.Type.USER) {
                continue;
            }
            String existingUuid = primitiveField(message.raw, "uuid");
            if (uuid.equals(existingUuid)) {
                return null;
            }
            if (message != prompt && existingUuid == null && text.equals(message.content)) {
                String earlierId = readClientMessageId(message.raw);
                repeatedSend |= earlierId != null && !earlierId.equals(promptId);
            }
        }
        // A handler identifies the current turn, but it can receive an earlier SDK echo.
        // Only use local send times. Restored rows can be stamped at load time.
        if (repeatedSend && rowId == null && promptId != null && !prompt.raw.has("timestamp")
                && predatesPrompt(primitiveField(row, "timestamp"), prompt.timestamp)) {
            return null;
        }
        if (prompt.raw == null) {
            prompt.raw = SessionMessageOrchestrator.createDefaultUserRaw(prompt.content);
        }
        prompt.raw.addProperty("uuid", uuid);
        return new UserUuidPatch(prompt.content, uuid, promptId);
    }

    private static boolean predatesPrompt(String timestamp, long sentAt) {
        if (timestamp == null) {
            return false;
        }
        if (timestamp.matches("[0-9]{13}")) {
            return Long.parseLong(timestamp) < sentAt;
        }
        try {
            long millis = Instant.parse(timestamp).toEpochMilli();
            // A seconds-only timestamp cannot order two sends within the same second.
            return timestamp.matches(".*\\.[0-9]{3}.*") ? millis < sentAt : millis / 1000 < sentAt / 1000;
        } catch (DateTimeParseException | ArithmeticException ignored) {
            return false;
        }
    }

    private void initializeSupplierDefaults() {
        initializeSupplierDefaults(new CodemossSettingsService());
    }

    void initializeSupplierDefaults(CodemossSettingsService settings) {
        for (String engine : List.of("claude", "codex")) {
            String current = state.getSupplierId(engine);
            if (current != null && !SessionSupplierCatalog.UNAVAILABLE.equals(current)) {
                continue;
            }
            String defaultId = SessionSupplierCatalog.defaultId(settings, engine);
            synchronized (state.getMessageStateLock()) {
                // Reading configuration must not overwrite an explicit selection made in the meantime.
                current = state.getSupplierId(engine);
                if (current == null || SessionSupplierCatalog.UNAVAILABLE.equals(current)) {
                    state.setSupplierId(engine, defaultId);
                }
            }
        }
    }

    /**
     * Interrupt the current execution.
     */
    public CompletableFuture<Void> interrupt() {
        // Mark this turn as manually interrupted so the stream-end handler
        // suppresses the task-completion notification sound.
        String provider;
        String channelId;
        Object turnOwner;
        String runtimeSessionEpoch;
        String sessionId;
        SessionExecutionState.Turn executionTurn;
        synchronized (state.getMessageStateLock()) {
            manuallyInterrupted = true;
            codexStopRevision++;
            provider = state.getProvider();
            channelId = state.getChannelId();
            turnOwner = state.getTurnOwner();
            runtimeSessionEpoch = state.getRuntimeSessionEpoch();
            sessionId = state.getSessionId();
            executionTurn = state.executionTurnForOwner(turnOwner);
            if (sendService.cancelPendingSend(turnOwner)) {
                // No provider request was launched. This turn can be settled locally.
                state.getExecutionState().finish(executionTurn, SessionExecutionState.Outcome.CANCELLED);
                state.setBusy(false);
                state.setLoading(false);
                state.setError(null);
                callbackFacade.notifyStateChange(false, false, null);
                return CompletableFuture.completedFuture(null);
            }
            if (channelId == null) {
                state.getExecutionState().activity(executionTurn, SessionExecutionState.Phase.UNKNOWN);
                return CompletableFuture.completedFuture(null);
            }
            state.getExecutionState().activity(executionTurn, SessionExecutionState.Phase.STOPPING);
        }

        return CompletableFuture.runAsync(() -> {
            // The worker can start after a successor has reused the same channel and runtime.
            // Release the lock before the provider waits for a control acknowledgement.
            synchronized (state.getMessageStateLock()) {
                if (!ownsInterruptTarget(provider, channelId, turnOwner, runtimeSessionEpoch)) {
                    return;
                }
            }
            try {
                this.providerRouter.interruptChannel(provider, channelId, sessionId, runtimeSessionEpoch);
                synchronized (this.state.getMessageStateLock()) {
                    if (!ownsInterruptTarget(provider, channelId, turnOwner, runtimeSessionEpoch)) {
                        return;
                    }
                    this.state.setError(null);
                    // The control acknowledgement alone does not prove the provider stopped.
                    state.getExecutionState().activity(executionTurn, SessionExecutionState.Phase.UNKNOWN);
                    this.state.setBusy(false);
                    this.state.setLoading(false);

                    // The frontend already ends the stream on interrupt. Replaying stream-end
                    // here could restore a cached message snapshot after clearMessages.
                    this.callbackFacade.notifyStateChange(this.state.isBusy(), this.state.isLoading(), this.state.getError());
                }
            } catch (Exception e) {
                synchronized (this.state.getMessageStateLock()) {
                    if (ownsInterruptTarget(provider, channelId, turnOwner, runtimeSessionEpoch)) {
                        state.getExecutionState().stopFailed(executionTurn);
                        this.state.setError(e.getMessage());
                        this.state.setLoading(false);
                        this.callbackFacade.notifyStateChange(this.state.isBusy(), this.state.isLoading(), this.state.getError());
                    }
                }
                throw new CompletionException(e);
            }
        }, "codex".equals(provider) ? CodexSDKBridge.codexControlExecutor()
                : "claude".equals(provider) ? ClaudeSDKBridge.claudeExecutor()
                : java.util.concurrent.ForkJoinPool.commonPool());
    }

    private boolean ownsInterruptTarget(String provider, String channelId, Object turnOwner, String runtimeSessionEpoch) {
        return state.isCurrentTurn(turnOwner)
                && Objects.equals(provider, state.getProvider())
                && Objects.equals(channelId, state.getChannelId())
                && Objects.equals(runtimeSessionEpoch, state.getRuntimeSessionEpoch());
    }

    /**
     * Restart the Claude agent.
     */
    public CompletableFuture<Void> restart() {
        return interrupt().thenCompose(v -> {
            state.setChannelId(null);
            state.setBusy(false);
            callbackFacade.notifyStateChange(state.isBusy(), state.isLoading(), state.getError());
            return launchClaude().thenApply(chId -> null);
        });
    }

    /**
     * Load message history from the server.
     */
    public CompletableFuture<Void> loadFromServer() {
        return messageOrchestrator.loadFromServer();
    }

    /** Load history with cancellation support for automatic startup restoration. */
    public CompletableFuture<Void> loadFromServer(
            SessionMessageOrchestrator.HistoryLoadCancellation cancellation) {
        return messageOrchestrator.loadFromServer(cancellation);
    }

    /** Number of history loads whose transcript replaced this session's messages. */
    public long getCommittedHistoryLoadCount() {
        return messageOrchestrator.getCommittedHistoryLoadCount();
    }

    /**
     * Represents a file attachment (e.g., image).
     */
    public static class Attachment {
        public String fileName;
        public String mediaType;
        public String data; // Base64 encoded data

        public Attachment(String fileName, String mediaType, String data) {
            this.fileName = fileName;
            this.mediaType = mediaType;
            this.data = data;
        }
    }

    /**
     * Get the permission manager.
     */
    public PermissionManager getPermissionManager() {
        return permissionManager;
    }

    /**
     * Set the permission mode.
     * Maps frontend permission mode strings to PermissionManager enum values.
     */
    public void setPermissionMode(String mode) {
        String normalizedMode = mode != null ? mode.trim() : null;
        if ("autoEdit".equals(normalizedMode)) {
            normalizedMode = "acceptEdits";
        }
        state.setPermissionMode(normalizedMode);

        // Sync PermissionManager mode with frontend mode:
        // - "default" -> DEFAULT (ask every time)
        // - "auto" -> DEFAULT (the provider reviewer decides first; residual requests still ask)
        // - "acceptEdits" (legacy "autoEdit") -> ACCEPT_EDITS (agent mode, auto-accept file edits)
        // - "bypassPermissions" -> ALLOW_ALL (full auto, bypass all permission checks)
        // - "plan" -> DENY_ALL (plan mode, read-only tool policy)
        PermissionManager.PermissionMode pmMode;
        if ("bypassPermissions".equals(normalizedMode)) {
            pmMode = PermissionManager.PermissionMode.ALLOW_ALL;
            LOG.info("Permission mode set to ALLOW_ALL for mode: " + normalizedMode);
        } else if ("acceptEdits".equals(normalizedMode)) {
            pmMode = PermissionManager.PermissionMode.ACCEPT_EDITS;
            LOG.info("Permission mode set to ACCEPT_EDITS for mode: " + normalizedMode);
        } else if ("plan".equals(normalizedMode)) {
            pmMode = PermissionManager.PermissionMode.DENY_ALL;
            LOG.info("Permission mode set to DENY_ALL for mode: " + normalizedMode);
        } else {
            // Default asks directly; native auto reaches Java only when the provider reviewer escalates.
            pmMode = PermissionManager.PermissionMode.DEFAULT;
            LOG.info("Permission mode set to DEFAULT for mode: " + normalizedMode);
        }

        permissionManager.setPermissionMode(pmMode);
    }

    /**
     * Get the permission mode.
     */
    public String getPermissionMode() {
        return state.getPermissionMode();
    }

    /**
     * Set the model.
     */
    public void setModel(String model) {
        state.setModel(model);
        LOG.info("Model updated to: " + model);
    }

    /**
     * Set the model exactly as given (no retired-id migration). For explicit
     * user selections; see {@link SessionState#setModelVerbatim(String)}.
     */
    public void setModelVerbatim(String model) {
        state.setModelVerbatim(model);
        LOG.info("Model updated (verbatim) to: " + model);
    }

    /**
     * Get the model.
     */
    public String getModel() {
        return state.getModel();
    }

    /**
     * Returns the start time of the latest submitted turn, or {@code 0} when
     * no turn has been submitted yet.
     */
    public long getLastTurnStartedAtMillis() {
        return lastTurnStartedAtMillis;
    }

    /**
     * Set the AI provider.
     */
    public void setProvider(String provider) {
        state.setProvider(provider);
        LOG.info("Provider updated to: " + provider);
    }

    /**
     * Get the AI provider.
     */
    public String getProvider() {
        return state.getProvider();
    }

    /**
     * Get the current runtime session epoch.
     */
    public String getRuntimeSessionEpoch() {
        return state.getRuntimeSessionEpoch();
    }

    /**
     * Inject a queued message into the live turn of this session.
     *
     * <p>Only providers with a live steer bridge can accept this request;
     * unsupported providers are refused before a dispatch so the webview row
     * can return to the queue. The session id and epoch are
     * read here, under the bound state, rather than passed in by the handler.
     *
     * @param steerId     webview attempt id, echoed back unchanged
     * @param text        user text, references resolved by this session
     * @param attachments optional attachments
     * @return completion of the dispatch attempt
     */
    public CompletableFuture<Void> steer(
            String steerId,
            String text,
            List<Attachment> attachments
    ) {
        return steer(steerId, text, attachments, null, null, null);
    }

    /**
     * Inject a queued message into the live turn of this session, using the
     * identity the webview captured when it steered.
     *
     * <p>The payload identity is preferred over the current bound state: between
     * the webview's click and this dispatch the session id can be rewritten (a
     * launch backfill, a history transition) or the epoch can roll over, and the
     * daemon's {@code idsMatch} check is what refuses a steer aimed at a turn
     * that has already ended. Restamping with the current identity would make
     * that check pass against the wrong turn.
     *
     * @param steerId             webview attempt id, echoed back unchanged
     * @param text                user text, references resolved by this session
     * @param attachments         optional attachments
     * @param payloadSessionId    session id captured by the webview, or null
     * @param payloadEpoch        runtime epoch captured by the webview, or null
     * @return completion of the dispatch attempt
     */
    public CompletableFuture<Void> steer(
            String steerId,
            String text,
            List<Attachment> attachments,
            String payloadSessionId,
            String payloadEpoch
    ) {
        return steer(steerId, text, attachments, null, payloadSessionId, payloadEpoch);
    }

    /**
     * Inject a queued message into the live turn of this session, using the
     * identity the webview captured when it steered.
     *
     * <p>Same as {@link #steer(String, String, List, String, String)} but the
     * selected file references are injected into the message text before the
     * dispatch, matching the normal Codex send path (the CLI must see the
     * referenced file as part of the steered prompt, never only the raw text).
     *
     * @param steerId             webview attempt id, echoed back unchanged
     * @param text                user text, references resolved by this session
     * @param attachments         optional attachments
     * @param fileTagPaths        selected file references, or null
     * @param payloadSessionId    session id captured by the webview, or null
     * @param payloadEpoch        runtime epoch captured by the webview, or null
     * @return completion of the dispatch attempt
     */
    public CompletableFuture<Void> steer(
            String steerId,
            String text,
            List<Attachment> attachments,
            List<String> fileTagPaths,
            String payloadSessionId,
            String payloadEpoch
    ) {
        return steer(steerId, text, attachments, fileTagPaths, payloadSessionId, payloadEpoch, null, null);
    }

    /**
     * Inject a queued message into the live turn of this session, aiming it at
     * the native turn identity the webview recorded when the steer was clicked.
     *
     * @param threadId native thread captured at click time, or null
     * @param turnId   native turn captured at click time, or null
     * @return completion of the dispatch attempt
     */
    public CompletableFuture<Void> steer(
            String steerId,
            String text,
            List<Attachment> attachments,
            List<String> fileTagPaths,
            String payloadSessionId,
            String payloadEpoch,
            String threadId,
            String turnId
    ) {
        return steer(steerId, text, attachments, fileTagPaths, payloadSessionId, payloadEpoch,
                threadId, turnId, null);
    }

    /**
     * Inject a steer carrying the selected Codex skill identities.
     *
     * @param skills Codex skill identity entries ({@code {name, path}}), or null
     */
    public CompletableFuture<Void> steer(
            String steerId,
            String text,
            List<Attachment> attachments,
            List<String> fileTagPaths,
            String payloadSessionId,
            String payloadEpoch,
            String threadId,
            String turnId,
            com.google.gson.JsonArray skills
    ) {
        String provider = state.getProvider();
        if (!"claude".equals(provider) && !"codex".equals(provider) && !"pi".equals(provider)) {
            JsonObject receipt = new JsonObject();
            receipt.addProperty("steerId", steerId != null ? steerId : "");
            receipt.addProperty("sessionId", state.getSessionId() != null ? state.getSessionId() : "");
            receipt.addProperty("status", SteerReceiptMapper.REJECTED);
            receipt.addProperty("reason", "unsupported_provider");
            callbackFacade.notifySteerReceipt(receipt);
            return CompletableFuture.completedFuture(null);
        }
        if ("codex".equals(provider) && (payloadSessionId == null || !payloadSessionId.equals(state.getSessionId())
                || !payloadSessionId.equals(threadId) || turnId == null || turnId.isBlank()
                || payloadEpoch == null || payloadEpoch.isBlank())) {
            JsonObject receipt = new JsonObject();
            receipt.addProperty("sessionId", payloadSessionId);
            receipt.addProperty("threadId", threadId);
            receipt.addProperty("turnId", turnId);
            receipt.addProperty("runtimeSessionEpoch", payloadEpoch);
            receipt.addProperty("steerId", steerId);
            receipt.addProperty("status", SteerReceiptMapper.REJECTED);
            receipt.addProperty("reason", "no_active_turn");
            callbackFacade.notifySteerReceipt(receipt);
            return CompletableFuture.completedFuture(null);
        }
        if ("pi".equals(provider) && (turnId == null || turnId.isBlank()
                || payloadSessionId == null || payloadSessionId.isBlank()
                || !payloadSessionId.equals(state.getSessionId())
                || payloadEpoch == null || payloadEpoch.isBlank())) {
            JsonObject receipt = new JsonObject();
            receipt.addProperty("sessionId", payloadSessionId);
            receipt.addProperty("runtimeSessionEpoch", payloadEpoch);
            receipt.addProperty("turnId", turnId);
            receipt.addProperty("steerId", steerId);
            receipt.addProperty("status", SteerReceiptMapper.REJECTED);
            receipt.addProperty("reason", "no_active_turn");
            callbackFacade.notifySteerReceipt(receipt);
            return CompletableFuture.completedFuture(null);
        }
        String sessionId = payloadSessionId != null && !payloadSessionId.isBlank()
                ? payloadSessionId : state.getSessionId();
        String runtimeSessionEpoch = payloadEpoch != null && !payloadEpoch.isBlank()
                ? payloadEpoch : state.getRuntimeSessionEpoch();
        String resolvedText = contextService.resolveReferences(text);
        String steeredText = withFileTagContext(resolvedText, fileTagPaths);
        return steerService.steer(
                provider,
                sessionId,
                runtimeSessionEpoch,
                steerId,
                steeredText,
                attachments,
                threadId,
                turnId,
                skills);
    }

    /**
     * Append the selected file references as an explicit context block, using
     * the same WSL-normalized path conversion as a normal Codex send so the
     * daemon can open the referenced files.
     */
    private String withFileTagContext(String text, List<String> fileTagPaths) {
        if (fileTagPaths == null || fileTagPaths.isEmpty()) {
            return text;
        }
        StringBuilder appended = new StringBuilder(text != null ? text : "");
        for (String path : fileTagPaths) {
            if (path == null || path.isBlank()) {
                continue;
            }
            String nodePath = path.startsWith("terminal://") ? path
                    : (codexSDKBridge != null ? codexSDKBridge.normalizePathForNode(path) : path);
            appended.append("\n\n## Referenced File\n\n")
                    .append("The user referenced `").append(nodePath).append("`; read it to answer.\n");
        }
        return appended.toString();
    }

    /**
     * Publish a steer receipt on this session's callback chain.
     *
     * <p>Used for host-side rejections that never reach the dispatcher, so the
     * receipt still travels the bound session's path instead of writing to the
     * webview directly from a handler.
     *
     * @param receipt {steerId, sessionId, status, reason?}
     */
    public void publishSteerReceipt(JsonObject receipt) {
        if (receipt == null) {
            return;
        }
        if (!receipt.has("sessionId")) {
            receipt.addProperty("sessionId", state.getSessionId() != null ? state.getSessionId() : "");
        }
        callbackFacade.notifySteerReceipt(receipt);
    }

    /**
     * Probe the live runtime's steer capability and publish the answer on this
     * session's callback chain.
     *
     * <p>This is the only source of the webview's {@code capabilities.steer}
     * (design §2.1): nothing is cached here, and a probe with no live runtime
     * reports {@code steer:false} rather than advertising a capability that
     * would then be rejected.
     *
     * @return completion of the probe
     */
    public CompletableFuture<Void> requestSteerCapabilities() {
        return requestSteerCapabilities("");
    }

    public CompletableFuture<Void> requestSteerCapabilities(String requestId) {
        String sessionId = state.getSessionId();
        String provider = state.getProvider();
        if (!"claude".equals(provider) && !"codex".equals(provider) && !"pi".equals(provider)) {
            publishSteerCapabilities(sessionId, provider, requestId, false, null);
            return CompletableFuture.completedFuture(null);
        }
        CompletableFuture<JsonObject> probe;
        if ("claude".equals(provider)) {
            probe = claudeSDKBridge != null
                    ? claudeSDKBridge.getCapabilities(sessionId)
                    : CompletableFuture.completedFuture(null);
        } else if ("codex".equals(provider)) {
            probe = codexSDKBridge != null
                    ? codexSDKBridge.getCapabilities(sessionId)
                    : CompletableFuture.completedFuture(null);
        } else {
            probe = piCliBridge != null
                    ? piCliBridge.getCapabilities(sessionId)
                    : CompletableFuture.completedFuture(null);
        }
        return probe.handle((caps, error) -> {
            if (!Objects.equals(sessionId, state.getSessionId()) || !Objects.equals(provider, state.getProvider())) {
                return null;
            }
            boolean steer = error == null && "true".equals(primitiveField(caps, "steer"));
            publishSteerCapabilities(sessionId, provider, requestId, steer, caps);
            return null;
        });
    }

    private static String primitiveField(JsonObject object, String name) {
        if (object == null || !object.has(name) || object.get(name).isJsonNull()
                || !object.get(name).isJsonPrimitive()) {
            return null;
        }
        return object.get(name).getAsString();
    }

    private void publishSteerCapabilities(String sessionId, String provider, String requestId,
                                          boolean steer, JsonObject caps) {
        JsonObject capabilities = new JsonObject();
        capabilities.addProperty("sessionId", sessionId != null ? sessionId : "");
        capabilities.addProperty("provider", provider);
        capabilities.addProperty("requestId", requestId);
        capabilities.addProperty("steer", steer);
        for (String field : List.of("threadId", "turnId", "runtimeSessionEpoch")) {
            String value = primitiveField(caps, field);
            if (value != null && !value.isBlank()) {
                capabilities.addProperty(field, value);
            }
        }
        callbackFacade.notifySteerCapabilities(capabilities);
    }

    /**
     * Release the in-flight record for an attempt the daemon settled.
     *
     * <p>Authoritative receipts (folded / undelivered / rejected) reach the
     * webview through the daemon event path, not this class; this hook lets
     * that path also retire the host-side record so it does not outlive the
     * attempt.
     *
     * @param steerId the attempt id named by the terminal receipt
     */
    public void onSteerTerminalReceipt(String steerId) {
        steerService.onTerminalReceipt(steerId);
    }

    public boolean settlePiSteer(JsonObject receipt) {
        return steerService.settlePiSteer(receipt);
    }

    public boolean settleCodexSteer(JsonObject receipt) {
        return steerService.settleCodexSteer(receipt);
    }

    /**
     * Rotate the runtime session epoch.
     */
    public String rotateRuntimeSessionEpoch() {
        steerService.onSessionReplaced(null);
        String epoch = state.rotateRuntimeSessionEpoch();
        LOG.info("[Lifecycle] Rotated runtime session epoch to: " + epoch);
        return epoch;
    }

    /**
     * Set the reasoning effort level.
     */
    public void setReasoningEffort(String effort) {
        state.setReasoningEffort(effort);
        LOG.info("Reasoning effort updated to: " + effort);
    }

    /**
     * Get the reasoning effort level.
     */
    public String getReasoningEffort() {
        return state.getReasoningEffort();
    }

    public boolean isClaudeUltracode() {
        return state.isClaudeUltracode();
    }

    public void setClaudeUltracode(boolean enabled) {
        state.setClaudeUltracode(enabled);
    }

    public Boolean getGeminiSandbox() {
        return state.getGeminiSandbox();
    }

    public void setGeminiSandbox(Boolean enabled) {
        state.setGeminiSandbox(enabled);
    }

    public MarkerCliBridge getCliBridge(String provider) {
        if (provider == null || providerRouter == null) {
            return null;
        }
        return providerRouter.getCliBridges().get(provider);
    }

    /**
     * Set the Codex service tier. Null means use Codex defaults; "fast" matches Codex CLI /fast.
     */
    public void setCodexServiceTier(String serviceTier) {
        state.setCodexServiceTier(serviceTier);
        LOG.info("Codex service tier updated to: " + (serviceTier != null ? serviceTier : "standard"));
    }

    /**
     * Get the Codex service tier.
     */
    public String getCodexServiceTier() {
        return state.getCodexServiceTier();
    }

    /**
     * Get the list of available slash commands.
     */
    public List<String> getSlashCommands() {
        return state.getSlashCommands();
    }


    /**
     * Create a permission request (called by the SDK).
     */
    public PermissionRequest createPermissionRequest(String toolName, Map<String, Object> inputs, JsonObject suggestions, Project project) {
        return permissionManager.createRequest(state.getChannelId(), toolName, inputs, suggestions, project);
    }

    /**
     * Handle a permission decision.
     */
    public void handlePermissionDecision(String channelId, boolean allow, boolean remember, String rejectMessage) {
        permissionManager.handlePermissionDecision(channelId, allow, remember, rejectMessage);
    }

    /**
     * Handle an "always allow" permission decision.
     */
    public void handlePermissionDecisionAlways(String channelId, boolean allow) {
        permissionManager.handlePermissionDecisionAlways(channelId, allow);
    }
}
