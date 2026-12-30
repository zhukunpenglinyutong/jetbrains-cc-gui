package com.github.claudecodegui.provider.codex;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.history.HistoryMessageInjector;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.provider.common.BaseSDKBridge;
import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.provider.common.SessionHistoryNotFoundException;
import com.github.claudecodegui.session.SteerReceiptMapper;
import com.github.claudecodegui.settings.ConfigPathManager;
import com.github.claudecodegui.util.WslPathUtil;

import java.nio.charset.StandardCharsets;
import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;
import java.util.Map;
import java.util.Set;
import java.nio.file.Path;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.function.Supplier;

/**
 * Codex app-server bridge behind the existing provider facade.
 * Keeps the shared Java provider contract while delegating native thread/turn
 * communication to the long-running Node daemon.
 */
public class CodexSDKBridge extends BaseSDKBridge {
    private java.util.function.Supplier<String> sessionSupplierResolver = () -> null;

    public void setSessionSupplierResolver(java.util.function.Supplier<String> resolver) {
        this.sessionSupplierResolver = resolver;
    }

    public boolean hasSessionSupplier() {
        return sessionSupplierResolver.get() != null;
    }

    private static final String IMAGE_STORAGE_DIR_NAME = "codex-images";
    private final CodexHistoryReader historyReader;
    private final boolean nativeHistoryEnabled;
    private final Path imageStorageDir;
    private CodemossSettingsService settingsService;
    private volatile CodemossSettingsService testSettingsOverride;
    private volatile Path testImageStorageOverride;
    private final CodexDaemonCoordinator daemonCoordinator;
    private final CodexAppServerRequestExecutor appServerRequestExecutor;
    private final Map<String, String> runtimeSessionEpochs = new ConcurrentHashMap<>();
    private final Map<String, RuntimeGenerationScope> runtimeGenerations = new ConcurrentHashMap<>();
    private final Map<String, MessageCallback> activeCallbacks = new ConcurrentHashMap<>();
    private final Map<String, MessageCallback> callbackSubscriptions = new ConcurrentHashMap<>();
    private final String bridgeOwnerId = UUID.randomUUID().toString();
    private final String ownerScope;
    private final CodexInteractionRegistry interactionRegistry = new CodexInteractionRegistry();
    private final Set<String> answeringInteractions = ConcurrentHashMap.newKeySet();
    private final java.util.List<DaemonBridge.DaemonEventListener> steerEventListeners =
            new java.util.concurrent.CopyOnWriteArrayList<>();
    private volatile java.util.function.Supplier<String> steerSessionIdResolver = () -> null;
    private volatile java.util.function.Supplier<String> steerChannelIdResolver = () -> null;
    private volatile java.util.function.Supplier<String> steerEpochResolver = () -> null;

    public void setSteerSessionIdResolver(java.util.function.Supplier<String> resolver) {
        this.steerSessionIdResolver = resolver != null ? resolver : () -> null;
    }

    public void setSteerChannelIdResolver(java.util.function.Supplier<String> resolver) {
        this.steerChannelIdResolver = resolver != null ? resolver : () -> null;
    }

    public void setSteerEpochResolver(java.util.function.Supplier<String> resolver) {
        this.steerEpochResolver = resolver != null ? resolver : () -> null;
    }

    /** Executor for blocking daemon round-trips; never the common pool, never the UI thread. */
    public static java.util.concurrent.Executor codexControlExecutor() {
        return CodexAppServerRequestExecutor.turnWaitExecutor();
    }

    /** Creates the production Codex provider facade. */
    public CodexSDKBridge() {
        super(CodexSDKBridge.class);
        this.settingsService = new CodemossSettingsService();
        // Test-only override so a steer/capability test can simulate a
        // re-authorization without touching the real account configuration.
        this.testSettingsOverride = null;
        this.ownerScope = resolveOwnerScope();
        this.historyReader = new CodexHistoryReader();
        this.nativeHistoryEnabled = true;
        this.imageStorageDir = new ConfigPathManager().getConfigDir().resolve(IMAGE_STORAGE_DIR_NAME);
        this.daemonCoordinator = new CodexDaemonCoordinator(
                LOG, nodeDetector, getDirectoryResolver(), envConfigurator);
        this.appServerRequestExecutor = new CodexAppServerRequestExecutor(LOG, null);
        this.daemonCoordinator.addDaemonEventListener(this::handleCodexDaemonEvent);
    }

    CodexSDKBridge(Path sessionsDir) {
        this(sessionsDir, sessionsDir.resolve(IMAGE_STORAGE_DIR_NAME));
    }

    CodexSDKBridge(Path sessionsDir, Path imageStorageDir) {
        super(CodexSDKBridge.class);
        this.settingsService = new CodemossSettingsService();
        this.testSettingsOverride = null;
        this.ownerScope = resolveOwnerScope();
        this.historyReader = new CodexHistoryReader(sessionsDir, gson);
        this.nativeHistoryEnabled = false;
        this.imageStorageDir = imageStorageDir;
        this.daemonCoordinator = new CodexDaemonCoordinator(
                LOG, nodeDetector, getDirectoryResolver(), envConfigurator);
        this.appServerRequestExecutor = new CodexAppServerRequestExecutor(LOG, null);
        this.daemonCoordinator.addDaemonEventListener(this::handleCodexDaemonEvent);
    }

    /** Assembles native provider integration tests without touching real account configuration. */
    CodexSDKBridge(Path sessionsDir, CodemossSettingsService settingsService,
                   Supplier<DaemonBridge> daemonFactory, String ownerScope) {
        super(CodexSDKBridge.class);
        this.settingsService = settingsService;
        this.testSettingsOverride = null;
        this.ownerScope = ownerScope;
        this.historyReader = new CodexHistoryReader(sessionsDir, this.gson);
        this.nativeHistoryEnabled = true;
        this.imageStorageDir = sessionsDir.resolve(IMAGE_STORAGE_DIR_NAME);
        this.daemonCoordinator = new CodexDaemonCoordinator(LOG, daemonFactory);
        this.appServerRequestExecutor = new CodexAppServerRequestExecutor(LOG, null);
        this.daemonCoordinator.addDaemonEventListener(this::handleCodexDaemonEvent);
    }

    /** Register a window-level listener for authoritative Codex steer receipts. */
    public void addSteerEventListener(DaemonBridge.DaemonEventListener listener) {
        if (listener != null && !steerEventListeners.contains(listener)) {
            steerEventListeners.add(listener);
        }
    }

    public void removeSteerEventListener(DaemonBridge.DaemonEventListener listener) {
        if (listener != null) {
            steerEventListeners.remove(listener);
        }
    }

    void handleCodexDaemonEvent(String event, JsonObject data) {
        if (!"codex_event".equals(event) || data == null) {
            return;
        }
        String kind = data.has("kind") && !data.get("kind").isJsonNull()
                ? data.get("kind").getAsString() : "codex_event";
        String channelId = data.has("channelId") && !data.get("channelId").isJsonNull()
                ? data.get("channelId").getAsString() : null;
        if (channelId == null) {
            return;
        }
        MessageCallback callback = this.activeCallbacks.get(channelId);
        if (callback == null) {
            callback = this.callbackSubscriptions.get(channelId);
        }
        if (callback == null) {
            return;
        }
        String eventEpoch = data.has("sessionEpoch") && !data.get("sessionEpoch").isJsonNull()
                ? data.get("sessionEpoch").getAsString() : null;
        String expectedEpoch = this.runtimeSessionEpochs.get(channelId);
        if (expectedEpoch != null && eventEpoch != null && !expectedEpoch.equals(eventEpoch)) {
            LOG.debug("[Codex] Dropping stale event for channel=" + channelId);
            return;
        }
        String runtimeGeneration = data.has("runtimeGeneration")
                && !data.get("runtimeGeneration").isJsonNull()
                ? data.get("runtimeGeneration").getAsString() : null;
        if ("steerResult".equals(kind)) {
            if (runtimeGeneration == null || expectedEpoch == null || !expectedEpoch.equals(eventEpoch)
                    || !channelId.equals(steerChannelIdResolver.get())
                    || !new RuntimeGenerationScope(daemonCoordinator.getGenerationCount(),
                            daemonCoordinator.getCurrentDaemonProcessGeneration(), runtimeGeneration)
                            .equals(runtimeGenerations.get(channelId))) {
                return;
            }
            String sessionId = primitiveString(data, "sessionId");
            if (sessionId.isBlank() || !sessionId.equals(steerSessionIdResolver.get())
                    || !sessionId.equals(primitiveString(data, "threadId"))
                    || primitiveString(data, "turnId").isBlank() || !data.has("payload")
                    || !data.get("payload").isJsonObject()) {
                return;
            }
            JsonObject receipt = data.getAsJsonObject("payload").deepCopy();
            if (primitiveString(receipt, "steerId").isBlank()) {
                return;
            }
            receipt.addProperty("runtimeSessionEpoch", eventEpoch);
            receipt.addProperty("sessionId", sessionId);
            receipt.addProperty("threadId", sessionId);
            receipt.add("turnId", data.get("turnId"));
            publishSteerResult(receipt);
            return;
        }
        if (runtimeGeneration != null) {
            RuntimeGenerationScope current = new RuntimeGenerationScope(
                    this.daemonCoordinator.getGenerationCount(),
                    this.daemonCoordinator.getCurrentDaemonProcessGeneration(),
                    runtimeGeneration);
            RuntimeGenerationScope previous = this.runtimeGenerations.get(channelId);
            if (previous != null && isStaleRuntimeEvent(previous, current)) {
                return;
            }
            if (previous != null && !previous.equals(current)) {
                this.closeRuntimeInteractions(channelId, callback, data);
            }
            this.runtimeGenerations.put(channelId, current);
        }
        JsonObject eventPayload = data.has("payload") && data.get("payload").isJsonObject()
                ? data.getAsJsonObject("payload") : new JsonObject();
        if ("runtimeReset".equals(kind) || ("runtimeStateChanged".equals(kind)
                && "failed".equals(nativeString(eventPayload, "state")))) {
            this.closeRuntimeInteractions(channelId, callback, data);
        }
        if ("threadStarted".equals(kind) || "threadResumed".equals(kind) || "threadRelationVerified".equals(kind)) {
            String threadId = data.has("threadId") && !data.get("threadId").isJsonNull()
                    ? data.get("threadId").getAsString() : "";
            if (!threadId.isEmpty()) {
                String rootThreadId = data.has("rootThreadId") && !data.get("rootThreadId").isJsonNull()
                        ? data.get("rootThreadId").getAsString() : threadId;
                CodexThreadOwnerRegistry.ClaimResult claim = CodexThreadOwnerRegistry.claimRelation(
                        this.ownerScope, rootThreadId, threadId, this.bridgeOwnerId);
                if (!claim.acquired()) {
                    LOG.warn("[Codex] Thread is owned by another chat window: " + threadId);
                    callback.onMessage("status",
                            ClaudeCodeGuiBundle.message("error.codexThreadOwnedByAnotherWindow"));
                    return;
                }
                if (threadId.equals(rootThreadId)) {
                    callback.onMessage("session_id", threadId);
                }
            }
        } else if ("interactionResolved".equals(kind)) {
            JsonObject payload = data.has("payload") && data.get("payload").isJsonObject()
                    ? data.getAsJsonObject("payload") : new JsonObject();
            JsonElement rpcId = payload.has("rpcId") ? payload.get("rpcId") : payload.get("requestId");
            CodexInteractionRegistry.Entry entry = this.interactionRegistry.get(
                    rpcId, channelId, eventEpoch, runtimeGeneration);
            if (entry != null) {
                JsonObject routed = data.deepCopy();
                routed.addProperty("interactionKey", entry.interactionKey());
                routed.addProperty("dialogToken", this.interactionRegistry.pageToken(entry.interactionKey()));
                routed.addProperty("deliverySequence", entry.deliverySequence());
                routed.addProperty("resolved", true);
                JsonObject resolvedPayload = payload.deepCopy();
                resolvedPayload.addProperty("method", entry.method());
                routed.add("payload", resolvedPayload);
                this.interactionRegistry.resolve(entry.interactionKey());
                data = routed;
            }
        } else if ("interactionRequested".equals(kind)) {
            JsonObject payload = data.has("payload") && data.get("payload").isJsonObject()
                    ? data.getAsJsonObject("payload") : new JsonObject();
            JsonElement rpcId = payload.get("rpcId");
            JsonObject params = payload.has("params") && payload.get("params").isJsonObject()
                    ? payload.getAsJsonObject("params") : new JsonObject();
            long deadlineAt = params.has("deadlineAt") && params.get("deadlineAt").isJsonPrimitive()
                    ? params.get("deadlineAt").getAsLong() : 0L;
            CodexInteractionRegistry.Entry entry = this.interactionRegistry.register(
                    rpcId,
                    payload.has("method") ? payload.get("method").getAsString() : "",
                    channelId,
                    nativeString(data, "sessionEpoch"),
                    nativeString(data, "runtimeGeneration"),
                    nativeString(data, "rootThreadId"),
                    nativeString(data, "threadId"),
                    nativeString(data, "turnId"),
                    nativeString(data, "itemId"),
                    params,
                    deadlineAt);
            JsonObject routed = data.deepCopy();
            CodexInteractionRegistry.PageToken pageToken =
                    this.interactionRegistry.currentPageToken(entry.interactionKey());
            routed.addProperty("interactionKey", entry.interactionKey());
            routed.addProperty("dialogToken", pageToken == null ? "" : pageToken.token());
            if (pageToken != null) {
                routed.addProperty("dialogTokenVersion", pageToken.version());
            }
            routed.addProperty("deliverySequence", entry.deliverySequence());
            routed.addProperty("resolved", false);
            data = routed;
        }
        callback.onMessage("codex_runtime_event", data.toString());
    }

    private void closeRuntimeInteractions(String channelId, MessageCallback callback, JsonObject context) {
        for (CodexInteractionRegistry.Entry entry : this.interactionRegistry.snapshot(channelId)) {
            JsonObject closed = context.deepCopy();
            closed.addProperty("kind", "interactionResolved");
            closed.addProperty("interactionKey", entry.interactionKey());
            closed.addProperty("dialogToken", this.interactionRegistry.pageToken(entry.interactionKey()));
            closed.addProperty("deliverySequence", entry.deliverySequence());
            closed.addProperty("resolved", true);
            JsonObject payload = new JsonObject();
            payload.addProperty("method", entry.method());
            closed.add("payload", payload);
            this.interactionRegistry.resolve(entry.interactionKey());
            callback.onMessage("codex_runtime_event", closed.toString());
        }
    }

    /**
     * Replay unresolved native interactions to the active session callback.
     *
     * @param channelId chat host identifier
     */
    public void replayPendingCodexInteractions(String channelId) {
        MessageCallback callback = this.activeCallbacks.get(channelId);
        if (callback == null) {
            callback = this.callbackSubscriptions.get(channelId);
        }
        if (callback == null) {
            return;
        }
        for (CodexInteractionRegistry.Entry entry : this.interactionRegistry.snapshot(channelId)) {
            JsonObject replay = new JsonObject();
            replay.addProperty("type", "daemon");
            replay.addProperty("event", "codex_event");
            replay.addProperty("provider", "codex");
            replay.addProperty("channelId", entry.channelId());
            replay.addProperty("sessionEpoch", entry.sessionEpoch());
            replay.addProperty("runtimeGeneration", entry.runtimeGeneration());
            replay.addProperty("rootThreadId", entry.rootThreadId());
            replay.addProperty("threadId", entry.threadId());
            replay.addProperty("turnId", entry.turnId());
            replay.addProperty("itemId", entry.itemId());
            replay.addProperty("kind", "interactionRequested");
            JsonObject payload = new JsonObject();
            payload.addProperty("method", entry.method());
            payload.add("params", entry.params().deepCopy());
            payload.add("rpcId", entry.rpcId() == null ? new JsonObject() : entry.rpcId().deepCopy());
            replay.add("payload", payload);
            CodexInteractionRegistry.PageToken pageToken =
                    this.interactionRegistry.issuePageTokenWithVersion(entry.interactionKey());
            if (pageToken == null) {
                continue;
            }
            replay.addProperty("interactionKey", entry.interactionKey());
            replay.addProperty("dialogToken", pageToken.token());
            replay.addProperty("dialogTokenVersion", pageToken.version());
            replay.addProperty("deliverySequence", entry.deliverySequence());
            replay.addProperty("resolved", false);
            callback.onMessage("codex_runtime_event", replay.toString());
        }
    }

    /**
     * Refresh page-owned tokens and replay unresolved native interactions.
     *
     * @param channelId chat host identifier
     * @param pageGeneration frontend page generation used for diagnostics
     */
    public void refreshCodexInteractionPage(String channelId, long pageGeneration) {
        replayPendingCodexInteractions(channelId);
    }

    /** Return the current page token and monotonic version for a pending interaction, or null if retired. */
    public CodexInteractionRegistry.PageToken currentCodexInteractionPageToken(String interactionKey) {
        return this.interactionRegistry.currentPageToken(interactionKey);
    }

    /** Select the pending file review by its registry sequence, independent of the page payload. */
    public long pendingFileReviewSequence(String interactionKey) {
        CodexInteractionRegistry.Entry entry = interactionRegistry.get(interactionKey);
        return entry != null && "item/fileChange/requestApproval".equals(entry.method())
                ? entry.deliverySequence() : -1L;
    }

    /** Record a page delivery acknowledgement without resolving native work. */
    public boolean acknowledgeCodexInteractionDelivery(
            String interactionKey,
            String dialogToken,
            long deliverySequence,
            String phase
    ) {
        return this.interactionRegistry.acknowledge(
                interactionKey, dialogToken, deliverySequence, phase);
    }

    // ============================================================================
    // Abstract method implementations
    // ============================================================================

    @Override
    protected String getProviderName() {
        return "codex";
    }

    @Override
    protected void configureProviderEnv(Map<String, String> env, String stdinJson) {
        env.put("CODEX_USE_STDIN", "true");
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
        if (line.contains("[DEBUG]")) {
            LOG.debug("[Codex] " + line);
        }

        if (line.startsWith("[MESSAGE_START]")) {
            callback.onMessage("message_start", "");
        } else if (line.startsWith("[STREAM_START]")) {
            callback.onMessage("stream_start", "");
        } else if (line.startsWith("[STREAM_END]")) {
            callback.onMessage("stream_end", "");
        } else if (line.startsWith("[MESSAGE_END]")) {
            callback.onMessage("message_end", "");
        } else if (line.startsWith("[THREAD_ID]")) {
            String receivedThreadId = line.substring("[THREAD_ID]".length()).trim();
            callback.onMessage("session_id", receivedThreadId);
        } else if (line.startsWith("[MESSAGE]")) {
            String jsonStr = line.substring("[MESSAGE]".length()).trim();
            try {
                JsonObject msg = this.gson.fromJson(jsonStr, JsonObject.class);
                if (msg != null) {
                    String msgType = msg.has("type") && !msg.get("type").isJsonNull()
                            ? msg.get("type").getAsString()
                            : "unknown";

                    if ("status".equals(msgType)) {
                        String status = "";
                        if (msg.has("message") && !msg.get("message").isJsonNull()) {
                            JsonElement statusEl = msg.get("message");
                            status = statusEl.isJsonPrimitive() ? statusEl.getAsString() : statusEl.toString();
                        }
                        if (status != null && !status.isEmpty()) {
                            callback.onMessage("status", status);
                        }
                        return;
                    }

                    // event_msg is protocol metadata (for example token_count), not a
                    // conversation message. Route it to the callback without inflating
                    // SDKResult.messageCount.
                    if (!"event_msg".equals(msgType)) {
                        String itemId = nativeString(msg, "codexItemId");
                        int existingIndex = -1;
                        if (itemId != null) {
                            for (int index = 0; index < result.messages.size(); index++) {
                                Object previous = result.messages.get(index);
                                if (previous instanceof JsonObject snapshot
                                        && itemId.equals(nativeString(snapshot, "codexItemId"))) {
                                    existingIndex = index;
                                    break;
                                }
                            }
                        }
                        if (existingIndex < 0) {
                            result.messages.add(msg);
                        } else {
                            result.messages.set(existingIndex, msg);
                        }
                    }

                    if ("assistant".equals(msgType)) {
                        try {
                            if (msg.has("codexSnapshot")) {
                                assistantContent.setLength(0);
                                for (Object previous : result.messages) {
                                    if (previous instanceof JsonObject snapshot
                                            && "assistant".equals(nativeString(snapshot, "type"))) {
                                        assistantContent.append(this.extractAssistantText(snapshot));
                                    }
                                }
                            } else {
                                String extracted = this.extractAssistantText(msg);
                                if (extracted != null && !extracted.isEmpty()) {
                                    assistantContent.append(extracted);
                                }
                            }
                        } catch (Exception ignored) {
                        }
                    }

                    callback.onMessage(msgType, jsonStr);
                }
            } catch (Exception ignored) {
            }
        } else if (line.startsWith("[CONTENT_DELTA]")) {
            String delta = decodeJsonStringPayload(line.substring("[CONTENT_DELTA]".length()));
            assistantContent.append(delta);
            callback.onMessage("content_delta", delta);
        } else if (line.startsWith("[THINKING_DELTA]")) {
            String delta = decodeJsonStringPayload(line.substring("[THINKING_DELTA]".length()));
            callback.onMessage("thinking_delta", delta);
        } else if (line.startsWith("[CONTENT]")) {
            String content = line.substring("[CONTENT]".length()).trim();
            // Avoid duplicate
            if (!assistantContent.toString().contains(content)) {
                assistantContent.append(content);
            }
            callback.onMessage("content", content);
        } else if (line.startsWith("[SEND_ERROR]")) {
            String jsonStr = line.substring("[SEND_ERROR]".length()).trim();
            String errorMessage = jsonStr;
            try {
                JsonObject obj = this.gson.fromJson(jsonStr, JsonObject.class);
                if (obj.has("error")) {
                    errorMessage = obj.get("error").getAsString();
                }
            } catch (Exception ignored) {
            }
            hadSendError.set(true);
            result.success = false;
            result.error = errorMessage;
            callback.onError(errorMessage);
        }
    }

    private String decodeJsonStringPayload(String rawPayload) {
        String jsonStr = rawPayload.startsWith(" ") ? rawPayload.substring(1) : rawPayload;
        try {
            String decoded = this.gson.fromJson(jsonStr, String.class);
            return decoded != null ? decoded : "";
        } catch (Exception e) {
            LOG.warn("[CodexSDKBridge] Failed to decode JSON string payload, falling back to raw: " + e.getMessage());
            return jsonStr;
        }
    }

    // ============================================================================
    // Codex-specific configuration
    // ============================================================================

    // ============================================================================
    // Message sending
    // ============================================================================

    /**
     * Send message to Codex (streaming response).
     *
     * Note: Codex uses threadId instead of sessionId
     * Note: Codex supports images via local_image type (requires file path, not base64)
     * Note: agentPrompt is sent as native developerInstructions and remains separate from user text.
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String threadId,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            String agentPrompt,
            String reasoningEffort,
            String serviceTier,
            MessageCallback callback
    ) {
        return sendMessage(
                channelId, message, threadId, cwd, attachments, permissionMode,
                model, agentPrompt, reasoningEffort, serviceTier, callback, null);
    }

    /**
     * Send a Codex message with the client identity used for native reconciliation.
     *
     * @param channelId chat host identifier
     * @param message user text
     * @param threadId native thread id, or null for a new thread
     * @param cwd effective working directory
     * @param attachments local image attachments
     * @param permissionMode requested native permission mode
     * @param model selected model
     * @param agentPrompt application developer instructions
     * @param reasoningEffort selected reasoning effort
     * @param serviceTier selected service tier
     * @param callback streaming callback
     * @param clientMessageId stable optimistic-message identity
     * @return future completed at the native turn terminal
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String threadId,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            String agentPrompt,
            String reasoningEffort,
            String serviceTier,
            MessageCallback callback,
            String clientMessageId
    ) {
        return sendMessage(
                channelId, message, threadId, cwd, attachments, permissionMode,
                model, agentPrompt, reasoningEffort, serviceTier, callback,
                clientMessageId, null);
    }

    /**
     * Send a Codex message with the native collaboration and policy snapshot.
     *
     * @param channelId chat host identifier
     * @param message user text
     * @param threadId native thread id, or null for a new thread
     * @param cwd effective working directory
     * @param attachments local image attachments
     * @param permissionMode legacy compatibility mode
     * @param model selected model
     * @param agentPrompt application developer instructions
     * @param reasoningEffort selected reasoning effort
     * @param serviceTier selected service tier
     * @param callback streaming callback
     * @param clientMessageId stable optimistic-message identity
     * @param nativeSettings filtered native collaboration/policy settings with per-turn editor context
     * @return future completed at the native turn terminal
     */
    public CompletableFuture<SDKResult> sendMessage(
            String channelId,
            String message,
            String threadId,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            String agentPrompt,
            String reasoningEffort,
            String serviceTier,
            MessageCallback callback,
            String clientMessageId,
            JsonObject nativeSettings
    ) {
        return sendMessageViaAppServer(
                channelId, message, threadId, cwd, attachments, permissionMode,
                model, agentPrompt, reasoningEffort, serviceTier, callback, clientMessageId,
                nativeSettings);
    }

    /**
     * Converts a Windows or WSL UNC path to a Linux path when the serving node runs in WSL, so the
     * Codex child process can open it. No-op for a native node. A path in another distro stays as it
     * is: the same Linux path where the daemon runs may be a different project.
     */
    public String normalizePathForNode(String path) {
        if (path == null || path.isEmpty() || !servingNodeRunsInWsl() || otherWslDistroOf(path) != null) {
            return path;
        }
        return NodeDetector.convertToWslPath(path);
    }

    /** A live daemon keeps the node it started with until it restarts, whatever the setting says now. */
    private boolean servingNodeRunsInWsl() {
        DaemonBridge daemon = liveDaemon();
        String launchedNode = daemon == null ? null : daemon.getLaunchedNodePath();
        return NodeDetector.isWslPath(launchedNode != null ? launchedNode : this.nodeDetector.getCachedNodePath());
    }

    /** Returns the distro holding {@code path} when the live daemon runs Codex in a different one. */
    private String otherWslDistroOf(String path) {
        DaemonBridge daemon = liveDaemon();
        String daemonDistro = daemon == null ? null : daemon.getWslDistro();
        String pathDistro = WslPathUtil.uncDistroName(path);
        return daemonDistro == null || pathDistro == null || daemonDistro.equalsIgnoreCase(pathDistro) ? null : pathDistro;
    }

    private DaemonBridge liveDaemon() {
        DaemonBridge daemon = this.daemonCoordinator.getCurrentDaemonBridge();
        return daemon != null && daemon.isAlive() ? daemon : null;
    }

    private CompletableFuture<SDKResult> sendMessageViaAppServer(
            String channelId,
            String message,
            String threadId,
            String cwd,
            List<ClaudeSession.Attachment> attachments,
            String permissionMode,
            String model,
            String agentPrompt,
            String reasoningEffort,
            String serviceTier,
            MessageCallback callback,
            String clientMessageId,
            JsonObject nativeSettings
    ) {
        return CompletableFuture.supplyAsync(() -> {
            String safeChannelId = channelId == null || channelId.trim().isEmpty()
                    ? "codex" : channelId.trim();
            String sessionEpoch = this.runtimeSessionEpochs.computeIfAbsent(
                    safeChannelId, ignored -> UUID.randomUUID().toString());
            SDKResult streamedResult = new SDKResult();
            StringBuilder assistantContent = new StringBuilder();
            AtomicReference<String> lastNodeError = new AtomicReference<>();
            AtomicBoolean hadSendError = new AtomicBoolean(false);
            boolean claimedThreadForSend = false;
            boolean daemonDispatchAttempted = false;
            try {
                if (!this.isCodexRuntimeAccessAllowed()) {
                    String error = ClaudeCodeGuiBundle.message(hasSessionSupplier()
                            ? "error.sessionSupplierUnavailable" : "error.codexLocalAccessNotAuthorized");
                    streamedResult.success = false;
                    streamedResult.error = error;
                    callback.onError(error);
                    return streamedResult;
                }

                DaemonBridge daemon = this.daemonCoordinator.getDaemonBridge();
                if (daemon == null) {
                    String error = "Codex app-server daemon is unavailable";
                    streamedResult.success = false;
                    streamedResult.error = error;
                    callback.onError(error);
                    return streamedResult;
                }
                String otherDistro = servingNodeRunsInWsl() ? otherWslDistroOf(cwd) : null;
                if (otherDistro != null) {
                    String error = "This project is in the WSL distribution " + otherDistro
                            + ", but Codex runs in " + daemon.getWslDistro()
                            + ". Make it the default with: wsl --set-default " + otherDistro
                            + ", then restart the IDE.";
                    streamedResult.success = false;
                    streamedResult.error = error;
                    callback.onError(error);
                    return streamedResult;
                }
                if (threadId != null && !threadId.trim().isEmpty()) {
                    CodexThreadOwnerRegistry.ClaimResult claim = CodexThreadOwnerRegistry.claim(
                            this.ownerScope, threadId, this.bridgeOwnerId);
                    if (!claim.acquired()) {
                        String error = "Codex thread is already owned by another chat window";
                        streamedResult.success = false;
                        streamedResult.error = error;
                        callback.onError(error);
                        return streamedResult;
                    }
                    claimedThreadForSend = true;
                }
                JsonArray attachmentArray = buildCodexAttachments(attachments);
                JsonObject params = CodexAppServerRequestExecutor.buildSendParams(
                        safeChannelId,
                        sessionEpoch,
                        clientMessageId == null || clientMessageId.trim().isEmpty()
                                ? UUID.randomUUID().toString() : clientMessageId,
                        message == null ? "" : message,
                        threadId,
                        normalizePathForNode(cwd),
                        permissionMode,
                        model,
                        reasoningEffort,
                        serviceTier,
                        attachmentArray,
                        nativeSettings);
                params.addProperty("developerInstructions", agentPrompt == null ? "" : agentPrompt);
                this.captureRuntimeConfiguration(params);

                // Register the callbacks only after every synchronous setup step
                // has succeeded: a capture failure must not leave a stale entry
                // routing daemon events to a dead turn.
                this.activeCallbacks.put(safeChannelId, callback);
                this.callbackSubscriptions.put(safeChannelId, callback);

                daemonDispatchAttempted = true;
                CompletableFuture<SDKResult> resultFuture = this.appServerRequestExecutor.sendMessageViaDaemon(
                        daemon,
                        params,
                        line -> processOutputLine(
                                line,
                                callback,
                                streamedResult,
                                assistantContent,
                                hadSendError,
                                lastNodeError));
                resultFuture.whenComplete((ignored, error) -> this.activeCallbacks.remove(safeChannelId, callback));
                SDKResult result = resultFuture.join();
                if (result == null) {
                    result = new SDKResult();
                }
                result.messages.addAll(streamedResult.messages);
                result.finalResult = assistantContent.toString();
                result.messageCount = result.messages.size();
                if (!result.success && result.error == null) {
                    result.error = streamedResult.error;
                }
                if (result.success || result.cancelled) {
                    if (!hadSendError.get()) {
                        callback.onComplete(result);
                    }
                } else if (!hadSendError.get()) {
                    String error = result.error == null ? "Codex app-server request failed" : result.error;
                    callback.onError(error);
                }
                return result;
            } catch (Exception e) {
                if (claimedThreadForSend && !daemonDispatchAttempted) {
                    CodexThreadOwnerRegistry.release(this.ownerScope, threadId, this.bridgeOwnerId);
                }
                Throwable cause = e.getCause() != null ? e.getCause() : e;
                String error = cause.getMessage() == null ? cause.toString() : cause.getMessage();
                streamedResult.success = false;
                streamedResult.error = error;
                if (!hadSendError.get()) {
                    callback.onError(error);
                }
                return streamedResult;
            }
        }, CodexAppServerRequestExecutor.turnWaitExecutor());
    }

    /**
     * Respond to a native interaction while checking the page-owned dialog token.
     *
     * <p>The token is mandatory: a page that lost it must re-request the
     * interaction instead of answering stale.</p>
     *
     * @param channelId chat host identifier
     * @param cwd working directory used to locate the runtime session
     * @param interactionKey registry-issued interaction key
     * @param pageToken page token displayed with the dialog
     * @param result typed native response payload
     * @return control acknowledgement
     */
    public JsonObject respondCodexInteraction(
            String channelId,
            String cwd,
            String interactionKey,
            String pageToken,
            JsonObject result
    ) {
        return respondCodexInteraction(channelId, cwd, interactionKey, pageToken, result, -1L);
    }

    /** A delayed file approval must never adopt a page token belonging to a reused RPC id. */
    public JsonObject respondCodexInteraction(String channelId, String cwd, String interactionKey,
            String pageToken, JsonObject result, long expectedSequence) {
        CodexInteractionRegistry.Entry entry = this.interactionRegistry.get(interactionKey);
        if (entry == null || !sameChannel(channelId, entry.channelId())
                || (expectedSequence >= 0L && entry.deliverySequence() != expectedSequence)) {
            return staleInteractionError();
        }
        if (!this.interactionRegistry.matchesPageToken(interactionKey, pageToken)) {
            return stalePageTokenError();
        }
        return respondCodexInteraction(entry, cwd, result);
    }

    private JsonObject respondCodexInteraction(CodexInteractionRegistry.Entry entry, String cwd, JsonObject result) {
        String interactionKey = entry.interactionKey();
        if (!this.answeringInteractions.add(interactionKey)) {
            return interactionError("Codex interaction is already being answered");
        }
        try {
            if (this.interactionRegistry.get(interactionKey) != entry) {
                return interactionError("Unknown or stale Codex interaction");
            }
            JsonObject acknowledgement = sendCodexControl(
                "codex.respondInteraction",
                entry.channelId(),
                cwd,
                params -> {
                    params.add("rpcId", entry.rpcId() == null ? new JsonObject() : entry.rpcId().deepCopy());
                    params.add("result", result == null ? new JsonObject() : result.deepCopy());
                });
            if (endsInteraction(acknowledgement)) {
                this.interactionRegistry.resolve(interactionKey);
            }
            return acknowledgement;
        } finally {
            this.answeringInteractions.remove(interactionKey);
        }
    }

    /**
     * Reply to a native Codex interaction with a typed error while checking the
     * page-owned dialog token. The token is mandatory — see
     * {@link #respondCodexInteraction(String, String, String, String, JsonObject)}.
     *
     * @param channelId chat host identifier
     * @param cwd working directory used to locate the runtime session
     * @param interactionKey registry-issued interaction key
     * @param pageToken page token displayed with the dialog
     * @param code native error code
     * @param message error message
     * @return control acknowledgement
     */
    public JsonObject rejectCodexInteraction(
            String channelId,
            String cwd,
            String interactionKey,
            String pageToken,
            int code,
            String message
    ) {
        CodexInteractionRegistry.Entry entry = this.interactionRegistry.get(interactionKey);
        if (entry == null || !sameChannel(channelId, entry.channelId())) {
            return staleInteractionError();
        }
        if (!this.interactionRegistry.matchesPageToken(interactionKey, pageToken)) {
            return stalePageTokenError();
        }
        if (!this.answeringInteractions.add(interactionKey)) {
            return interactionError("Codex interaction is already being answered");
        }
        try {
            if (this.interactionRegistry.get(interactionKey) != entry) {
                return interactionError("Unknown or stale Codex interaction");
            }
            JsonObject acknowledgement = sendCodexControl(
                "codex.respondInteractionError",
                channelId,
                cwd,
                params -> {
                    params.add("rpcId", entry.rpcId() == null ? new JsonObject() : entry.rpcId().deepCopy());
                    params.addProperty("code", code);
                    params.addProperty("message", message == null ? "Codex interaction cancelled" : message);
                });
            if (endsInteraction(acknowledgement)) {
                this.interactionRegistry.resolve(interactionKey);
            }
            return acknowledgement;
        } finally {
            this.answeringInteractions.remove(interactionKey);
        }
    }

    /**
     * Whether a reply ack means the native request is over: it was delivered, or Codex reports it
     * no longer waits for it. Keeping the latter registered would let a page refresh show a dialog
     * that can never be answered. A reply Java stopped waiting for may still land, so it stays; one
     * the daemon itself retired as unconfirmed is no longer pending there and ends here too.
     */
    static boolean endsInteraction(JsonObject acknowledgement) {
        if (!acknowledgement.has("error")) {
            return true;
        }
        if (!acknowledgement.has("code") || !acknowledgement.get("code").isJsonPrimitive()) {
            return false;
        }
        String code = acknowledgement.get("code").getAsString();
        return CodexAppServerRequestExecutor.INTERACTION_NOT_PENDING.equals(code)
                || CodexAppServerRequestExecutor.DELIVERY_UNCONFIRMED.equals(code);
    }

    private static boolean sameChannel(String first, String second) {
        return first == null ? second == null : first.equals(second);
    }

    private static JsonObject interactionError(String message) {
        JsonObject error = new JsonObject();
        error.addProperty("error", message);
        return error;
    }

    /** Error code returned when a pending interaction's dialog token rotated before dispatch. */
    public static final String STALE_DIALOG_TOKEN = "STALE_DIALOG_TOKEN";

    private static JsonObject staleInteractionError() {
        JsonObject error = interactionError("Unknown or stale Codex interaction");
        // Java no longer holds this request, so answering it again cannot
        // succeed; the page should explain instead of reopening the dialog.
        error.addProperty("retryable", false);
        return error;
    }

    private static JsonObject stalePageTokenError() {
        JsonObject error = interactionError("Unknown or stale Codex interaction");
        // The request is still pending on Java; only the page token rotated
        // before dispatch, so callers can distinguish it from a retired request.
        error.addProperty("code", STALE_DIALOG_TOKEN);
        error.addProperty("retryable", false);
        return error;
    }

    private void publishSteerResult(JsonObject receipt) {
        for (DaemonBridge.DaemonEventListener listener : steerEventListeners) {
            listener.onDaemonEvent("steer_result", receipt);
        }
    }

    private boolean matchesSteerTarget(String channel, String epoch, String sessionId, String threadId, String turnId) {
        return channel.equals(steerChannelIdResolver.get()) && epoch != null && !epoch.isBlank()
                && epoch.equals(runtimeSessionEpochs.get(channel)) && sessionId != null && !sessionId.isBlank()
                && sessionId.equals(steerSessionIdResolver.get()) && sessionId.equals(threadId)
                && turnId != null && !turnId.isBlank();
    }

    /** How long a steer waits for the daemon's acceptance decision. */
    static final long STEER_REPLY_TIMEOUT_MS = 10_000;

    /** The native target and epoch come from the probe for the clicked turn. */
    public CompletableFuture<JsonObject> steerLive(
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            String sessionEpoch,
            String sessionId,
            String threadId,
            String turnId
    ) {
        return steerLive(steerId, text, attachments, sessionEpoch, sessionId, threadId, turnId,
                null, STEER_REPLY_TIMEOUT_MS);
    }

    public CompletableFuture<JsonObject> steerLive(
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            String sessionEpoch,
            String sessionId,
            String threadId,
            String turnId,
            JsonArray skills
    ) {
        return steerLive(steerId, text, attachments, sessionEpoch, sessionId, threadId, turnId,
                skills, STEER_REPLY_TIMEOUT_MS);
    }

    CompletableFuture<JsonObject> steerLive(
            String steerId,
            String text,
            List<ClaudeSession.Attachment> attachments,
            String sessionEpoch,
            String sessionId,
            String threadId,
            String turnId,
            JsonArray skills,
            long replyTimeoutMs
    ) {
        // The runtime/provider access gate that guards an ordinary send must
        // guard a steer the same way: a steer is a write to the live runtime,
        // so an inactive or unauthorized runtime must be refused up front
        // instead of being probed. (review round 2, item 3)
        if (!this.isCodexRuntimeAccessAllowed()) {
            return CompletableFuture.completedFuture(steerReject(steerId, "runtime_closed"));
        }
        DaemonBridge daemon = this.daemonCoordinator.getCurrentDaemonBridge();
        if (daemon == null || !daemon.isAlive()) {
            return CompletableFuture.completedFuture(steerReject(steerId, "no_active_turn"));
        }
        JsonObject params = new JsonObject();
        params.addProperty("steerId", steerId != null ? steerId : "");
        params.addProperty("message", text != null ? text : "");
        String channelId = safeChannelId(steerChannelIdResolver.get());
        if (steerId == null || steerId.isBlank() || !matchesSteerTarget(channelId, sessionEpoch, sessionId, threadId, turnId)) {
            return CompletableFuture.completedFuture(steerReject(steerId, "no_active_turn"));
        }
        params.addProperty("channelId", channelId);
        params.addProperty("sessionEpoch", sessionEpoch);
        params.addProperty("sessionId", sessionId);
        params.addProperty("threadId", threadId);
        params.addProperty("turnId", turnId);
        // Codex expands selected skills only at turn/start. Leave the original row queued.
        if (skills != null && !skills.isEmpty()) {
            return CompletableFuture.completedFuture(steerReject(steerId, "skill_requires_turn"));
        }
        List<Path> writtenImages = new java.util.ArrayList<>();
        JsonArray steerAttachments;
        try {
            steerAttachments = buildCodexAttachments(attachments, writtenImages);
        } catch (Exception failure) {
            // One bad attachment rejects the whole steer: sending the text
            // with the surviving images would deliver a partial message the
            // webview already treats as complete.
            LOG.warn("[Codex] steer attachments failed, rejecting steer " + steerId
                    + ": " + failure.getMessage());
            deleteWrittenImages(writtenImages);
            return CompletableFuture.completedFuture(steerReject(steerId, "attachment_failed"));
        }
        if (steerAttachments.size() > 0) {
            params.add("attachments", steerAttachments);
        }
        if (!matchesSteerTarget(channelId, sessionEpoch, sessionId, threadId, turnId)
                || !isCodexRuntimeAccessAllowed() || daemon != daemonCoordinator.getCurrentDaemonBridge()) {
            deleteWrittenImages(writtenImages);
            return CompletableFuture.completedFuture(steerReject(steerId, "no_active_turn"));
        }

        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();
        AtomicBoolean settled = new AtomicBoolean();
        Consumer<JsonObject> settle = result -> {
            if (!settled.compareAndSet(false, true)) {
                return;
            }
            maybeCleanupImagesOnDefiniteReject(result, writtenImages);
            if (resultFuture.complete(result)) {
                return;
            }
            // Only a definite late refusal changes an unconfirmed attempt.
            SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);
            if (!SteerReceiptMapper.REJECTED.equals(outcome.getStatus())
                    || !matchesSteerTarget(channelId, sessionEpoch, sessionId, threadId, turnId)) {
                return;
            }
            JsonObject receipt = new JsonObject();
            receipt.addProperty("steerId", steerId);
            receipt.addProperty("sessionId", sessionId);
            receipt.addProperty("threadId", threadId);
            receipt.addProperty("turnId", turnId);
            receipt.addProperty("runtimeSessionEpoch", sessionEpoch);
            receipt.addProperty("status", outcome.getStatus());
            receipt.addProperty("reason", outcome.getReason());
            publishSteerResult(receipt);
        };
        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override public void onLine(String line) { }
            @Override public void onStderr(String text) { }
            @Override public void onResult(JsonObject response) {
                JsonObject result = resultOf(response);
                String echoedId = primitiveString(result, "steerId");
                JsonElement accepted = result.get("accepted");
                boolean valid = accepted != null && accepted.isJsonPrimitive() && accepted.getAsJsonPrimitive().isBoolean()
                        && (echoedId.isEmpty() || steerId.equals(echoedId));
                settle.accept(valid ? result : null);
            }
            @Override public void onError(String error) { settle.accept(null); }
            @Override public void onComplete(boolean success) { settle.accept(null); }
        };
        try {
            daemon.sendCommandToRunning("codex.steer", params, callback).exceptionally(error -> {
                settle.accept(error instanceof DaemonBridge.CommandNotWrittenException
                        ? steerReject(steerId, "no_active_turn") : null);
                return false;
            });
        } catch (RuntimeException error) {
            settle.accept(null);
        }
        return resultFuture.completeOnTimeout(null, replyTimeoutMs, TimeUnit.MILLISECONDS);
    }

    /** Probe the daemon for a live Codex turn that can accept a steer. */
    public CompletableFuture<JsonObject> getCapabilities(String sessionId) {
        // The same runtime/provider access gate an ordinary send goes through
        // (review round 2, item 3): an inactive or unauthorized runtime must
        // not advertise a steer capability it would refuse a moment later.
        if (!this.isCodexRuntimeAccessAllowed()) {
            return CompletableFuture.completedFuture(capabilities(false, null));
        }
        DaemonBridge daemon = this.daemonCoordinator.getCurrentDaemonBridge();
        if (daemon == null || !daemon.isAlive()) {
            return CompletableFuture.completedFuture(capabilities(false, null));
        }
        JsonObject params = new JsonObject();
        String probeSessionId = sessionId != null && !sessionId.isEmpty()
                ? sessionId : steerSessionIdResolver.get();
        if (probeSessionId != null && !probeSessionId.isEmpty()) {
            params.addProperty("sessionId", probeSessionId);
        }
        // Same routing key as codex.send / codex.steer: the bridge-owned epoch
        // for this channel, never the session-state epoch.
        String channelId = safeChannelId(steerChannelIdResolver.get());
        params.addProperty("channelId", channelId);
        String bridgeEpoch = this.runtimeSessionEpochs.get(channelId);
        String epoch = bridgeEpoch != null ? bridgeEpoch : steerEpochResolver.get();
        if (epoch != null && !epoch.isBlank()) {
            params.addProperty("sessionEpoch", epoch);
        }
        CompletableFuture<JsonObject> resultFuture = new CompletableFuture<>();
        DaemonBridge.DaemonOutputCallback callback = new DaemonBridge.DaemonOutputCallback() {
            @Override
            public void onLine(String line) { }
            @Override
            public void onStderr(String text) { }
            @Override
            public void onResult(JsonObject response) {
                if (!resultFuture.isDone()) {
                    JsonObject result = resultOf(response);
                    JsonObject caps = capabilities(readSteerCapability(result) && matchesSteerTarget(channelId,
                            epoch, probeSessionId, primitiveString(result, "threadId"), primitiveString(result, "turnId")), result);
                    caps.addProperty("runtimeSessionEpoch", epoch);
                    resultFuture.complete(caps);
                }
            }
            @Override
            public void onError(String error) {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(capabilities(false, null));
                }
            }
            @Override
            public void onComplete(boolean success) {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(capabilities(false, null));
                }
            }
        };
        try {
            CompletableFuture<Boolean> sent = daemon.sendCommandToRunning("codex.getCapabilities", params, callback);
            sent.exceptionally(error -> {
                if (!resultFuture.isDone()) {
                    resultFuture.complete(capabilities(false, null));
                }
                return false;
            });
        } catch (Exception error) {
            return CompletableFuture.completedFuture(capabilities(false, null));
        }
        return resultFuture.orTimeout(10, TimeUnit.SECONDS)
                .exceptionally(error -> capabilities(false, null));
    }

    private static JsonObject resultOf(JsonObject response) {
        return response != null && response.has("result") && response.get("result").isJsonObject()
                ? response.getAsJsonObject("result") : new JsonObject();
    }

    private static boolean readSteerCapability(JsonObject result) {
        return result != null && result.has("steer") && !result.get("steer").isJsonNull()
                && result.get("steer").isJsonPrimitive()
                && result.get("steer").getAsJsonPrimitive().isBoolean()
                && result.get("steer").getAsJsonPrimitive().getAsBoolean();
    }

    private static JsonObject capabilities(boolean steer, JsonObject daemonResult) {
        JsonObject caps = new JsonObject();
        caps.addProperty("steer", steer);
        // Pass the live turn identity the daemon reported so the webview can
        // validate its probe answer against the turn it clicked into.
        caps.addProperty("threadId", primitiveString(daemonResult, "threadId"));
        caps.addProperty("turnId", primitiveString(daemonResult, "turnId"));
        return caps;
    }

    private static String primitiveString(JsonObject object, String name) {
        if (object == null || !object.has(name) || object.get(name).isJsonNull()
                || !object.get(name).isJsonPrimitive()) {
            return "";
        }
        return object.get(name).getAsString();
    }

    private static JsonObject steerReject(String steerId, String reason) {
        JsonObject reject = new JsonObject();
        reject.addProperty("accepted", false);
        reject.addProperty("steerId", steerId != null ? steerId : "");
        reject.addProperty("reason", reason);
        return reject;
    }

    /**
     * Stop the current native Codex turn through the daemon control path.
     *
     * @param channelId chat host identifier
     * @param cwd working directory used to locate the runtime session
     * @return control acknowledgement
     */
    public JsonObject abortCodexTurn(String channelId, String cwd) {
        return sendCodexControl("codex.abortTurn", channelId, cwd, ignored -> { });
    }

    /**
     * Interrupt the active Codex turn through the native app-server control path.
     *
     * @param channelId chat host identifier
     */
    @Override
    public void interruptChannel(String channelId) {
        JsonObject acknowledgement = abortCodexTurn(channelId, null);
        if (acknowledgement.has("error")) {
            LOG.warn("[Codex] Native interrupt failed: " + acknowledgement.get("error"));
        }
    }

    /**
     * Queue the next complete native settings snapshot for the Codex thread.
     *
     * @param channelId chat host identifier
     * @param cwd working directory used to locate the runtime session
     * @param settings settings fields accepted by the app-server
     * @return revision acknowledgement
     */
    public JsonObject updateCodexSettings(String channelId, String cwd, JsonObject settings) {
        return sendCodexControl(
                "codex.updateSettings",
                channelId,
                cwd,
                params -> params.add("settings", settings == null ? new JsonObject() : settings.deepCopy()));
    }

    /**
     * Queue a native context compaction operation for the current Codex thread.
     *
     * @param channelId chat host identifier
     * @param cwd working directory used to locate the runtime session
     * @param threadId native thread id for the loaded root thread
     * @return future completed when the native compaction reaches a terminal state
     */
    public CompletableFuture<JsonObject> compactCodex(String channelId, String cwd, String threadId) {
        return this.compactCodex(channelId, cwd, threadId, null);
    }

    /**
     * Compact a restored thread with its current display receiver.
     *
     * @param channelId chat host identifier
     * @param cwd working directory
     * @param threadId loaded native thread id
     * @param callback receiver for the restored session's native items
     * @return future completed at the native terminal
     */
    public CompletableFuture<JsonObject> compactCodex(String channelId, String cwd, String threadId, MessageCallback callback) {
        return compactCodex(channelId, cwd, threadId, callback, null);
    }

    public CompletableFuture<JsonObject> compactCodex(String channelId, String cwd, String threadId,
                                                         MessageCallback callback, ControlRoute route) {
        return compactCodex(channelId, cwd, threadId, callback, route, () -> true);
    }

    public CompletableFuture<JsonObject> compactCodex(String channelId, String cwd, String threadId,
                                                         MessageCallback callback, ControlRoute route,
            java.util.function.BooleanSupplier valid) {
        if (threadId == null || threadId.trim().isEmpty()) {
            return CompletableFuture.completedFuture(
                    interactionError("Start a Codex conversation before using /compact"));
        }
        return this.runCodexLongOperation("codex.compact", channelId, cwd, threadId, callback, route, valid);
    }

    /**
     * Execute a still-current native plan item as one default-mode turn.
     *
     * @param channelId chat host identifier
     * @param cwd effective working directory
     * @param threadId native thread owning the plan
     * @param planItemId native plan item id
     * @param planText authoritative plan text to implement
     * @return future completed at the implementation turn terminal
     */
    public CompletableFuture<JsonObject> executeCodexPlan(
            String channelId,
            String cwd,
            String threadId,
            String planItemId,
            String planText
    ) {
        return this.executeCodexPlan(channelId, cwd, threadId, planItemId, planText, null);
    }

    /**
     * Execute a still-current native plan item as one default-mode turn with the
     * active permission mode attached.
     *
     * @param channelId chat host identifier
     * @param cwd effective working directory
     * @param threadId native thread owning the plan
     * @param planItemId native plan item id
     * @param planText authoritative plan text to implement
     * @param permissionMode active chat permission mode, or null if unspecified
     * @return future completed at the implementation turn terminal
     */
    public CompletableFuture<JsonObject> executeCodexPlan(
            String channelId,
            String cwd,
            String threadId,
            String planItemId,
            String planText,
            String permissionMode
    ) {
        return executeCodexPlan(channelId, cwd, threadId, planItemId, planText, permissionMode, () -> true);
    }

    public CompletableFuture<JsonObject> executeCodexPlan(
            String channelId,
            String cwd,
            String threadId,
            String planItemId,
            String planText,
            String permissionMode,
            java.util.function.BooleanSupplier valid) {
        if (!this.isCodexRuntimeAccessAllowed()) {
            return CompletableFuture.completedFuture(interactionError("Codex runtime access is inactive"));
        }
        DaemonBridge daemon = this.daemonCoordinator.getDaemonBridge();
        if (daemon == null) {
            return CompletableFuture.completedFuture(
                    interactionError("Codex app-server daemon is unavailable"));
        }
        String safeChannelId = channelId == null || channelId.trim().isEmpty()
                ? "codex" : channelId.trim();
        JsonObject params = new JsonObject();
        params.addProperty("channelId", safeChannelId);
        params.addProperty("cwd", cwd == null ? "" : normalizePathForNode(cwd));
        params.addProperty("threadId", threadId == null ? "" : threadId);
        params.addProperty("planItemId", planItemId == null ? "" : planItemId);
        params.addProperty("planText", planText == null ? "" : planText);
        if (permissionMode != null && !permissionMode.trim().isEmpty()) {
            params.addProperty("permissionMode", permissionMode.trim());
        }
        params.addProperty("clientMessageId", UUID.randomUUID().toString());
        params.addProperty("sessionEpoch", this.runtimeSessionEpochs.computeIfAbsent(
                safeChannelId, ignored -> UUID.randomUUID().toString()));
        try {
            this.captureRuntimeConfiguration(params);
        } catch (Exception error) {
            return CompletableFuture.completedFuture(interactionError(error.getMessage()));
        }
        if (!valid.getAsBoolean()) {
            return CompletableFuture.completedFuture(interactionError("The Codex plan was stopped or its session changed."));
        }
        return this.dispatchCodexLongOperation(daemon, "codex.executePlan", params,
                this.callbackSubscriptions.get(safeChannelId));
    }

    /**
     * Queue an inline review of uncommitted changes for the current Codex thread.
     *
     * @param channelId chat host identifier
     * @param cwd working directory used to locate the runtime session
     * @param threadId native thread id for the loaded root thread
     * @return future completed when the native review reaches a terminal state
     */
    public CompletableFuture<JsonObject> reviewCodex(String channelId, String cwd, String threadId) {
        return this.reviewCodex(channelId, cwd, threadId, null);
    }

    /**
     * Review a restored thread with its current display receiver.
     *
     * @param channelId chat host identifier
     * @param cwd working directory
     * @param threadId loaded native thread id
     * @param callback receiver for the restored session's native items
     * @return future completed at the native terminal
     */
    public CompletableFuture<JsonObject> reviewCodex(String channelId, String cwd, String threadId, MessageCallback callback) {
        return reviewCodex(channelId, cwd, threadId, callback, null);
    }

    public CompletableFuture<JsonObject> reviewCodex(String channelId, String cwd, String threadId,
                                                         MessageCallback callback, ControlRoute route) {
        return reviewCodex(channelId, cwd, threadId, callback, route, () -> true);
    }

    public CompletableFuture<JsonObject> reviewCodex(String channelId, String cwd, String threadId,
                                                         MessageCallback callback, ControlRoute route,
            java.util.function.BooleanSupplier valid) {
        if (threadId == null || threadId.trim().isEmpty()) {
            return CompletableFuture.completedFuture(
                    interactionError("Start a Codex conversation before using /review"));
        }
        return this.runCodexLongOperation("codex.review", channelId, cwd, threadId, callback, route, valid);
    }

    /**
     * Connect the native runtime and resume a selected thread without a turn.
     *
     * @param channelId chat host identifier
     * @param cwd working directory used to locate the runtime session
     * @param threadId native thread id, or null for a fresh runtime
     * @return future completed after runtime bootstrap
     */
    public CompletableFuture<JsonObject> preconnectCodex(String channelId, String cwd, String threadId) {
        if (!this.isCodexRuntimeAccessAllowed()) {
            return CompletableFuture.completedFuture(interactionError("Codex runtime access is inactive"));
        }
        if (threadId != null && !threadId.isBlank() && !CodexThreadOwnerRegistry.claim(
                this.ownerScope, threadId, this.bridgeOwnerId).acquired()) {
            return CompletableFuture.completedFuture(interactionError("Codex thread is already owned by another window"));
        }
        CompletableFuture<JsonObject> preconnect = this.runCodexLifecycleOperation(
                "codex.preconnect", channelId, cwd, threadId);
        // The lifecycle operation registers the channel epoch synchronously; scope
        // the failure cleanup to that epoch so a newer session reusing the channel
        // id is never wiped by a stale preconnect finishing late.
        String sessionEpoch = this.runtimeSessionEpochs.get(safeChannelId(channelId));
        return preconnect.whenComplete((result, error) -> {
            if ((error != null || result != null && result.has("error"))
                    && java.util.Objects.equals(sessionEpoch, this.runtimeSessionEpochs.get(safeChannelId(channelId)))) {
                this.daemonCoordinator.shutdownDaemon();
                this.forgetChannelState(channelId, threadId, sessionEpoch);
            }
        });
    }

    /**
     * Read a native app-server catalog or history resource without starting a
     * turn or entering the send FIFO.
     *
     * @param method daemon read-only method, for example {@code codex.listThreads}
     * @param channelId chat host identifier
     * @param cwd effective working directory
     * @param threadId optional native thread id
     * @param requestParams method-specific native parameters
     * @return future containing the native result or an {@code error} field
     */
    public CompletableFuture<JsonObject> readCodexNative(
            String method,
            String channelId,
            String cwd,
            String threadId,
            JsonObject requestParams
    ) {
        if (!this.isCodexRuntimeAccessAllowed()) {
            return CompletableFuture.completedFuture(
                    interactionError("Codex runtime access is inactive"));
        }
        DaemonBridge daemon = this.daemonCoordinator.getDaemonBridge();
        if (daemon == null) {
            return CompletableFuture.completedFuture(
                    interactionError("Codex app-server daemon is unavailable"));
        }
        String safeChannelId = channelId == null || channelId.trim().isEmpty()
                ? "codex" : channelId.trim();
        JsonObject params = new JsonObject();
        params.addProperty("channelId", safeChannelId);
        params.addProperty("cwd", cwd == null ? "" : normalizePathForNode(cwd));
        params.addProperty("threadId", threadId == null ? "" : threadId);
        params.addProperty("sessionEpoch", this.runtimeSessionEpochs.computeIfAbsent(
                safeChannelId, ignored -> UUID.randomUUID().toString()));
        try {
            this.captureRuntimeConfiguration(params);
        } catch (Exception error) {
            // Contract: failures must surface through the future, not as a
            // synchronous throw that bypasses the caller's whenComplete.
            return CompletableFuture.completedFuture(
                    interactionError(error.getMessage() == null
                            ? "Codex provider configuration could not be captured"
                            : error.getMessage()));
        }
        if (requestParams != null) {
            params.add("params", requestParams.deepCopy());
        }
        long timeoutMs = readOnlyTimeoutMillis(method, requestParams);
        return CompletableFuture.supplyAsync(() -> this.appServerRequestExecutor
                .sendReadOnlyCommand(daemon, method, params, timeoutMs),
                CodexAppServerRequestExecutor.turnWaitExecutor());
    }

    /** Check the proposed supplier in the daemon's native environment without rebinding the running turn. */
    public CompletableFuture<JsonObject> validateSupplier(
            String channelId, String sessionEpoch, String threadId, String cwd, String supplierId) {
        return CompletableFuture.supplyAsync(() -> {
            if (supplierId == null || supplierId.isBlank() || !isSupplierRuntimeAccessAllowed(supplierId)) {
                return interactionError("Codex supplier is unavailable");
            }
            DaemonBridge daemon = daemonCoordinator.getDaemonBridge();
            if (daemon == null) {
                return interactionError("Codex app-server daemon is unavailable");
            }
            JsonObject params = new JsonObject();
            String channel = safeChannelId(channelId);
            params.addProperty("channelId", channel);
            params.addProperty("sessionEpoch", runtimeSessionEpochs.getOrDefault(channel, sessionEpoch));
            params.addProperty("threadId", threadId);
            params.addProperty("cwd", cwd == null ? "" : normalizePathForNode(cwd));
            params.addProperty("supplierId", supplierId);
            return appServerRequestExecutor.sendReadOnlyCommand(daemon, "codex.validateSupplier", params, 18_000L);
        }, codexControlExecutor());
    }

    static long readOnlyTimeoutMillis(String method, JsonObject requestParams) {
        // Status polls need a short RPC deadline too: cancelling a CompletableFuture
        // does not interrupt supplyAsync's worker waiting on the native response.
        if ("codex.readSubagent".equals(method) && requestParams != null
                && requestParams.has("includeHistory") && requestParams.get("includeHistory").isJsonPrimitive()
                && !requestParams.get("includeHistory").getAsBoolean()) {
            return 8_000L;
        }
        boolean transcriptRead = "codex.readHistoryPage".equals(method) || "codex.readSubagent".equals(method)
                || "codex.countThreadMessages".equals(method);
        return transcriptRead ? 120_000L : 30_000L;
    }

    /**
     * Release a native thread relation while retaining persisted history.
     *
     * @param channelId chat host identifier
     * @param cwd working directory used to locate the runtime session
     * @param threadId native thread id
     * @return future completed after the relation is drained
     */
    public CompletableFuture<JsonObject> releaseCodexThread(String channelId, String cwd, String threadId) {
        CompletableFuture<JsonObject> release = runCodexLifecycleOperation(
                "codex.releaseThread", channelId, cwd, threadId);
        String sessionEpoch = this.runtimeSessionEpochs.get(safeChannelId(channelId));
        return release.whenComplete((result, error) -> {
            if (error != null || (result != null && result.has("error"))) {
                this.daemonCoordinator.shutdownDaemon();
            }
            this.forgetChannelState(channelId, threadId, sessionEpoch);
        });
    }

    /** Whether this bridge owns the native writer for the given persisted thread. */
    public boolean ownsCodexThread(String threadId) {
        return threadId != null
                && this.bridgeOwnerId.equals(CodexThreadOwnerRegistry.ownerOf(this.ownerScope, threadId));
    }

    /** Whether any chat window in this IDE currently holds a native writer for the thread. */
    public boolean hasCodexThreadOwner(String threadId) {
        return threadId != null && CodexThreadOwnerRegistry.ownerOf(this.ownerScope, threadId) != null;
    }

    /** Release an idle owner for deletion without cancelling a turn that started concurrently. */
    public CompletableFuture<JsonObject> releaseIdleCodexThread(String channelId, String cwd, String threadId) {
        CompletableFuture<JsonObject> release = runCodexLifecycleOperation(
                "codex.releaseThread", channelId, cwd, threadId, true);
        String sessionEpoch = this.runtimeSessionEpochs.get(safeChannelId(channelId));
        return release.whenComplete((result, error) -> {
            // A busy refusal must preserve the live channel and every other daemon session.
            if (error == null && result != null && !result.has("error")) {
                this.forgetChannelState(channelId, threadId, sessionEpoch);
            }
        });
    }

    /**
     * Hold writer leases while history files are deleted, so no chat window can
     * resume one of these threads between the idle release and the file removal.
     *
     * @param threadIds persisted thread ids selected for deletion
     * @return a callback releasing every lease, or null when a thread already has a writer
     */
    public Runnable reserveCodexThreadsForDeletion(Collection<String> threadIds) {
        String deletionOwnerId = "history-delete:" + UUID.randomUUID();
        Runnable release = () -> CodexThreadOwnerRegistry.releaseOwner(deletionOwnerId);
        for (String threadId : threadIds) {
            if (!CodexThreadOwnerRegistry.claim(this.ownerScope, threadId, deletionOwnerId).acquired()) {
                release.run();
                return null;
            }
        }
        return release;
    }

    /**
     * Clears channel-scoped runtime state, but only when the given epoch still
     * owns the channel. Release/preconnect complete asynchronously; without the
     * epoch check a late completion could erase the callbacks and epoch a newer
     * session on the same channel id already registered.
     */
    private void forgetChannelState(String channelId, String threadId, String sessionEpoch) {
        String stateChannelId = safeChannelId(channelId);
        String currentEpoch = this.runtimeSessionEpochs.get(stateChannelId);
        boolean ownsChannelEpoch = java.util.Objects.equals(sessionEpoch, currentEpoch);
        if (ownsChannelEpoch) {
            this.activeCallbacks.remove(stateChannelId);
            this.callbackSubscriptions.remove(stateChannelId);
            this.runtimeSessionEpochs.remove(stateChannelId);
            this.runtimeGenerations.remove(stateChannelId);
            this.interactionRegistry.clearSession(stateChannelId, currentEpoch);
        }
        // A late release must not drop a same-thread ownership claimed by a
        // newer session after this operation started.
        if (threadId != null && ownsChannelEpoch) {
            CodexThreadOwnerRegistry.releaseRelation(this.ownerScope, threadId, this.bridgeOwnerId);
        }
    }

    private static String safeChannelId(String channelId) {
        return channelId == null || channelId.trim().isEmpty() ? "codex" : channelId.trim();
    }

    private CompletableFuture<JsonObject> runCodexLifecycleOperation(
            String method,
            String channelId,
            String cwd,
            String threadId
    ) {
        return runCodexLifecycleOperation(method, channelId, cwd, threadId, false);
    }

    private CompletableFuture<JsonObject> runCodexLifecycleOperation(
            String method, String channelId, String cwd, String threadId, boolean onlyIfIdle
    ) {
        boolean releasing = "codex.releaseThread".equals(method);
        if (!releasing && !this.isCodexRuntimeAccessAllowed()) {
            return CompletableFuture.completedFuture(interactionError("Codex runtime access is inactive"));
        }
        DaemonBridge daemon = releasing ? this.daemonCoordinator.getCurrentDaemonBridge()
                : this.daemonCoordinator.getDaemonBridge();
        if (daemon == null) {
            if (releasing) {
                return CompletableFuture.completedFuture(new JsonObject());
            }
            return CompletableFuture.completedFuture(
                    interactionError("Codex app-server daemon is unavailable"));
        }
        String safeChannelId = channelId == null || channelId.trim().isEmpty()
                ? "codex" : channelId.trim();
        JsonObject params = new JsonObject();
        params.addProperty("channelId", safeChannelId);
        params.addProperty("cwd", cwd == null ? "" : normalizePathForNode(cwd));
        params.addProperty("threadId", threadId == null ? "" : threadId);
        if (releasing && onlyIfIdle) {
            params.addProperty("onlyIfIdle", true);
        }
        params.addProperty("sessionEpoch", this.runtimeSessionEpochs.computeIfAbsent(
                safeChannelId, ignored -> UUID.randomUUID().toString()));
        if (!releasing) {
            try {
                this.captureRuntimeConfiguration(params);
            } catch (Exception error) {
                // Fail through the future so lifecycle callers' whenComplete chains run.
                return CompletableFuture.completedFuture(
                        interactionError(error.getMessage() == null
                                ? "Codex provider configuration could not be captured"
                                : error.getMessage()));
            }
        }
        // Bootstrap and unload must finish before Java declares the writer safe to release.
        return this.appServerRequestExecutor.sendLongOperationCommand(daemon, method, params);
    }

    /** Test seam: override the settings service for access-gate tests. */
    public void setTestSettingsService(CodemossSettingsService settings) {
        this.testSettingsOverride = settings;
    }

    /** Test seam: override the image storage directory for image-cleanup tests. */
    void setTestImageStorageDir(Path imageStorageDir) {
        this.testImageStorageOverride = imageStorageDir;
    }

    /** Test seam: the effective image storage directory. */
    Path imageStorageDirForTest() {
        return this.testImageStorageOverride != null ? this.testImageStorageOverride : this.imageStorageDir;
    }

    private boolean isCodexRuntimeAccessAllowed() {
        return isSupplierRuntimeAccessAllowed(sessionSupplierResolver.get());
    }

    private boolean isSupplierRuntimeAccessAllowed(String supplierId) {
        try {
            CodemossSettingsService settings = this.testSettingsOverride != null
                    ? this.testSettingsOverride : this.settingsService;
            if (supplierId != null) {
                return com.github.claudecodegui.settings.SessionSupplierCatalog.available(settings, "codex", supplierId);
            }
            String mode = settings.getCodexRuntimeAccessMode();
            return isCodexRuntimeAccessAllowed(mode);
        } catch (Exception e) {
            LOG.warn("[Codex] Failed to resolve runtime access mode: " + e.getMessage());
            return false;
        }
    }

    /** Returns whether an authorized runtime access mode may start app-server. */
    static boolean isCodexRuntimeAccessAllowed(String accessMode) {
        return CodemossSettingsService.CODEX_RUNTIME_ACCESS_MANAGED.equals(accessMode)
                || CodemossSettingsService.CODEX_RUNTIME_ACCESS_CLI_LOGIN.equals(accessMode);
    }

    public record ControlRoute(String supplierId, String model, String reasoningEffort) {}

    private CompletableFuture<JsonObject> runCodexLongOperation(
            String method,
            String channelId,
            String cwd,
            String threadId,
            MessageCallback callback,
            ControlRoute route,
            java.util.function.BooleanSupplier valid
    ) {
        String supplierId = route == null ? sessionSupplierResolver.get() : route.supplierId();
        if (!this.isSupplierRuntimeAccessAllowed(supplierId)) {
            return CompletableFuture.completedFuture(interactionError("Codex runtime access is inactive"));
        }
        if (threadId != null && !threadId.isBlank() && !CodexThreadOwnerRegistry.claim(
                this.ownerScope, threadId, this.bridgeOwnerId).acquired()) {
            return CompletableFuture.completedFuture(interactionError("Codex thread is already owned by another window"));
        }
        DaemonBridge daemon = this.daemonCoordinator.getDaemonBridge();
        if (daemon == null) {
            CodexThreadOwnerRegistry.release(this.ownerScope, threadId, this.bridgeOwnerId);
            return CompletableFuture.completedFuture(
                    interactionError("Codex app-server daemon is unavailable"));
        }
        String safeChannelId = channelId == null || channelId.trim().isEmpty()
                ? "codex" : channelId.trim();
        JsonObject params = new JsonObject();
        params.addProperty("channelId", safeChannelId);
        params.addProperty("cwd", cwd == null ? "" : normalizePathForNode(cwd));
        params.addProperty("threadId", threadId == null ? "" : threadId);
        params.addProperty("sessionEpoch", this.runtimeSessionEpochs.computeIfAbsent(
                safeChannelId, ignored -> UUID.randomUUID().toString()));
        try {
            this.captureRuntimeConfiguration(params, supplierId);
            if (route != null && route.model() != null && !route.model().isBlank()) {
                String model = route.model();
                if (supplierId == null || com.github.claudecodegui.settings.SessionSupplierCatalog.isNativeMode(supplierId)) {
                    model = new com.github.claudecodegui.settings.CodexSettingsManager(this.gson, Path.of(this.ownerScope))
                            .resolveModelAlias(model);
                }
                params.addProperty("model", model);
                params.addProperty("reasoningEffort", route.reasoningEffort());
            }
        } catch (Exception error) {
            CodexThreadOwnerRegistry.release(this.ownerScope, threadId, this.bridgeOwnerId);
            return CompletableFuture.completedFuture(interactionError(error.getMessage()));
        }
        if (!valid.getAsBoolean()) {
            CodexThreadOwnerRegistry.release(this.ownerScope, threadId, this.bridgeOwnerId);
            return CompletableFuture.completedFuture(interactionError("The Codex thread, supplier or model selection changed."));
        }
        if (callback != null) {
            // Restoring history does not start a send, so it has no send-created subscription.
            this.callbackSubscriptions.put(safeChannelId, callback);
            // Stream-end unlocks controls before the previous send RPC drains.
            // Its trailing receiver must not intercept this control's approvals.
            this.activeCallbacks.put(safeChannelId, callback);
        }
        MessageCallback operationCallback = callback != null ? callback : this.callbackSubscriptions.get(safeChannelId);
        return this.dispatchCodexLongOperation(daemon, method, params, operationCallback)
                .thenApply(acknowledgement -> {
                    if (!acknowledgement.has("error")) {
                        acknowledgement.addProperty("method", method);
                    }
                    return acknowledgement;
                }).whenComplete((response, failure) -> {
                    if (callback != null) {
                        this.activeCallbacks.remove(safeChannelId, callback);
                    }
                    if ((failure != null || response != null && response.has("error"))
                            && java.util.Objects.equals(nativeString(params, "sessionEpoch"), this.runtimeSessionEpochs.get(safeChannelId))) {
                        // Failed bootstrap releases only this operation's lease, preserving a loaded writer's claims.
                        CodexThreadOwnerRegistry.release(this.ownerScope, threadId, this.bridgeOwnerId);
                    }
                });
    }

    private JsonObject sendCodexControl(
            String method,
            String channelId,
            String cwd,
            Consumer<JsonObject> payloadWriter
    ) {
        if ("codex.updateSettings".equals(method) && !this.isCodexRuntimeAccessAllowed()) {
            return interactionError("Codex runtime access is inactive");
        }
        DaemonBridge daemon = this.daemonCoordinator.getCurrentDaemonBridge();
        if (daemon == null) {
            JsonObject error = new JsonObject();
            error.addProperty("error", "Codex app-server daemon is unavailable");
            return error;
        }
        String safeChannelId = channelId == null || channelId.trim().isEmpty()
                ? "codex" : channelId.trim();
        JsonObject params = new JsonObject();
        params.addProperty("channelId", safeChannelId);
        params.addProperty("cwd", cwd == null ? "" : normalizePathForNode(cwd));
        String sessionEpoch = this.runtimeSessionEpochs.computeIfAbsent(
                safeChannelId, ignored -> UUID.randomUUID().toString());
        params.addProperty("sessionEpoch", sessionEpoch);
        payloadWriter.accept(params);
        if ("codex.updateSettings".equals(method)) {
            try {
                this.captureRuntimeConfiguration(params);
            } catch (RuntimeException error) {
                LOG.warn("[Codex] Could not prepare the settings update", error);
                return interactionError("Codex provider configuration could not be captured");
            }
        }
        return this.appServerRequestExecutor.sendControlCommand(daemon, method, params, 10_000L);
    }

    private void captureRuntimeConfiguration(JsonObject params) {
        captureRuntimeConfiguration(params, sessionSupplierResolver.get());
    }

    private void captureRuntimeConfiguration(JsonObject params, String supplierId) {
        // Bound conversations read the same native config.toml, so separate plugin aliases first.
        try {
            new com.github.claudecodegui.settings.CodexSettingsManager(this.gson, Path.of(this.ownerScope))
                    .prepareNativeConfig(() -> isSupplierRuntimeAccessAllowed(supplierId));
        } catch (Exception error) {
            // Separating plugin aliases only removes a CLI warning; it must never block a turn.
            LOG.warn("[Codex] Skipped plugin alias separation: " + error.getMessage());
        }
        if (supplierId != null) {
            params.addProperty("supplierId", supplierId);
            // The daemon owns the native environment, including WSL path normalization.
            return;
        }
        // Managed credentials never travel per request: the daemon resolves them
        // from its sanitized environment (config.toml env_key, see
        // codex-native-runtime-config.js). Only the auth mode and a provider
        // revision hash travel here, so a provider change rebuilds the runtime.
        params.add("supplierId", com.google.gson.JsonNull.INSTANCE);
        params.addProperty("authMode", this.isCodexCliLoginActive() ? "cli_login" : "managed");
        try {
            JsonObject provider = this.settingsService.getActiveCodexProvider();
            if (provider != null) {
                byte[] digest = java.security.MessageDigest.getInstance("SHA-256").digest(
                        provider.toString().getBytes(StandardCharsets.UTF_8));
                params.addProperty("providerRevision", java.util.HexFormat.of().formatHex(digest));
            }
        } catch (Exception error) {
            throw new IllegalStateException("Codex provider configuration could not be captured", error);
        }
    }

    private CompletableFuture<JsonObject> dispatchCodexLongOperation(
            DaemonBridge daemon, String method, JsonObject params, MessageCallback callback
    ) {
        SDKResult streamed = new SDKResult();
        StringBuilder content = new StringBuilder();
        AtomicBoolean hadError = new AtomicBoolean();
        AtomicReference<String> nodeError = new AtomicReference<>();
        return this.appServerRequestExecutor.sendLongOperationCommand(daemon, method, params,
                line -> {
                    if (callback != null) {
                        this.processOutputLine(line, callback, streamed, content, hadError, nodeError);
                    }
                }).handle((result, failure) -> {
                    if (failure != null) {
                        Throwable cause = failure;
                        while ((cause instanceof java.util.concurrent.CompletionException
                                || cause instanceof java.util.concurrent.ExecutionException) && cause.getCause() != null) {
                            cause = cause.getCause();
                        }
                        result = interactionError(cause.getMessage() == null ? "Codex operation failed" : cause.getMessage());
                    }
                    if (callback != null) {
                        boolean cancelled = List.of("interrupted", "cancelled").contains(String.valueOf(nativeString(result, "outcome")));
                        if (result.has("error") && !cancelled) {
                            callback.onError(result.get("error").getAsString());
                            result.addProperty("errorReported", true);
                        } else {
                            streamed.cancelled = cancelled;
                            streamed.success = !cancelled && !result.has("error");
                            callback.onComplete(streamed);
                        }
                    }
                    return result;
                });
    }

    private static String nativeString(JsonObject object, String name) {
        JsonElement value = object.get(name);
        return value != null && value.isJsonPrimitive() ? value.getAsString() : null;
    }

    /** Identifies the daemon process that produced a native runtime generation. */
    record RuntimeGenerationScope(long daemonStartGeneration, long processGeneration, String runtimeGeneration) {
    }

    /**
     * A runtime generation only ever counts up inside one daemon process, so a
     * lower value from the SAME process is a trailing event from a runtime that
     * process already replaced. A lower value from a DIFFERENT process is the
     * first event of a restarted daemon (the counter restarts there) and must
     * be delivered, not dropped.
     */
    static boolean isStaleRuntimeEvent(RuntimeGenerationScope previous, RuntimeGenerationScope current) {
        if (previous.daemonStartGeneration() != current.daemonStartGeneration()
                || previous.processGeneration() != current.processGeneration()) {
            return false;
        }
        long generation = parseGenerationSafely(current.runtimeGeneration());
        long previousGeneration = parseGenerationSafely(previous.runtimeGeneration());
        // Malformed values parse to Long.MAX_VALUE ("newest"); two of those are
        // incomparable, so never drop on them.
        return generation != Long.MAX_VALUE && previousGeneration != Long.MAX_VALUE
                && generation < previousGeneration;
    }

    /** Malformed generation values are treated as the newest, never fatal. */
    private static long parseGenerationSafely(String generation) {
        if (generation == null) {
            return Long.MIN_VALUE;
        }
        try {
            return Long.parseLong(generation);
        } catch (NumberFormatException error) {
            return Long.MAX_VALUE;
        }
    }

    /**
     * Get persisted Codex session history messages.
     */
    public List<JsonObject> getSessionMessages(String sessionId, String cwd) {
        return this.readSessionMessages(sessionId, cwd, null, () -> false, false);
    }

    /** Reads native history on the chat host, with an explicit offline-only legacy fallback. */
    public List<JsonObject> getSessionMessages(String sessionId, String cwd, String channelId) {
        return this.readSessionMessages(sessionId, cwd, channelId, () -> false, false);
    }

    /** Restore read: cancellable, and an unreadable rollout is a retryable failure instead of empty history. */
    public List<JsonObject> getSessionMessages(String sessionId, String cwd, String channelId, BooleanSupplier cancellation) {
        return this.readSessionMessages(sessionId, cwd, channelId, cancellation, true);
    }

    private List<JsonObject> readSessionMessages(String sessionId, String cwd, String channelId,
                                                 BooleanSupplier cancellation, boolean strictLegacyRead) {
        checkHistoryCancellation(cancellation);
        if (this.nativeHistoryEnabled && this.isCodexRuntimeAccessAllowed()) {
            try {
                CodexNativeHistoryReader reader = new CodexNativeHistoryReader(this, channelId, cwd, sessionId);
                List<List<JsonObject>> pages = new java.util.ArrayList<>();
                java.util.Set<JsonElement> cursors = new java.util.HashSet<>();
                JsonElement cursor = null;
                do {
                    CodexNativeHistoryReader.Page page = reader.readPage(cursor, 100, cancellation);
                    pages.add(page.messages());
                    cursor = page.cursor();
                    if (cursor != null && !cursor.isJsonNull() && !cursors.add(cursor)) {
                        throw new IllegalStateException("Native Codex history repeated its cursor");
                    }
                } while (cursor != null && !cursor.isJsonNull());
                List<JsonObject> messages = new java.util.ArrayList<>();
                java.util.Map<String, Integer> identityPositions = new java.util.HashMap<>();
                for (int index = pages.size() - 1; index >= 0; index--) {
                    for (JsonObject message : pages.get(index)) {
                        checkHistoryCancellation(cancellation);
                        String identity = com.github.claudecodegui.session.CodexHistoryMerger.identity(message.getAsJsonObject("raw"));
                        Integer existing = identity == null ? null : identityPositions.get(identity);
                        if (existing != null) {
                            // Pages walk newest→oldest, so this later occurrence is
                            // the fresher snapshot of the same item — same upsert
                            // rule as the Node-side page merger.
                            messages.set(existing, message);
                        } else {
                            if (identity != null) {
                                identityPositions.put(identity, messages.size());
                            }
                            messages.add(message);
                        }
                    }
                }
                try {
                    List<JsonObject> legacy = this.getLegacySessionMessages(sessionId, cwd, cancellation, strictLegacyRead);
                    if (CodexNativeHistoryReader.countBlocks(messages, "tool_use") < CodexNativeHistoryReader.countBlocks(legacy, "tool_use")
                            || CodexNativeHistoryReader.countBlocks(messages, "thinking") < CodexNativeHistoryReader.countBlocks(legacy, "thinking")
                            || (!CodexNativeHistoryReader.hasUsage(messages) && CodexNativeHistoryReader.hasUsage(legacy))
                            || CodexNativeHistoryReader.countCompactions(messages) < CodexNativeHistoryReader.countCompactions(legacy)
                            || CodexNativeHistoryReader.countTimedCompactions(messages) < CodexNativeHistoryReader.countTimedCompactions(legacy)
                            || countHistoryUsers(legacy) > countHistoryUsers(messages)) {
                        return legacy;
                    }
                } catch (CancellationException cancelled) {
                    throw cancelled;
                } catch (Exception unavailable) {
                    LOG.debug("Legacy transcript is unavailable; retaining the native history source");
                }
                checkHistoryCancellation(cancellation);
                return messages;
            } catch (CancellationException cancelled) {
                throw cancelled;
            } catch (Exception error) {
                if (!CodexNativeHistoryReader.permitsOfflineFallback(error.getMessage())) {
                    throw new IllegalStateException("Native Codex history failed", error);
                }
            }
        }
        try {
            return this.getLegacySessionMessages(sessionId, cwd, cancellation, strictLegacyRead);
        } catch (CancellationException cancelled) {
            throw cancelled;
        } catch (SessionHistoryNotFoundException e) {
            throw e;
        } catch (Exception e) {
            LOG.warn("Failed to load Codex session history: " + e.getMessage(), e);
            throw new IllegalStateException("Codex history is unavailable", e);
        }
    }

    private List<JsonObject> getLegacySessionMessages(String sessionId, String cwd, BooleanSupplier cancellation,
                                                      boolean strict) {
        try {
            JsonArray historyItems = new JsonArray();
            historyReader.forEachSessionMessage(sessionId, cancellation, historyItems::add);
            if (cancellation.getAsBoolean()) {
                throw new CancellationException("History loading was cancelled");
            }
            return HistoryMessageInjector.convertCodexMessagesToFrontendBatch(historyItems);
        } catch (CancellationException e) {
            throw e;
        } catch (java.nio.file.NoSuchFileException missing) {
            throw new SessionHistoryNotFoundException(sessionId, cwd);
        } catch (Exception e) {
            if (!strict) {
                // Ordinary loads keep the legacy contract: an unreadable rollout reads as an empty transcript.
                LOG.warn("Failed to read Codex session history: " + e.getMessage());
                return List.of();
            }
            throw new IllegalStateException("Failed to load Codex session history", e);
        }
    }

    private static boolean hasHistoryBlock(List<JsonObject> messages, String type) {
        for (JsonObject message : messages) {
            for (JsonElement block : historyBlocks(message)) {
                if (block.isJsonObject() && type.equals(nativeString(block.getAsJsonObject(), "type"))) {
                    return true;
                }
            }
        }
        return false;
    }

    private static long countHistoryUsers(List<JsonObject> messages) {
        return messages.stream().filter(message -> "user".equals(nativeString(message, "type")))
                .filter(message -> hasHistoryBlock(List.of(message), "text") || hasHistoryBlock(List.of(message), "image")).count();
    }

    private static JsonArray historyBlocks(JsonObject message) {
        JsonObject raw = message.getAsJsonObject("raw");
        if (raw == null) {
            return new JsonArray();
        }
        if (raw.has("message") && raw.get("message").isJsonObject()) {
            raw = raw.getAsJsonObject("message");
        }
        return raw.has("content") && raw.get("content").isJsonArray() ? raw.getAsJsonArray("content") : new JsonArray();
    }

    private static void checkHistoryCancellation(BooleanSupplier cancellation) {
        if (cancellation.getAsBoolean()) {
            throw new CancellationException("History loading was cancelled");
        }
    }

    /**
     * Gets the tool list for the specified Codex MCP server.
     */
    public CompletableFuture<JsonObject> getMcpServerTools(String serverId, JsonObject serverConfig) {
        String cwd = serverConfig == null ? null : nativeString(serverConfig, "cwd");
        return this.getMcpServerTools(serverId, null, cwd, null);
    }

    /** Returns the effective native MCP tool catalog without creating an agent turn. */
    public CompletableFuture<JsonObject> getMcpServerTools(String serverId, String channelId, String cwd, String threadId) {
        return this.readCodexMcpStatus(channelId, cwd, threadId).thenApply(catalog -> {
            JsonObject result = new JsonObject();
            result.addProperty("serverId", serverId);
            JsonArray tools = new JsonArray();
            if (catalog.has("error")) {
                result.add("error", catalog.get("error").deepCopy());
                if (catalog.has("errorCode")) {
                    result.add("errorCode", catalog.get("errorCode").deepCopy());
                }
            } else if (catalog.has("data")) {
                boolean found = false;
                for (JsonElement entry : catalog.getAsJsonArray("data")) {
                    JsonObject server = entry.getAsJsonObject();
                    if (!serverId.equals(nativeString(server, "name"))) {
                        continue;
                    }
                    found = true;
                    if (server.has("tools") && server.get("tools").isJsonObject()) {
                        for (var tool : server.getAsJsonObject("tools").entrySet()) {
                            JsonObject value = tool.getValue().getAsJsonObject().deepCopy();
                            if (!value.has("name")) {
                                value.addProperty("name", tool.getKey());
                            }
                            tools.add(value);
                        }
                    }
                    if (server.has("toolsError") && !server.get("toolsError").isJsonNull()) {
                        result.add("error", server.get("toolsError").deepCopy());
                    }
                }
                if (!found) {
                    result.addProperty("error", "Server is absent from the effective native MCP catalog");
                }
            }
            result.add("tools", tools);
            return result;
        });
    }

    /** Collects the current native MCP inventory, retaining opaque pagination and errors. */
    public CompletableFuture<JsonObject> readCodexMcpStatus(String channelId, String cwd, String threadId) {
        // Blocking waits must happen on the dedicated turn-wait executor, never
        // on CompletableFuture's common pool (see CodexAppServerRequestExecutor).
        return CompletableFuture.supplyAsync(() -> {
            JsonArray data = new JsonArray();
            JsonElement cursor = null;
            Set<JsonElement> seen = new HashSet<>();
            try {
                do {
                    JsonObject params = new JsonObject();
                    if (cursor != null) {
                        params.add("cursor", cursor.deepCopy());
                    }
                    JsonObject page;
                    try {
                        page = this.readCodexNative("codex.getMcpStatus", channelId, cwd, threadId, params)
                                .get(35_000L, java.util.concurrent.TimeUnit.MILLISECONDS);
                    } catch (java.util.concurrent.TimeoutException timeout) {
                        JsonObject error = interactionError("Timed out reading the native MCP status");
                        error.addProperty("errorCode", "timeout");
                        return error;
                    } catch (java.util.concurrent.ExecutionException failed) {
                        return interactionError(String.valueOf(
                                failed.getCause() == null ? failed : failed.getCause()));
                    }
                    if (page.has("error")) {
                        return page;
                    }
                    if (page.has("data") && page.get("data").isJsonArray()) {
                        data.addAll(page.getAsJsonArray("data"));
                    }
                    cursor = page.get("nextCursor");
                    if (cursor != null && !cursor.isJsonNull() && !seen.add(cursor)) {
                        throw new IllegalStateException("Native MCP catalog repeated its cursor");
                    }
                } while (cursor != null && !cursor.isJsonNull());
                JsonObject result = new JsonObject();
                result.add("data", data);
                return result;
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return interactionError("Interrupted while reading the native MCP status");
            } catch (Exception error) {
                return interactionError(error.getMessage());
            }
        }, CodexAppServerRequestExecutor.turnWaitExecutor());
    }

    // ============================================================================
    // Utility methods
    // ============================================================================

    /**
     * Build Codex-compatible attachments array.
     * Native localImage input requires local paths rather than base64 data.
     * Images remain in the application data directory because Codex history stores these paths.
     *
     * @param attachments List of attachments from the UI
     * @return attachment entries normalized to localImage by the native bridge
     */
    JsonArray buildCodexAttachments(List<ClaudeSession.Attachment> attachments) {
        return buildCodexAttachments(attachments, new java.util.ArrayList<>());
    }

    /**
     * Build Codex-compatible attachments array, recording every file written
     * into {@code writtenImages} so the steer path can delete them again when
     * a definite reject proves the images were never delivered (review round
     * 2, item 8).
     */
    JsonArray buildCodexAttachments(
            List<ClaudeSession.Attachment> attachments, List<Path> writtenImages) {
        JsonArray result = new JsonArray();

        if (attachments == null || attachments.isEmpty()) {
            return result;
        }

        for (ClaudeSession.Attachment file : attachments) {
            if (file == null || file.mediaType == null || !file.mediaType.startsWith("image/")
                    || file.data == null || file.data.isBlank()) {
                throw new IllegalArgumentException("Codex requires a nonempty image attachment");
            }
        }

        try {
            Path storageDir = this.testImageStorageOverride != null
                    ? this.testImageStorageOverride : this.imageStorageDir;
            java.nio.file.Files.createDirectories(storageDir);
        } catch (Exception e) {
            throw new IllegalArgumentException("Cannot create image storage directory", e);
        }

        // Track every file written this call so a later failure can remove the
        // already persisted ones: an all-or-nothing attachment set must not
        // leave partial images behind for history to replay.
        List<Path> written = writtenImages != null ? writtenImages : new java.util.ArrayList<>();
        for (ClaudeSession.Attachment attachment : attachments) {
            String type = attachment.mediaType;
            String data = attachment.data;

            try {
                // Determine file extension from MIME type
                String extension = getImageExtension(type);

                // Generate unique filename
                String filename = "codex-img-" + System.currentTimeMillis() + "-" +
                                  java.util.UUID.randomUUID().toString().substring(0, 8) + extension;
                Path imagePath = (this.testImageStorageOverride != null
                        ? this.testImageStorageOverride : this.imageStorageDir).resolve(filename);

                // Decode base64 and write to file
                byte[] imageBytes = java.util.Base64.getDecoder().decode(data);
                java.nio.file.Files.write(imagePath, imageBytes);
                written.add(imagePath);

                LOG.info("[Codex] Saved history image: " + imagePath.toAbsolutePath() +
                         " (" + imageBytes.length + " bytes)");

                // Add to result array in Codex SDK format
                JsonObject imageEntry = new JsonObject();
                imageEntry.addProperty("type", "local_image");
                imageEntry.addProperty("path", normalizePathForNode(imagePath.toAbsolutePath().toString()));
                result.add(imageEntry);

            } catch (Exception e) {
                // One bad attachment rejects the whole set: the caller must not
                // deliver a partial message. Clean up what this call wrote and
                // surface the failure instead of silently dropping the image.
                for (Path persisted : written) {
                    try {
                        java.nio.file.Files.deleteIfExists(persisted);
                    } catch (Exception cleanup) {
                        LOG.warn("[Codex] Failed to clean partial image: " + persisted, cleanup);
                    }
                }
                throw new IllegalArgumentException("Cannot process image attachment", e);
            }
        }

        return result;
    }

    /**
     * Remove image files written for a steer whose delivery is now proven
     * impossible. Called on a definite reject (no_active_turn / attachment
     * failed, or a dispatch that never reached the daemon): the images were
     * never delivered, so they must not stay in the application data directory
     * for history to replay. A timeout or unknown outcome keeps them (review
     * round 2, item 8).
     */
    private void deleteWrittenImages(List<Path> writtenImages) {
        if (writtenImages == null) {
            return;
        }
        for (Path persisted : writtenImages) {
            try {
                java.nio.file.Files.deleteIfExists(persisted);
            } catch (Exception cleanup) {
                LOG.warn("[Codex] Failed to delete steer image: " + persisted, cleanup);
            }
        }
    }

    /**
     * Delete a steer's images only when the daemon answer proves the steer was
     * never delivered. {@code no_active_turn} is a local refuse (no live turn)
     * and {@code attachment_failed} never wrote the attachments; both prove
     * nothing was injected, so the images are removed. An unconfirmed timeout
     * (or any other answer) leaves them in place.
     */
    private void maybeCleanupImagesOnDefiniteReject(
            JsonObject result, List<Path> writtenImages) {
        if (writtenImages == null || writtenImages.isEmpty()) {
            return;
        }
        SteerReceiptMapper.Outcome outcome = SteerReceiptMapper.fromDaemonResult(result);
        if (!SteerReceiptMapper.REJECTED.equals(outcome.getStatus())) {
            return;
        }
        String reason = outcome.getReason();
        if ("no_active_turn".equals(reason) || "attachment_failed".equals(reason) || "runtime_closed".equals(reason)) {
            deleteWrittenImages(writtenImages);
        }
    }

    /**
     * Get file extension from MIME type.
     */
    private String getImageExtension(String mimeType) {
        if (mimeType == null) { return ".png"; }

        switch (mimeType.toLowerCase()) {
            case "image/jpeg":
            case "image/jpg":
                return ".jpg";
            case "image/gif":
                return ".gif";
            case "image/webp":
                return ".webp";
            case "image/bmp":
                return ".bmp";
            case "image/svg+xml":
                return ".svg";
            case "image/png":
            default:
                return ".png";
        }
    }

    private String extractAssistantText(JsonObject msg) {
        if (msg == null) { return ""; }
        if (!msg.has("message") || !msg.get("message").isJsonObject()) { return ""; }

        JsonObject message = msg.getAsJsonObject("message");
        if (!message.has("content") || message.get("content").isJsonNull()) { return ""; }

        JsonElement contentEl = message.get("content");
        if (contentEl.isJsonPrimitive()) {
            return contentEl.getAsString();
        }
        if (!contentEl.isJsonArray()) {
            return "";
        }

        JsonArray arr = contentEl.getAsJsonArray();
        StringBuilder sb = new StringBuilder();
        for (JsonElement el : arr) {
            if (!el.isJsonObject()) { continue; }
            JsonObject block = el.getAsJsonObject();
            if (!block.has("type") || block.get("type").isJsonNull()) { continue; }
            String type = block.get("type").getAsString();
            if ("text".equals(type) && block.has("text") && !block.get("text").isJsonNull()) {
                if (sb.length() > 0) { sb.append("\n"); }
                sb.append(block.get("text").getAsString());
            }
        }
        return sb.toString();
    }
    /**
     * Check if Codex CLI Login provider is currently active by reading config.json directly.
     */
    private boolean isCodexCliLoginActive() {
        try {
            return CodemossSettingsService.CODEX_RUNTIME_ACCESS_CLI_LOGIN
                    .equals(this.settingsService.getCodexRuntimeAccessMode());
        } catch (Exception e) {
            LOG.debug("[Codex] Failed to check CLI login status: " + e.getMessage());
            return false;
        }
    }

    private static String resolveOwnerScope() {
        Path home = com.github.claudecodegui.util.CodexHomeResolver.resolve();
        try {
            return home.toRealPath().toString();
        } catch (java.io.IOException error) {
            return home.toString();
        }
    }

    /**
     * Returns the existing daemon bridge without starting a process.
     * Process inspection must recognize live Codex daemons before scanning for orphans.
     *
     * @return retained daemon bridge, or null if none has been created
     */
    public DaemonBridge getCurrentDaemonBridgeForInspection() {
        return this.daemonCoordinator.getCurrentDaemonBridge();
    }

    /** Stop only the app-server daemon, keeping session registries intact. */
    public void shutdownDaemon() {
        this.daemonCoordinator.shutdownDaemon();
    }

    /**
     * Stop the Codex daemon and release its app-server child.
     *
     * <p>The daemon owns the native writer and interaction registries, so
     * disposing the bridge must drain that coordinator before the legacy
     * channel process registry is cleared.</p>
     */
    @Override
    public void cleanupAllProcesses() {
        this.daemonCoordinator.shutdownDaemon();
        super.cleanupAllProcesses();
        this.activeCallbacks.clear();
        this.callbackSubscriptions.clear();
        this.runtimeSessionEpochs.clear();
        this.runtimeGenerations.clear();
        this.interactionRegistry.clear();
        CodexThreadOwnerRegistry.releaseOwner(this.bridgeOwnerId);
    }
}
