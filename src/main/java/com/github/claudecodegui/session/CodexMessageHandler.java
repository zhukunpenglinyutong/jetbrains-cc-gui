package com.github.claudecodegui.session;

import com.github.claudecodegui.handler.CodexMessageConverter;
import com.github.claudecodegui.provider.codex.CodexCliNoticeHistory;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.session.ClaudeSession.Message;
import com.github.claudecodegui.util.TokenUsageUtils;
import com.github.claudecodegui.util.TurnUsageAccumulator;
import com.github.claudecodegui.util.UsageCostCalculator;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import com.intellij.openapi.diagnostic.Logger;

import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.Set;

/**
 * Codex message callback handler.
 * Processes messages returned by Codex AI.
 * Similar to ClaudeMessageHandler but handles Codex's simpler message format,
 * primarily dealing with streaming text output.
 */
public class CodexMessageHandler implements MessageCallback {
    /**
     * log.
     */
    private static final Logger LOG = Logger.getInstance(CodexMessageHandler.class);

    /**
     * CLI providers whose bridge emits one Claude-schema {@code [USAGE]} marker per
     * model step, with cache-exclusive input and the provider's own {@code cost_usd}.
     */
    private static final Set<String> STEP_USAGE_PROVIDERS = Set.of("gemini", "opencode", "omp");

    /**
     * state.
     */
    private final SessionState state;
    private final TurnGuard turnGuard;
    private final SessionExecutionState.Turn executionTurn;
    private final Map<String, SessionExecutionState.Interaction> executionInteractions = new HashMap<>();

    @Override
    public String executionScope() {
        return executionTurn == null ? "" : executionTurn.bindingEpoch() + "/" + executionTurn.turnId();
    }
    /**
     * callback handler.
     */
    private final CallbackHandler callbackHandler;
    private final boolean reportStateErrors;
    private final String clientMessageId;
    /**
     * message merger.
     */
    private final MessageMerger messageMerger = new MessageMerger();

    /** Deltas before an adopted draft belong to the bubble, not the native item's snapshots. */
    private record NativeItem(Message message, int prefixSize) {}

    private final Map<String, NativeItem> nativeItemMessages = new HashMap<>();

    /**
     * assistant content.
     */ // Content accumulator for the current assistant message
    private final StringBuilder assistantContent = new StringBuilder();

    /**
     * current assistant message.
     */ // Current assistant message object being processed
    private Message currentAssistantMessage = null;

    /**
     * is streaming.
     */
    private boolean isStreaming = false;
    /**
     * stream ended this turn.
     */
    private boolean streamEndedThisTurn = false;

    private com.google.gson.JsonObject currentTurnContextUsage;
    private boolean awaitingFirstAssistant = true;
    private JsonObject pendingTurnUsage;

    /** Running whole-turn total of per-step [USAGE] markers, and the message showing it. */
    private final TurnUsageAccumulator stepTurnUsage = new TurnUsageAccumulator();
    private Message stepTurnUsageTarget;

    /**
     * Constructor.
     *
     * @param state state
     * @param callbackHandler callback handler
     * @since 1.0.0
     */
    public CodexMessageHandler(SessionState state, CallbackHandler callbackHandler) {
        this(state, callbackHandler, true, null, state.getTurnOwner());
    }

    /**
     * Control receivers omit duplicate error toasts while retaining turn fencing.
     */
    CodexMessageHandler(SessionState state, CallbackHandler callbackHandler, boolean reportStateErrors) {
        this(state, callbackHandler, reportStateErrors, null, state.getTurnOwner());
    }

    CodexMessageHandler(SessionState state, CallbackHandler callbackHandler, String clientMessageId) {
        this(state, callbackHandler, true, clientMessageId, state.getTurnOwner());
    }

    CodexMessageHandler(SessionState state, CallbackHandler callbackHandler, String clientMessageId, Object expectedTurnOwner) {
        this(state, callbackHandler, true, clientMessageId, expectedTurnOwner);
    }

    private CodexMessageHandler(SessionState state, CallbackHandler callbackHandler,
                                boolean reportStateErrors, String clientMessageId, Object turnOwner) {
        this.state = state;
        this.turnGuard = new TurnGuard(state, turnOwner);
        this.executionTurn = state.executionTurnForOwner(turnOwner);
        this.callbackHandler = callbackHandler;
        this.reportStateErrors = reportStateErrors;
        this.clientMessageId = clientMessageId;
    }

    /**
     * Dispatches a received stream message to the appropriate handler based on type.
     *
     * @param type Message type identifier
     * @param content Message payload content
     */
    @Override
    public void onMessage(String type, String content) {
        synchronized (state.getMessageStateLock()) {
            // Channel events outlive their turn; only their session mutations require current ownership.
            if ("codex_runtime_event".equals(type)) {
                this.handleRuntimeEvent(content);
                return;
            }
            if (!ownsBindingAndTurn()) {
                return;
            }
            // [FIX] Handle multiple message types
            observeExecution(type);
            // Codex message-service.js sends:
            // - type='assistant': contains thinking, tool_use, text
            // - type='user': contains tool_result
            LOG.debug("CodexMessageHandler.onMessage: type=" + type + ", content length=" + (content != null ? content.length() : 0));

            if ("assistant".equals(type)) {
                // Handle assistant message (thinking, tool_use, text)
                handleAssistantMessage(content);
            } else if ("user".equals(type)) {
                // Handle user message (tool_result)
                handleUserMessage(content);
            } else if ("result".equals(type)) {
                // Handle result message (usage stats, etc.)
                handleResultMessage(content);
            } else if ("session_id".equals(type)) {
                // Handle session_id/thread_id (for session recovery)
                handleSessionId(content);
            } else if ("usage".equals(type)) {
                // Gemini, OpenCode and OMP emit one [USAGE] marker per model step,
                // which handleUsage sums into turnUsage (the latest step also feeds
                // the context ring). Every other CLI provider (kimi / minimax /
                // pi / dsh / ...) sends one usage snapshot per turn, which
                // pushes the context ring directly.
                if (STEP_USAGE_PROVIDERS.contains(state.getProvider())) {
                    handleUsage(content);
                } else {
                    handleUsageMessage(content);
                }
            } else if ("context_usage".equals(type) && "gemini".equals(state.getProvider())) {
                handleGeminiContextUsage(content);
            } else if ("event_msg".equals(type)) {
                handleEventMessage(content);
            } else if ("stream_start".equals(type)) {
                handleStreamStart();
            } else if ("stream_end".equals(type)) {
                handleStreamEnd();
            } else if ("thinking_delta".equals(type)) {
                handleThinkingDelta(content);
            } else if ("content_delta".equals(type) || "content".equals(type)) {
                // Handle streaming content delta (legacy format, kept for compatibility)
                // content_delta: streaming incremental
                // content: complete content block
                handleContentDelta(content);
            } else if ("status".equals(type)) {
                if (content != null && !content.trim().isEmpty()) {
                    callbackHandler.notifyStatusMessage(content);
                }
            } else if ("message_end".equals(type)) {
                handleMessageEnd();
            } else {
                LOG.debug("CodexMessageHandler: Unhandled message type: " + type);
            }
        }
    }

    /**
     * Handle an error from the SDK.
     *
     * @param error error
     * @since 1.0.0
     */
    @Override
    public void onError(String error) {
        synchronized (state.getMessageStateLock()) {
            if (!ownsBindingAndTurn()) {
                return;
            }
            state.getExecutionState().finish(executionTurn, SessionExecutionState.Outcome.FAILED);
            clearNativeInteractions();
            isStreaming = false;
            streamEndedThisTurn = false;
            state.setError(error);
            state.setBusy(false);
            state.setLoading(false);

            state.addMessage(Message.error(error, this.clientMessageId));

            // Signal stream-end BEFORE pushing the error snapshot (mirrors the PR #1421
            // fix in ClaudeMessageHandler.onError). The webview's onStreamEnd cancels any
            // pending updateMessages rAF; pushing the error snapshot first lets that
            // cancellation drop it, so the "API request failed" bubble never renders.
            // Ending the stream first lets the subsequent snapshot land normally.
            //
            // The page starts waiting optimistically before the native stream exists.
            // Startup and writer errors must end that wait too.
            this.callbackHandler.notifyStreamEnd();
            callbackHandler.notifyMessageUpdate(state.getMessages());
            currentTurnContextUsage = null;
            resetStreamingAccumulator();
            // Controls already report the error in the transcript; a state error would also trigger a toast.
            this.callbackHandler.notifyStateChange(this.state.isBusy(), this.state.isLoading(),
                    this.reportStateErrors ? this.state.getError() : null);
        }
    }

    /**
     * Handle completion of a response turn.
     *
     * @param result result
     * @since 1.0.0
     */
    @Override
    public void onComplete(SDKResult result) {
        synchronized (state.getMessageStateLock()) {
            if (!ownsBindingAndTurn()) {
                return;
            }
            if (result == null) {
                state.getExecutionState().activity(executionTurn, SessionExecutionState.Phase.UNKNOWN);
            } else {
                state.getExecutionState().finish(executionTurn,
                        result.cancelled ? SessionExecutionState.Outcome.CANCELLED
                                : result.success ? SessionExecutionState.Outcome.SUCCEEDED : SessionExecutionState.Outcome.FAILED,
                        result.processExited);
            }
            clearNativeInteractions();
            boolean streamEndedBeforeComplete = streamEndedThisTurn;
            boolean wasStreaming = isStreaming;

            isStreaming = false;
            streamEndedThisTurn = false;
            state.setBusy(false);
            state.setLoading(false);
            state.updateLastModifiedTime();

            if (wasStreaming && !streamEndedBeforeComplete) {
                LOG.warn("Codex onComplete called without prior stream_end; forcing stream cleanup");
                callbackHandler.notifyMessageUpdate(state.getMessages());
                callbackHandler.notifyStreamEnd();
            }

            currentTurnContextUsage = null;
            resetStreamingAccumulator();
            callbackHandler.notifyStateChange(state.isBusy(), state.isLoading(), state.getError());
        }
    }

    // ===== Private methods =====

    private boolean ownsBindingAndTurn() {
        return turnGuard.ownsCurrentTurn();
    }

    private void observeExecution(String type) {
        SessionExecutionState.Phase phase = switch (type) {
            case "thinking_delta" -> SessionExecutionState.Phase.THINKING;
            case "assistant", "content", "content_delta", "user", "stream_start" -> SessionExecutionState.Phase.RUNNING;
            case "stream_end" -> SessionExecutionState.Phase.UNKNOWN;
            default -> null;
        };
        if (phase != null) {
            state.getExecutionState().activity(executionTurn, phase);
        }
    }

    private void handleRuntimeEvent(String content) {
        if (content == null || content.isBlank()) {
            return;
        }
        JsonElement parsed;
        try {
            parsed = JsonParser.parseString(content);
        } catch (JsonParseException e) {
            LOG.debug("Ignoring malformed Codex runtime event");
            return;
        }
        if (!parsed.isJsonObject()) {
            return;
        }
        JsonObject event = parsed.getAsJsonObject();
        if (this.ownsBindingAndTurn()) {
            this.observeNativeInteraction(event);
            if ("thread/settings/updated".equals(stringProperty(event, "kind"))
                    && this.state.getSessionId() != null && this.state.getSessionId().equals(stringProperty(event, "threadId"))
                    && event.has("payload") && event.get("payload").isJsonObject()) {
                String cwd = stringProperty(event.getAsJsonObject("payload"), "cwd");
                if (!this.state.isCodexCwdExplicit() && cwd != null && !cwd.isBlank()) {
                    this.state.setCwd(cwd);
                }
            }
        }
        // Preserve delivery to runtime subscribers even when the toast was shown in an earlier IDE run.
        if ("nativeWarning".equals(stringProperty(event, "kind"))
                && event.get("payload") instanceof JsonObject payload
                && "cliVersionOutdated".equals(stringProperty(payload, "method"))
                && CodexCliNoticeHistory.wasShown(stringProperty(payload, "version"), stringProperty(payload, "minimumVersion"))) {
            payload.addProperty("noticeShown", true);
            content = event.toString();
        }
        this.callbackHandler.notifyCodexRuntimeEvent(content);
    }

    private static String stringProperty(JsonObject object, String name) {
        JsonElement value = object.get(name);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString() ? value.getAsString() : null;
    }

    private void clearNativeInteractions() {
        for (SessionExecutionState.Interaction interaction : executionInteractions.values()) {
            state.getExecutionState().endInteraction(interaction);
        }
        executionInteractions.clear();
    }

    /** Blocking native requests contribute to the execution wait state; async questions do not. */
    private void observeNativeInteraction(JsonObject event) {
        String key = stringProperty(event, "interactionKey");
        String kind = stringProperty(event, "kind");
        if (key == null || key.isBlank() || kind == null) {
            return;
        }
        if ("interactionResolved".equals(kind)) {
            state.getExecutionState().endInteraction(executionInteractions.remove(key));
        } else if ("interactionRequested".equals(kind) && !executionInteractions.containsKey(key)
                && event.has("payload") && event.get("payload").isJsonObject()) {
            JsonObject payload = event.getAsJsonObject("payload");
            String method = stringProperty(payload, "method");
            if (method == null || method.isBlank()) {
                return;
            }
            JsonObject params = payload.has("params") && payload.get("params").isJsonObject()
                    ? payload.getAsJsonObject("params") : null;
            if (params != null && params.has("isBlocking") && params.get("isBlocking").isJsonPrimitive()
                    && params.get("isBlocking").getAsJsonPrimitive().isBoolean()
                    && !params.get("isBlocking").getAsBoolean()) {
                return;
            }
            SessionExecutionState.WaitReason reason = method.endsWith("requestUserInput")
                    ? SessionExecutionState.WaitReason.QUESTION : SessionExecutionState.WaitReason.PERMISSION;
            SessionExecutionState.Interaction interaction = state.getExecutionState().beginInteraction(executionTurn, reason);
            if (interaction != null) {
                executionInteractions.put(key, interaction);
            }
        }
    }


    /**
     * Handle a complete assistant message in JSON format.
     * Contains thinking, tool_use, text, and other content types.
     *
     * @param jsonContent json content
     * @since 1.0.0
     */
    private void handleAssistantMessage(String jsonContent) {
        try {
            com.google.gson.Gson gson = new com.google.gson.Gson();
            com.google.gson.JsonObject msgJson = gson.fromJson(jsonContent, com.google.gson.JsonObject.class);

            // Apply v0.1.3-codex filtering logic
            Message parsed = parseServerMessage(msgJson, Message.Type.ASSISTANT);
            if (parsed == null) {
                LOG.debug("Codex assistant message filtered out");
                return;
            }
            String nativeItemId = nativeItemId(parsed.raw);
            String itemType = stringProperty(parsed.raw, "codexItemType");
            boolean summary = MessageParser.isCompactSummaryRaw(parsed.raw);
            boolean snapshot = isAuthoritativeSnapshot(parsed.raw) && (nativeItemId != null || summary
                    || "agentMessage".equals(itemType) || "agent_message".equals(itemType));
            JsonElement content = getMessageContentElement(parsed.raw);
            // Use the same text aliases as extractMessageContent, preserving annotations.
            if ((nativeItemId != null || snapshot) && content != null && content.isJsonArray()) {
                for (JsonElement block : content.getAsJsonArray()) {
                    String type = block.isJsonObject() ? stringProperty(block.getAsJsonObject(), "type") : null;
                    if ("output_text".equals(type) || "input_text".equals(type)) {
                        block.getAsJsonObject().addProperty("type", "text");
                    }
                }
            }
            if (content != null && content.isJsonPrimitive() && content.getAsJsonPrimitive().isString()) {
                // A cumulative string has no tool boundaries. Only append its unseen suffix.
                if (isStreaming && !snapshot && nativeItemId == null && currentAssistantMessage != null
                        && !assistantContent.isEmpty() && parsed.content.startsWith(assistantContent.toString())) {
                    if (parsed.content.length() > assistantContent.length()) {
                        applyTextDeltaToRaw(parsed.content.substring(assistantContent.length()));
                    }
                } else {
                    assistantMessageObject(parsed.raw).add("content", CodexMessageConverter.convertToClaudeContentBlocks(content));
                }
            }

            NativeItem item = nativeItemMessages.get(nativeItemId);
            // A compaction summary owns a separate row even when its first block is plain text.
            if (item == null && snapshot && !summary
                    && currentAssistantMessage != null && nativeItemId(currentAssistantMessage.raw) == null) {
                int prefixSize = matchingDraftPrefix(currentAssistantMessage.raw, parsed.raw);
                if (prefixSize >= 0) {
                    // An anonymous snapshot can only own the current draft, never a shared map entry.
                    item = nativeItemId == null ? new NativeItem(currentAssistantMessage, prefixSize)
                            : rememberNativeItem(nativeItemId, currentAssistantMessage, prefixSize);
                }
            }
            if (item != null) {
                Message target = item.message();
                target.raw = snapshot ? replaceNativeSnapshot(item, parsed.raw)
                        : messageMerger.mergeAssistantMessage(target.raw, parsed.raw);
                target.content = item.prefixSize() == 0 ? parsed.content : extractMessageContent(target.raw);
                // A late compaction completion must leave a newer reply's accumulator active.
                if (!summary || currentAssistantMessage == null || currentAssistantMessage == target) {
                    currentAssistantMessage = target;
                    assistantContent.setLength(0);
                    assistantContent.append(target.content);
                }
            } else if (!snapshot && currentAssistantMessage != null
                    && (nativeItemId == null || nativeItemId(currentAssistantMessage.raw) == null)) {
                com.google.gson.JsonObject mergedRaw = messageMerger.mergeAssistantMessage(currentAssistantMessage.raw, parsed.raw);
                currentAssistantMessage.raw = mergedRaw;
                if (nativeItemId != null) {
                    rememberNativeItem(nativeItemId, currentAssistantMessage, 0);
                }
                // Rebuild cumulative streaming prose from all merged text blocks so neither
                // tool-only snapshots nor post-tool single-segment snapshots (including ones
                // carrying an unstreamed tail) wipe earlier segments from assistantContent.
                if (isStreaming && nativeItemId == null) {
                    String mergedText = extractConcatenatedTextBlocks(mergedRaw);
                    if (!mergedText.isEmpty() || assistantContent.length() == 0) {
                        currentAssistantMessage.content = mergedText;
                        assistantContent.setLength(0);
                        assistantContent.append(mergedText);
                    }
                } else {
                    currentAssistantMessage.content = parsed.content;
                    assistantContent.setLength(0);
                    assistantContent.append(parsed.content != null ? parsed.content : "");
                }
            } else {
                // The first update creates a row directly, bypassing the merger's scope handling.
                parsed.raw.remove("partial");
                state.addMessage(parsed);
                if (nativeItemId != null) {
                    rememberNativeItem(nativeItemId, parsed, 0);
                }
                currentAssistantMessage = parsed;
                assistantContent.setLength(0);
                assistantContent.append(parsed.content != null ? parsed.content : "");
            }
            applyPendingUsage();
            callbackHandler.notifyMessageUpdate(state.getMessages());

            LOG.debug("Codex assistant message synchronized with raw JSON");
        } catch (Exception e) {
            LOG.warn("Failed to parse assistant message: " + e.getMessage());
        }
    }

    /**
     * Handle a user message (primarily tool_result).
     *
     * @param jsonContent json content
     * @since 1.0.0
     */
    private void handleUserMessage(String jsonContent) {
        try {
            com.google.gson.Gson gson = new com.google.gson.Gson();
            com.google.gson.JsonObject msgJson = gson.fromJson(jsonContent, com.google.gson.JsonObject.class);

            // Apply v0.1.3-codex filtering logic
            Message parsed = parseServerMessage(msgJson, Message.Type.USER);
            if (parsed == null) {
                LOG.debug("Codex user message filtered out");
                return;
            }

            if (MessageParser.isCompactSummaryRaw(msgJson)) {
                TokenUsageUtils.clearContextUsageFromSessionMessages(state.getMessagesReference());
                if ("gemini".equals(state.getProvider()) && currentTurnContextUsage != null
                        && currentAssistantMessage != null) {
                    currentAssistantMessage.raw.add("usage", currentTurnContextUsage.deepCopy());
                }
            }

            if (!replaceOptimisticUserMessage(parsed) && !upsertNativeMessage(parsed)) {
                state.addMessage(parsed);
            }
            callbackHandler.notifyMessageUpdate(state.getMessages());

            LOG.debug("Codex user message (tool_result) added");
        } catch (Exception e) {
            LOG.warn("Failed to parse user message: " + e.getMessage());
        }
    }

    private boolean replaceOptimisticUserMessage(Message nativeMessage) {
        if (nativeMessage == null || nativeMessage.raw == null
                || !nativeMessage.raw.has("clientMessageId")
                || nativeMessage.raw.get("clientMessageId").isJsonNull()) {
            return false;
        }
        String clientMessageId = nativeMessage.raw.get("clientMessageId").getAsString();
        for (Message existing : state.getMessagesReference()) {
            if (existing.raw == null || !existing.raw.has("clientMessageId")
                    || existing.raw.get("clientMessageId").isJsonNull()) {
                continue;
            }
            if (clientMessageId.equals(existing.raw.get("clientMessageId").getAsString())) {
                this.preserveUserImages(existing.raw, nativeMessage.raw);
                existing.content = nativeMessage.content;
                existing.raw = nativeMessage.raw;
                String nativeItemId = nativeItemId(nativeMessage.raw);
                if (nativeItemId != null) {
                    rememberNativeItem(nativeItemId, existing, 0);
                }
                return true;
            }
        }
        return false;
    }

    private void preserveUserImages(JsonObject previous, JsonObject current) {
        if (!previous.has("message") || !previous.get("message").isJsonObject()
                || !current.has("message") || !current.get("message").isJsonObject()) {
            return;
        }
        JsonObject oldMessage = previous.getAsJsonObject("message");
        JsonObject newMessage = current.getAsJsonObject("message");
        if (!oldMessage.has("content") || !oldMessage.get("content").isJsonArray()) {
            return;
        }
        JsonArray content = newMessage.has("content") && newMessage.get("content").isJsonArray()
                ? newMessage.getAsJsonArray("content") : new JsonArray();
        JsonArray combined = new JsonArray();
        for (JsonElement block : oldMessage.getAsJsonArray("content")) {
            if (block.isJsonObject() && block.getAsJsonObject().has("type")
                    && "image".equals(block.getAsJsonObject().get("type").getAsString())) {
                combined.add(block.deepCopy());
            }
        }
        if (combined.isEmpty()) {
            return;
        }
        for (JsonElement block : content) {
            if (!block.isJsonObject() || !block.getAsJsonObject().has("type")
                    || !Set.of("image", "localImage", "local_image").contains(
                            block.getAsJsonObject().get("type").getAsString())) {
                combined.add(block.deepCopy());
            }
        }
        newMessage.add("content", combined);
    }

    /** Upsert a native item that arrived without a matching optimistic bubble. */
    private boolean upsertNativeMessage(Message nativeMessage) {
        String nativeItemId = nativeItemId(nativeMessage.raw);
        if (nativeItemId == null) {
            return false;
        }
        NativeItem item = nativeItemMessages.get(nativeItemId);
        if (item == null) {
            rememberNativeItem(nativeItemId, nativeMessage, 0);
            return false;
        }
        Message existing = item.message();
        existing.content = nativeMessage.content;
        existing.raw = isAuthoritativeSnapshot(nativeMessage.raw)
                ? nativeMessage.raw : messageMerger.mergeAssistantMessage(existing.raw, nativeMessage.raw);
        return true;
    }

    private static int matchingDraftPrefix(JsonObject draft, JsonObject snapshot) {
        if (MessageParser.isCompactSummaryRaw(draft)) {
            return -1;
        }
        if (draft == null) {
            return 0;
        }
        for (String field : Set.of("codexThreadId", "codexTurnId")) {
            String id = stringProperty(draft, field);
            String incomingId = stringProperty(snapshot, field);
            if (id != null && incomingId != null && !id.equals(incomingId)) {
                return -1;
            }
        }
        JsonArray previous = MessageStructure.findContentArray(draft);
        JsonArray incoming = MessageStructure.findContentArray(snapshot);
        if (previous == null || previous.isEmpty()) {
            return 0;
        }
        // A completed anonymous answer can be replayed, but a different item starts its own row.
        if (isFinalNativeItem(draft)) {
            if (!isFinalNativeItem(snapshot) || snapshot.has("codexItemId") || incoming == null || incoming.isEmpty()) {
                return -1;
            }
            int prefix = previous.size() - incoming.size();
            return prefix >= 0 && previous.asList().subList(prefix, previous.size()).equals(incoming.asList()) ? prefix : -1;
        }
        JsonElement tail = previous.get(previous.size() - 1);
        if (!tail.isJsonObject() || incoming == null || incoming.isEmpty() || !incoming.get(0).isJsonObject()) {
            return -1;
        }
        JsonElement type = tail.getAsJsonObject().get("type");
        if (type == null || !type.isJsonPrimitive() || !Set.of("text", "thinking").contains(type.getAsString())) {
            return -1;
        }
        return type.equals(incoming.get(0).getAsJsonObject().get("type")) ? previous.size() - 1 : -1;
    }

    private static JsonObject replaceNativeSnapshot(NativeItem item, JsonObject snapshot) {
        JsonObject previous = item.message().raw;
        JsonArray incoming = MessageStructure.findContentArray(snapshot);
        if (item.prefixSize() > 0 && incoming != null) {
            JsonArray blocks = MessageStructure.findContentArray(previous);
            incoming.asList().addAll(0, blocks.asList().subList(0, item.prefixSize()));
        }
        // token_count and result are turn events, independent of item snapshots.
        for (String field : Set.of("usage", "turnUsage", "turnCostUsd")) {
            if (previous != null && previous.has(field) && !snapshot.has(field)) {
                snapshot.add(field, previous.get(field).deepCopy());
            }
        }
        return snapshot;
    }

    private NativeItem rememberNativeItem(String nativeItemId, Message message, int prefixSize) {
        NativeItem item = new NativeItem(message, prefixSize);
        nativeItemMessages.put(nativeItemId, item);
        if (nativeItemMessages.size() > 2048) {
            Iterator<String> iterator = nativeItemMessages.keySet().iterator();
            iterator.next();
            iterator.remove();
        }
        return item;
    }

    private String nativeItemId(JsonObject raw) {
        if (raw == null || !raw.has("codexItemId") || raw.get("codexItemId").isJsonNull()) {
            return null;
        }
        String value = raw.get("codexItemId").getAsString();
        if (value.isBlank()) {
            return null;
        }
        // The bridge keeps this identity stable when a start item precedes
        // native turn discovery, so completion updates the original boundary.
        if (raw.has("uuid") && raw.get("uuid").isJsonPrimitive()) {
            return raw.get("codexThreadId") + ":" + raw.get("uuid").getAsString();
        }
        return raw.has("codexThreadId") && raw.has("codexTurnId")
                ? raw.get("codexThreadId") + ":" + raw.get("codexTurnId") + ":" + value : value;
    }

    private static boolean isFinalNativeItem(JsonObject raw) {
        return raw != null && raw.get("codexAuthoritative") instanceof JsonPrimitive flag && flag.getAsBoolean();
    }

    private static boolean isAuthoritativeSnapshot(JsonObject raw) {
        return isFinalNativeItem(raw)
                || (raw != null && raw.get("codexSnapshot") instanceof JsonPrimitive flag && flag.getAsBoolean());
    }

    /**
     * Handle the session_id (Codex thread ID) for session recovery.
     *
     * @param threadId thread id
     * @since 1.0.0
     */
    private void handleSessionId(String threadId) {
        if (threadId != null && !threadId.trim().isEmpty()) {
            state.setSessionId(threadId);
            callbackHandler.notifySessionIdReceived(threadId);
            LOG.info("Captured Codex thread ID: " + threadId);
        }
    }

    /**
     * Handle the result message containing usage statistics.
     *
     * @param jsonContent json content
     * @since 1.0.0
     */
    private void handleResultMessage(String jsonContent) {
        try {
            com.google.gson.Gson gson = new com.google.gson.Gson();
            com.google.gson.JsonObject msgJson = gson.fromJson(jsonContent, com.google.gson.JsonObject.class);
            if (msgJson == null || !msgJson.has("usage") || !msgJson.get("usage").isJsonObject()) {
                return;
            }

            com.google.gson.JsonObject usage = msgJson.getAsJsonObject("usage");
            // The result message carries the turn.completed usage, which covers exactly
            // one turn but counts cached tokens inside input_tokens (OpenAI convention).
            // Normalize to the Claude usage schema (input excludes cache) and stamp it
            // as turnUsage for the per-turn token display in the webview.
            com.google.gson.JsonObject turnUsage = buildTurnUsage(usage);
            // turn.completed usage is per-turn accounting only. Some Codex SDK
            // versions expose session-cumulative values here, and the result never
            // carries the authoritative context window. Only token_count may update
            // the top-level context snapshot.
            boolean updated = attachUsageToLastAssistant(currentTurnContextUsage, turnUsage);
            if (updated) {
                callbackHandler.notifyMessageUpdate(state.getMessages());
                LOG.info("Codex usage applied from result message");
            } else {
                LOG.debug("Codex usage received but no assistant message to attach");
            }
        } catch (Exception e) {
            LOG.debug("Failed to parse Codex result message: " + e.getMessage());
        }
    }

    /**
     * Build a whole-turn usage object in the Claude usage schema from a Codex usage
     * object whose input_tokens include cached tokens.
     *
     * @param usage usage in ai-bridge Claude-compatible format (input includes cache)
     * @return turn usage with input_tokens excluding cache, cache fields separate
     * @since 1.0.0
     */
    private static com.google.gson.JsonObject buildTurnUsage(com.google.gson.JsonObject usage) {
        int input = readInt(usage, "input_tokens");
        int output = readInt(usage, "output_tokens");
        int cacheRead = readInt(usage, "cache_read_input_tokens", "cached_input_tokens");
        com.google.gson.JsonObject turnUsage = new com.google.gson.JsonObject();
        turnUsage.addProperty("input_tokens", Math.max(0, input - cacheRead));
        turnUsage.addProperty("cache_creation_input_tokens", 0);
        turnUsage.addProperty("cache_read_input_tokens", cacheRead);
        turnUsage.addProperty("output_tokens", output);
        return turnUsage;
    }

    private static int readInt(com.google.gson.JsonObject json, String... keys) {
        for (String key : keys) {
            if (json.has(key) && !json.get(key).isJsonNull()) {
                return Math.max(0, json.get(key).getAsInt());
            }
        }
        return 0;
    }

    /**
     * Handle a per-step usage marker ([USAGE] → onMessage("usage", json)).
     *
     * <p>Gemini, OpenCode, and OMP emit one marker per model step. The latest step is the current
     * context snapshot ({@code message.usage}, read by the context ring); the steps
     * of a turn are summed into {@code turnUsage} for the message footer.</p>
     *
     * <p>Gemini marks delayed earlier steps with {@code contextSnapshot: false};
     * those markers affect only the turn total, keeping the newer context snapshot.</p>
     *
     * <p>Only providers with a verified per-model-step usage contract are accepted.
     *
     * <p>The gemini payload is the canonical claude-shape usage (input_tokens /
     * output_tokens / cache_creation_input_tokens / cache_read_input_tokens,
     * plus an additive thinking_tokens). Its counters are stored as reported: the provider's
     * input figure is reported cache-exclusive, so the codex buildTurnUsage
     * normalization (input includes cache → subtract cacheRead) must NOT be
     * applied here. thinking_tokens passes through for the per-turn display
     * but is never part of the context-ring math.
     *
     * <p>A payload with no non-zero displayable figure is ignored entirely:
     * stamping it would record a genuinely free turn, which would be a lie.
     *
     * @param jsonContent canonical usage JSON
     */
    private void handleUsage(String jsonContent) {
        if (jsonContent == null || jsonContent.isEmpty()) {
            return;
        }
        String provider = this.state.getProvider();
        if (provider == null || !STEP_USAGE_PROVIDERS.contains(provider)) {
            LOG.debug("Usage marker dropped (provider '" + provider
                    + "' is not vetted for [USAGE]): " + jsonContent);
            return;
        }
        try {
            com.google.gson.JsonObject usage = new com.google.gson.Gson().fromJson(jsonContent, com.google.gson.JsonObject.class);
            if (usage == null || !hasPositiveDisplayableFigure(usage)) {
                LOG.debug("Usage marker ignored (no reported figures): " + jsonContent);
                return;
            }

            // A turn whose text arrives only via the result-fallback delta (or an
            // ERROR turn with no text) has no current assistant message yet — create
            // THIS turn's message instead of letting the marker fall onto the
            // previous turn's bubble (or vanish on the first turn). A fallback
            // content_delta later in the same turn then fills this message.
            this.ensureCurrentAssistantMessageExists();
            Message target = this.currentAssistantMessage;
            // A delayed earlier step contributes to the turn total without
            // replacing the newer context snapshot already shown to the user.
            // The flag is transport-only, so strip it before storing the usage.
            JsonElement snapshotFlag = "gemini".equals(provider) ? usage.remove("contextSnapshot") : null;
            boolean contextSnapshot = !(snapshotFlag != null && snapshotFlag.isJsonPrimitive()
                    && snapshotFlag.getAsJsonPrimitive().isBoolean() && !snapshotFlag.getAsBoolean());
            if ("gemini".equals(provider) && TokenUsageUtils.extractContextTokens(usage, provider) <= 0) {
                contextSnapshot = false;
            }
            if (contextSnapshot) {
                // An authoritative Gemini step supersedes any earlier ACP context snapshot.
                if ("gemini".equals(provider)) {
                    currentTurnContextUsage = usage.deepCopy();
                    target.raw.remove("usage");
                }
                assistantMessageObject(target.raw).add("usage", usage.deepCopy());
            }
            this.stampStepIntoTurnUsage(target, usage);
            if (contextSnapshot) {
                this.notifyContextUsageFromStep(usage);
            }
            this.callbackHandler.notifyMessageUpdate(this.state.getMessages());
        } catch (Exception e) {
            LOG.debug("Usage marker parse skipped: " + e.getMessage());
        }
    }

    /**
     * Add one step to the running turn total and keep it on a single message, so a
     * turn whose steps land on different messages still shows one footer total.
     */
    private void stampStepIntoTurnUsage(Message target, com.google.gson.JsonObject stepUsage) {
        stepTurnUsage.add(stepUsage);
        if (stepTurnUsageTarget != null && stepTurnUsageTarget != target && stepTurnUsageTarget.raw != null) {
            stepTurnUsageTarget.raw.remove("turnUsage");
            stepTurnUsageTarget.raw.remove("turnCostUsd");
        }
        stepTurnUsageTarget = target;
        target.raw.add("turnUsage", stepTurnUsage.snapshot());
        Double turnCostUsd = stepTurnUsage.turnCostUsd(state.getProvider(), state.getModel());
        if (turnCostUsd != null) {
            target.raw.addProperty("turnCostUsd", turnCostUsd);
        } else {
            target.raw.remove("turnCostUsd");
        }
    }

    private void handleGeminiContextUsage(String content) {
        try {
            JsonObject context = JsonParser.parseString(content).getAsJsonObject();
            JsonElement usedValue = context.get("used");
            JsonElement sizeValue = context.get("size");
            if (usedValue == null || !usedValue.isJsonPrimitive() || !usedValue.getAsJsonPrimitive().isNumber()
                    || sizeValue == null || !sizeValue.isJsonPrimitive() || !sizeValue.getAsJsonPrimitive().isNumber()) {
                return;
            }
            int used = usedValue.getAsBigDecimal().intValueExact();
            int size = sizeValue.getAsBigDecimal().intValueExact();
            if (used > 0 && size > 0) {
                // Replays and the final coalesced update read root usage. Do not put ACP
                // occupancy in message.usage, which the UI can sum as billable steps.
                ensureCurrentAssistantMessageExists();
                JsonObject snapshot = new JsonObject();
                snapshot.addProperty("input_tokens", used);
                snapshot.addProperty("model_context_window", size);
                currentTurnContextUsage = snapshot;
                currentAssistantMessage.raw.add("usage", snapshot.deepCopy());
                callbackHandler.notifyMessageUpdate(state.getMessages());
                callbackHandler.notifyUsageUpdate(used, size);
            }
        } catch (RuntimeException e) {
            LOG.debug("Gemini ACP context usage could not be parsed", e);
        }
    }

    private String extractConcatenatedTextBlocks(JsonObject raw) {
        if (raw == null) {
            return "";
        }
        JsonElement contentEl = getMessageContentElement(raw);
        if (contentEl == null || !contentEl.isJsonArray()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (JsonElement el : contentEl.getAsJsonArray()) {
            if (!el.isJsonObject()) {
                continue;
            }
            JsonObject block = el.getAsJsonObject();
            if (block.has("type") && !block.get("type").isJsonNull()
                    && "text".equals(block.get("type").getAsString())
                    && block.has("text") && !block.get("text").isJsonNull()) {
                sb.append(block.get("text").getAsString());
            }
        }
        return sb.toString();
    }

    private void notifyContextUsageFromStep(com.google.gson.JsonObject stepUsage) {
        int used = TokenUsageUtils.extractContextTokens(stepUsage, state.getProvider());
        if (used <= 0) {
            return;
        }
        int fallbackMax = com.github.claudecodegui.handler.provider.ModelProviderHandler
                .resolveContextLimit(state.getProvider(), state.getModel(), state.getCwd());
        int maxTokens = TokenUsageUtils.extractMaxTokens(stepUsage, fallbackMax);
        LOG.info("CLI [USAGE] context ring: used=" + used + " max=" + maxTokens
                + " model=" + state.getModel());
        callbackHandler.notifyUsageUpdate(used, maxTokens);
    }

    private static boolean hasPositiveDisplayableFigure(com.google.gson.JsonObject usage) {
        String[] displayableKeys = {
            "input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "total_tokens"
        };
        for (String key : displayableKeys) {
            JsonElement value = usage.get(key);
            if (value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber()
                    && value.getAsLong() > 0) {
                return true;
            }
        }
        return false;
    }

    private static com.google.gson.JsonObject assistantMessageObject(com.google.gson.JsonObject raw) {
        if (!raw.has("message") || !raw.get("message").isJsonObject()) {
            com.google.gson.JsonObject messageObj = new com.google.gson.JsonObject();
            messageObj.add("content", new JsonArray());
            raw.add("message", messageObj);
        }
        return raw.getAsJsonObject("message");
    }

    /**
     * Handle event_msg containing token_count and other events.
     *
     * @param jsonContent json content
     * @since 1.0.0
     */
    private void handleEventMessage(String jsonContent) {
        try {
            com.google.gson.Gson gson = new com.google.gson.Gson();
            com.google.gson.JsonObject msgJson = gson.fromJson(jsonContent, com.google.gson.JsonObject.class);
            if (msgJson == null || !msgJson.has("payload") || !msgJson.get("payload").isJsonObject()) {
                return;
            }

            com.google.gson.JsonObject payload = msgJson.getAsJsonObject("payload");
            if (!payload.has("type") || !"token_count".equals(payload.get("type").getAsString())) {
                return;
            }

            if (!payload.has("info") || payload.get("info").isJsonNull() || !payload.get("info").isJsonObject()) {
                return;
            }

            com.google.gson.JsonObject info = payload.getAsJsonObject("info");
            if (!info.has("last_token_usage") || !info.get("last_token_usage").isJsonObject()) {
                // total_token_usage is cumulative across the whole session and can
                // exceed the active model window. It is valid only for Node-side
                // per-turn delta calculation, never as the current-context numerator.
                LOG.debug("Ignoring Codex token_count without last_token_usage");
                return;
            }
            com.google.gson.JsonObject contextUsage = info.getAsJsonObject("last_token_usage");

            int inputTokens = readInt(contextUsage, "input_tokens");
            int outputTokens = readInt(contextUsage, "output_tokens");
            int cachedInputTokens = readInt(contextUsage, "cached_input_tokens");

            com.google.gson.JsonObject usage = new com.google.gson.JsonObject();
            usage.addProperty("input_tokens", inputTokens);
            usage.addProperty("output_tokens", outputTokens);
            usage.addProperty("cache_read_input_tokens", cachedInputTokens);
            usage.addProperty("cache_creation_input_tokens", 0);
            int modelContextWindow = readInt(info, "model_context_window");
            if (modelContextWindow > 0) {
                usage.addProperty("model_context_window", modelContextWindow);
            }
            currentTurnContextUsage = usage.deepCopy();

            // token_count is not turn-scoped, so never stamp it as turnUsage. The latest
            // token usage is used for the context status; cumulative totals are ignored.
            boolean updated = attachUsageToLastAssistant(usage, null);
            if (updated) {
                callbackHandler.notifyMessageUpdate(state.getMessages());
                LOG.debug("Codex token_count applied: input=" + inputTokens + ", output=" + outputTokens + ", cached=" + cachedInputTokens);
            } else {
                LOG.debug("Codex token_count received but no assistant message to attach");
            }
        } catch (Exception e) {
            LOG.debug("Failed to parse Codex event_msg: " + e.getMessage());
        }
    }

    private void applyPendingUsage() {
        if (!awaitingFirstAssistant) {
            return;
        }
        awaitingFirstAssistant = false;
        if (currentTurnContextUsage != null || pendingTurnUsage != null) {
            attachUsageToLastAssistant(currentTurnContextUsage, pendingTurnUsage);
            pendingTurnUsage = null;
        }
    }

    /**
     * Attach usage data to the last assistant message's raw field.
     * The top-level usage field feeds the context-usage status bar; the optional
     * turnUsage field feeds the per-turn token display in the webview.
     *
     * @param usage usage for the status bar (top-level usage field)
     * @param turnUsage whole-turn usage in Claude schema, or null to skip
     * @return boolean
     * @since 1.0.0
     */
    private boolean attachUsageToLastAssistant(com.google.gson.JsonObject usage, com.google.gson.JsonObject turnUsage) {
        // token_count and result can both precede the first item. Never update the previous turn.
        if (awaitingFirstAssistant) {
            if (turnUsage != null) {
                pendingTurnUsage = turnUsage;
            }
            return false;
        }
        java.util.List<Message> messages = state.getMessagesReference();
        for (int i = messages.size() - 1; i >= 0; i--) {
            Message msg = messages.get(i);
            if (msg.type == Message.Type.ASSISTANT && msg.raw != null) {
                if (usage != null) {
                    msg.raw.add("usage", usage);
                }
                if (turnUsage != null) {
                    msg.raw.add("turnUsage", turnUsage);
                    Double turnCostUsd = UsageCostCalculator.calculateTurnCostUsd("codex", turnUsage, state.getModel());
                    if (turnCostUsd != null) {
                        msg.raw.addProperty("turnCostUsd", turnCostUsd);
                    }
                }
                return true;
            }
        }
        return false;
    }

    /**
     * Parse a server message with full filtering and parsing logic (ported from v0.1.3-codex).
     *
     * @param msg msg
     * @param messageType message type
     * @return message
     * @since 1.0.0
     */
    private Message parseServerMessage(com.google.gson.JsonObject msg, Message.Type messageType) {
        // Checkpoints quote earlier conversation content; command tags inside a
        // summary are data and must not be filtered as a fresh user instruction.
        if (messageType == Message.Type.USER && msg.has("isCompactSummary")
                && !msg.get("isCompactSummary").isJsonNull() && msg.get("isCompactSummary").getAsBoolean()) {
            return new Message(messageType, this.extractMessageContent(msg), msg);
        }
        if (isMetaMessage(msg)) {
            return null;
        }
        if (isFilteredCommandMessage(msg, messageType)) {
            return null;
        }

        String content = extractMessageContent(msg);
        if (messageType == Message.Type.USER) {
            return buildUserMessage(msg, content);
        }

        Message result = new Message(messageType, content != null ? content : "");
        result.raw = msg;
        return result;
    }

    private boolean isMetaMessage(com.google.gson.JsonObject msg) {
        return msg.has("isMeta") && msg.get("isMeta").getAsBoolean();
    }

    /**
     * Detect Codex internal command messages that must not be shown to the user.
     * Codex prepends instruction blocks to user input; strip them before checking command tags
     * so those hidden blocks do not mask the user's real message.
     * Only filter user messages - assistant messages may contain these tags in code examples.
     */
    private boolean isFilteredCommandMessage(com.google.gson.JsonObject msg, Message.Type messageType) {
        // Only filter user messages - assistant messages may contain command tags in code examples
        if (messageType != Message.Type.USER) {
            return false;
        }

        if (!msg.has("message") || !msg.get("message").isJsonObject()) {
            return false;
        }
        com.google.gson.JsonObject message = msg.getAsJsonObject("message");
        if (!message.has("content")) {
            return false;
        }

        String contentStr = extractFirstTextContent(message.get("content"));
        if (contentStr == null) {
            return false;
        }

        String filterContent = CodexMessageConverter.stripSystemTags(contentStr);
        boolean hasCommandMessage = contentStr.contains("<command-message>")
            && contentStr.contains("</command-message>");
        if (hasCommandMessage) {
            return false;
        }
        return filterContent.contains("<command-name>")
            || filterContent.contains("<local-command-stdout>")
            || filterContent.contains("<local-command-stderr>")
            || filterContent.contains("<command-args>");
    }

    private String extractFirstTextContent(com.google.gson.JsonElement contentElement) {
        if (contentElement.isJsonPrimitive()) {
            return contentElement.getAsString();
        }
        if (!contentElement.isJsonArray()) {
            return null;
        }
        com.google.gson.JsonArray contentArray = contentElement.getAsJsonArray();
        for (int i = 0; i < contentArray.size(); i++) {
            com.google.gson.JsonElement element = contentArray.get(i);
            if (!element.isJsonObject()) {
                continue;
            }
            com.google.gson.JsonObject block = element.getAsJsonObject();
            if (block.has("type") && "text".equals(block.get("type").getAsString())
                && block.has("text")) {
                return block.get("text").getAsString();
            }
        }
        return null;
    }

    private Message buildUserMessage(com.google.gson.JsonObject msg, String content) {
        boolean hasToolResult = containsToolResult(msg);
        JsonArray imageBlocks = new JsonArray();
        if (!hasToolResult) {
            imageBlocks = collectUserImageBlocks(msg, content);
            content = CodexMessageConverter.stripSystemTags(content);
            if ((content != null && !content.trim().isEmpty()) || imageBlocks.size() > 0) {
                rewriteUserRawContent(msg, content, imageBlocks);
            }
        }
        if (content == null || content.trim().isEmpty()) {
            if (imageBlocks.size() > 0) {
                Message result = new Message(Message.Type.USER, "");
                result.raw = msg;
                return result;
            }
            if (hasToolResult) {
                Message result = new Message(Message.Type.USER, "[tool_result]");
                result.raw = msg;
                return result;
            }
            return null;
        }

        Message result = new Message(Message.Type.USER, content);
        result.raw = msg;
        return result;
    }

    /**
     * Extract message content (ported from v0.1.3-codex).
     *
     * @param msg msg
     * @return string
     * @since 1.0.0
     */
    private String extractMessageContent(com.google.gson.JsonObject msg) {
        if (!msg.has("message")) {
            // Try to get content directly from the top level (some message formats may differ)
            if (msg.has("content")) {
                return extractContentFromElement(msg.get("content"));
            }
            return "";
        }

        com.google.gson.JsonObject message = msg.getAsJsonObject("message");
        if (!message.has("content") || message.get("content").isJsonNull()) {
            return "";
        }

        // Get the content element
        com.google.gson.JsonElement contentElement = message.get("content");
        return extractContentFromElement(contentElement);
    }

    /**
     * Extract content from a JsonElement (ported from v0.1.3-codex).
     *
     * @param contentElement content element
     * @return string
     * @since 1.0.0
     */
    private String extractContentFromElement(com.google.gson.JsonElement contentElement) {
        // String format
        if (contentElement.isJsonPrimitive()) {
            return contentElement.getAsString();
        }

        // Array format
        if (contentElement.isJsonArray()) {
            com.google.gson.JsonArray contentArray = contentElement.getAsJsonArray();
            StringBuilder sb = new StringBuilder();
            boolean hasContent = false;

            for (int i = 0; i < contentArray.size(); i++) {
                com.google.gson.JsonElement element = contentArray.get(i);
                if (element.isJsonObject()) {
                    com.google.gson.JsonObject block = element.getAsJsonObject();
                    String blockType = (block.has("type") && !block.get("type").isJsonNull())
                        ? block.get("type").getAsString()
                        : null;

                    // Handle different content block types
                    if (("text".equals(blockType) || "input_text".equals(blockType) || "output_text".equals(blockType))
                            && block.has("text") && !block.get("text").isJsonNull()) {
                        String text = block.get("text").getAsString();
                        if (sb.length() > 0) {
                            sb.append("\n");
                        }
                        sb.append(text);
                        hasContent = true;
                    } else if ("tool_use".equals(blockType)) {
                        // Skip tool_use, don't display tool usage text
                    } else if ("tool_result".equals(blockType)) {
                        // Tool result - skip display as it provides no direct value to the user
                        // and is typically long and already reflected in the assistant's response
                    } else if ("thinking".equals(blockType)) {
                        // Skip thinking block, don't display fixed text
                    } else if ("image".equals(blockType)) {
                        // Skip image block, don't display fixed text
                    }
                } else if (element.isJsonPrimitive()) {
                    // In some cases, array elements may be plain strings
                    String text = element.getAsString();
                    if (text != null && !text.trim().isEmpty()) {
                        if (sb.length() > 0) {
                            sb.append("\n");
                        }
                        sb.append(text);
                        hasContent = true;
                    }
                }
            }

            return sb.toString();
        }

        // Object format (special cases)
        if (contentElement.isJsonObject()) {
            com.google.gson.JsonObject contentObj = contentElement.getAsJsonObject();
            // Try to extract the text field
            if (contentObj.has("text") && !contentObj.get("text").isJsonNull()) {
                return contentObj.get("text").getAsString();
            }
            LOG.warn("Content is an object but has no 'text' field: " + contentObj.toString());
        }

        return "";
    }

    /**
     * Check whether a server message contains a tool_result block.
     *
     * @param msg msg
     * @return boolean
     * @since 1.0.0
     */
    private boolean containsToolResult(com.google.gson.JsonObject msg) {
        com.google.gson.JsonElement contentElement = getMessageContentElement(msg);
        if (contentElement == null || !contentElement.isJsonArray()) {
            return false;
        }

        com.google.gson.JsonArray contentArray = contentElement.getAsJsonArray();
        for (int i = 0; i < contentArray.size(); i++) {
            com.google.gson.JsonElement element = contentArray.get(i);
            if (element.isJsonObject()) {
                com.google.gson.JsonObject block = element.getAsJsonObject();
                if (block.has("type") && "tool_result".equals(block.get("type").getAsString())) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Replace raw user content with the visible text only.
     *
     * @param msg msg
     * @param content visible content
     * @since 1.0.0
     */
    private void rewriteUserRawContent(com.google.gson.JsonObject msg, String content, JsonArray imageBlocks) {
        JsonArray contentBlocks = CodexMessageConverter.userContentBlocks(imageBlocks, content);

        if (msg.has("message") && msg.get("message").isJsonObject()) {
            msg.getAsJsonObject("message").add("content", contentBlocks);
        } else {
            msg.add("content", contentBlocks);
        }
    }

    private JsonArray collectUserImageBlocks(com.google.gson.JsonObject msg, String originalContent) {
        JsonArray imageBlocks = new JsonArray();
        JsonArray contentArray = CodexMessageConverter.convertToClaudeContentBlocks(this.getMessageContentElement(msg));
        for (JsonElement element : contentArray) {
            if (element.isJsonObject()) {
                JsonObject block = element.getAsJsonObject();
                if (block.has("type") && "image".equals(block.get("type").getAsString())
                        && block.has("src") && !block.get("src").getAsString().isBlank()) {
                    imageBlocks.add(block);
                }
            }
        }
        JsonArray restoredImages = CodexMessageConverter.restoreCodexImagePlaceholderBlocks(originalContent);
        for (JsonElement restoredImage : restoredImages) {
            imageBlocks.add(restoredImage);
        }
        return imageBlocks;
    }

    /**
     * Get the content element from either nested or top-level Codex message shapes.
     *
     * @param msg msg
     * @return element
     * @since 1.0.0
     */
    private com.google.gson.JsonElement getMessageContentElement(com.google.gson.JsonObject msg) {
        if (msg.has("message") && msg.get("message").isJsonObject()) {
            com.google.gson.JsonObject message = msg.getAsJsonObject("message");
            if (message.has("content") && !message.get("content").isJsonNull()) {
                return message.get("content");
            }
        }
        if (msg.has("content") && !msg.get("content").isJsonNull()) {
            return msg.get("content");
        }
        return null;
    }

    /**
     * Handle content delta in streaming mode.
     *
     * @param content content
     * @since 1.0.0
     */
    private void handleContentDelta(String content) {
        // Empty content check (compatible with v0.1.3-codex)
        if (content == null || content.isEmpty()) {
            return;
        }

        ensureAssistantForDelta("text");
        assistantContent.append(content);
        currentAssistantMessage.content = assistantContent.toString();
        applyTextDeltaToRaw(content);

        callbackHandler.notifyContentDelta(content);
        callbackHandler.notifyMessageUpdate(state.getMessages());
    }

    /**
     * Handle thinking delta in streaming mode.
     *
     * @param content content
     * @since 1.0.0
     */
    private void handleThinkingDelta(String content) {
        if (content == null || content.isEmpty()) {
            return;
        }

        ensureAssistantForDelta("thinking");
        applyThinkingDeltaToRaw(content);
        callbackHandler.notifyThinkingDelta(content);
    }

    private void ensureAssistantForDelta(String type) {
        // An ID-less delta can continue an open native item, but must not edit a preceding tool.
        JsonObject raw = currentAssistantMessage == null ? null : currentAssistantMessage.raw;
        if (nativeItemId(raw) != null || isAuthoritativeSnapshot(raw)) {
            JsonArray blocks = MessageStructure.findContentArray(raw);
            JsonElement tail = blocks == null || blocks.isEmpty() ? null : blocks.get(blocks.size() - 1);
            if (MessageParser.isCompactSummaryRaw(raw)
                    || (tail != null && tail.isJsonObject() && !type.equals(stringProperty(tail.getAsJsonObject(), "type")))
                    || isFinalNativeItem(raw)) {
                resetStreamingAccumulator();
            }
        }
        ensureCurrentAssistantMessageExists();
    }

    /**
     * Ensure an assistant message exists for streaming raw updates.
     *
     * @since 1.0.0
     */
    private void ensureCurrentAssistantMessageExists() {
        if (currentAssistantMessage == null) {
            currentAssistantMessage = new Message(Message.Type.ASSISTANT, "", createAssistantRawShell());
            state.addMessage(currentAssistantMessage);
            applyPendingUsage();
        } else {
            ensureAssistantRaw(currentAssistantMessage);
        }
    }

    private static void ensureAssistantRaw(Message target) {
        if (target.raw == null) {
            target.raw = createAssistantRawShell();
        }
    }

    private static com.google.gson.JsonObject createAssistantRawShell() {
        com.google.gson.JsonObject raw = new com.google.gson.JsonObject();
        raw.addProperty("type", "assistant");
        com.google.gson.JsonObject messageObj = new com.google.gson.JsonObject();
        messageObj.add("content", new com.google.gson.JsonArray());
        raw.add("message", messageObj);
        return raw;
    }

    /**
     * Find or append a trailing block of {@code blockType} ({@code "text"} or {@code "thinking"})
     * in {@code currentAssistantMessage.raw}, starting a new block whenever a tool or opposite
     * block precedes it.
     */
    private JsonObject findOrAppendTrailingRawBlock(String blockType) {
        JsonObject message = assistantMessageObject(currentAssistantMessage.raw);
        JsonArray content = message.has("content") && message.get("content").isJsonArray()
                ? message.getAsJsonArray("content")
                : new JsonArray();

        JsonObject target = null;
        if (content.size() > 0) {
            JsonElement last = content.get(content.size() - 1);
            if (last.isJsonObject()) {
                JsonObject block = last.getAsJsonObject();
                if (block.has("type") && !block.get("type").isJsonNull()
                        && blockType.equals(block.get("type").getAsString())) {
                    target = block;
                }
            }
        }

        if (target == null) {
            target = new JsonObject();
            target.addProperty("type", blockType);
            if ("thinking".equals(blockType)) {
                target.addProperty("thinking", "");
            }
            target.addProperty("text", "");
            content.add(target);
        }

        message.add("content", content);
        return target;
    }

    /**
     * Append streamed text to the trailing {@code text} block of {@code currentAssistantMessage.raw},
     * creating a new block whenever a tool call or thinking block precedes it.
     */
    private void applyTextDeltaToRaw(String delta) {
        JsonObject target = findOrAppendTrailingRawBlock("text");
        String existing = target.has("text") && !target.get("text").isJsonNull()
                ? target.get("text").getAsString()
                : "";
        target.addProperty("text", existing + delta);
    }

    /**
     * Append thinking delta to the current assistant raw block.
     *
     * @param delta delta
     * @since 1.0.0
     */
    private void applyThinkingDeltaToRaw(String delta) {
        JsonObject target = findOrAppendTrailingRawBlock("thinking");
        String existing = target.has("thinking") && !target.get("thinking").isJsonNull()
                ? target.get("thinking").getAsString()
                : "";
        String next = existing + delta;
        target.addProperty("thinking", next);
        target.addProperty("text", next);
    }

    /**
     * Handle Stream Start
     *
     * @since 1.0.0
     */
    private void handleStreamStart() {
        // A newly bound Codex operation can report usage before turn/started.
        if (!awaitingFirstAssistant || isStreaming || streamEndedThisTurn) {
            currentTurnContextUsage = null;
            resetStreamingAccumulator();
        }
        isStreaming = true;
        streamEndedThisTurn = false;
        awaitingFirstAssistant = true;
        stepTurnUsage.reset();
        stepTurnUsageTarget = null;
        callbackHandler.notifyStreamStart();
        LOG.debug("Codex stream started");
    }

    /**
     * Handle Stream End
     *
     * @since 1.0.0
     */
    private void handleStreamEnd() {
        if (!isStreaming && streamEndedThisTurn) {
            return;
        }

        isStreaming = false;
        streamEndedThisTurn = true;
        callbackHandler.notifyMessageUpdate(state.getMessages());
        callbackHandler.notifyStreamEnd();
        state.setBusy(false);
        state.setLoading(false);
        state.updateLastModifiedTime();
        currentTurnContextUsage = null;
        resetStreamingAccumulator();
        callbackHandler.notifyStateChange(state.isBusy(), state.isLoading(), state.getError());
        LOG.debug("Codex stream ended");
    }

    /**
     * Handle the end of a message.
     *
     * @since 1.0.0
     */
    private void handleMessageEnd() {
        LOG.debug("Codex message_end received, deferring stream cleanup to stream_end/onComplete");
    }

    /**
     * Handle a usage update from a non-Codex CLI provider (e.g. minimax, dsh, kimi).
     * The [USAGE] marker is forwarded by ai-bridge as type="usage" with the usage
     * JSON object as content. This path directly pushes the context ring because
     * Codex has no authoritative token_count event for these providers.
     *
     * @param jsonContent usage JSON content
     * @since 1.0.0
     */
    private void handleUsageMessage(String jsonContent) {
        try {
            com.google.gson.Gson gson = new com.google.gson.Gson();
            com.google.gson.JsonObject usage = gson.fromJson(jsonContent, com.google.gson.JsonObject.class);
            // Raw shapes with no snake_case figures (Pi sends input/output/cacheRead)
            // would push a 0 ring over the last real reading.
            if (usage == null || !hasPositiveDisplayableFigure(usage)) {
                return;
            }

            currentTurnContextUsage = usage.deepCopy();

            boolean updated = attachUsageToLastAssistant(usage, null);
            if (updated) {
                callbackHandler.notifyMessageUpdate(state.getMessages());
                LOG.debug("Codex usage applied from [USAGE] message");
            } else {
                LOG.debug("Codex usage received but no assistant message to attach");
            }

            int usedTokens = TokenUsageUtils.extractContextTokens(usage, state.getProvider());
            int maxTokens = com.github.claudecodegui.handler.SettingsHandler.getModelContextLimit(state.getModel());
            callbackHandler.notifyUsageUpdate(usedTokens, maxTokens);
            LOG.debug("Codex usage push: usedTokens=" + usedTokens + ", maxTokens=" + maxTokens);
        } catch (Exception e) {
            LOG.debug("Failed to parse Codex usage message: " + e.getMessage());
        }
    }

    /**
     * Reset per-turn streaming accumulator state.
     *
     * @since 1.0.0
     */
    private void resetStreamingAccumulator() {
        assistantContent.setLength(0);
        currentAssistantMessage = null;
        pendingTurnUsage = null;
    }
}
