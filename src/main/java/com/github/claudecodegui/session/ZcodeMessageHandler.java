package com.github.claudecodegui.session;

import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.session.ClaudeSession.Message;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.util.List;

/**
 * ZCode message callback handler (mirrors GrokMessageHandler).
 *
 * Grows toward ClaudeMessageHandler event types without reusing Claude-specific
 * Anthropic assumptions wholesale (handler strategy A).
 *
 * Protocol tags from the ai-bridge ZCode normalizer:
 *   message_start / message_end / stream_start / stream_end / block_reset
 *   content_delta / content / thinking / thinking_delta
 *   assistant / user / result / session_id / tool_result / usage
 */
public class ZcodeMessageHandler implements MessageCallback {
    private static final Logger LOG = Logger.getInstance(ZcodeMessageHandler.class);

    private final SessionState state;
    private final TurnGuard turnGuard;
    private final CallbackHandler callbackHandler;
    private final Gson gson = new Gson();
    /** Same merger as Claude: preserves mid-turn tool_use when final text snapshots arrive. */
    private final MessageMerger messageMerger = new MessageMerger();

    private final StringBuilder assistantContent = new StringBuilder();
    private Message currentAssistantMessage = null;
    /**
     * Assistant bubble owned by the active stream. After {@code stream_start} we only
     * attach content to this message — never to a completed previous-turn assistant
     * (which would silently glue two answers together when the send-time user message
     * is missing from state).
     */
    private Message assistantMessageForCurrentStream = null;

    private boolean isStreaming = false;
    private boolean streamEndedThisTurn = false;
    private boolean isThinking = false;
    private boolean textSegmentActive;
    private boolean thinkingSegmentActive;

    public ZcodeMessageHandler(SessionState state, CallbackHandler callbackHandler) {
        this(state, callbackHandler, state.getTurnOwner());
    }

    ZcodeMessageHandler(SessionState state, CallbackHandler callbackHandler, Object expectedTurnOwner) {
        this.state = state;
        this.turnGuard = new TurnGuard(state, expectedTurnOwner);
        this.callbackHandler = callbackHandler;
    }

    @Override
    public void onMessage(String type, String content) {
        synchronized (state.getMessageStateLock()) {
            if (!turnGuard.ownsCurrentTurn()) {
                return;
            }
            LOG.debug("ZcodeMessageHandler.onMessage: type=" + type);

            switch (type) {
                case "assistant":
                case "message":
                    handleAssistantMessage(content);
                    break;
                case "user":
                    handleUserMessage(content);
                    break;
                case "result":
                    handleResultMessage(content);
                    break;
                case "session_id":
                case "thread_id":
                    handleSessionId(content);
                    break;
                case "stream_start":
                    handleStreamStart();
                    break;
                case "stream_end":
                    handleStreamEnd();
                    break;
                case "block_reset":
                    handleBlockReset();
                    break;
                case "content_delta":
                case "content":
                    handleContentDelta(content);
                    break;
                case "thinking":
                    handleThinking();
                    break;
                case "thinking_delta":
                    handleThinkingDelta(content);
                    break;
                case "tool_result":
                    handleToolResult(content);
                    break;
                case "usage":
                    handleUsage(content);
                    break;
                case "status":
                    if (content != null && !content.trim().isEmpty()) {
                        callbackHandler.notifyStatusMessage(content);
                    }
                    break;
                case "message_start":
                    // lifecycle marker; stream_start drives UI
                    break;
                case "message_end":
                    handleMessageEnd();
                    break;
                default:
                    LOG.debug("ZcodeMessageHandler: Unhandled message type: " + type);
            }
        }
    }

    @Override
    public void onError(String error) {
        synchronized (state.getMessageStateLock()) {
            if (!turnGuard.ownsCurrentTurn()) {
                return;
            }
            isStreaming = false;
            streamEndedThisTurn = false;
            if (isThinking) {
                isThinking = false;
                callbackHandler.notifyThinkingStatusChanged(false);
            }
            state.setError(error);
            state.setBusy(false);
            state.setLoading(false);

            Message errorMessage = new Message(Message.Type.ERROR, error);
            state.addMessage(errorMessage);

            // Always end stream so tool cards / loading state finalize
            callbackHandler.notifyStreamEnd();
            callbackHandler.notifyMessageUpdate(state.getMessages());
            resetStreamingAccumulator();
            callbackHandler.notifyStateChange(state.isBusy(), state.isLoading(), state.getError());
        }
    }

    @Override
    public void onComplete(SDKResult result) {
        synchronized (state.getMessageStateLock()) {
            if (!turnGuard.ownsCurrentTurn()) {
                return;
            }
            boolean streamEndedBeforeComplete = streamEndedThisTurn;
            boolean wasStreaming = isStreaming;

            isStreaming = false;
            streamEndedThisTurn = false;
            if (isThinking) {
                isThinking = false;
                callbackHandler.notifyThinkingStatusChanged(false);
            }
            state.setBusy(false);
            state.setLoading(false);
            state.updateLastModifiedTime();

            if (wasStreaming && !streamEndedBeforeComplete) {
                LOG.warn("ZCode onComplete called without prior stream_end; forcing stream cleanup");
                callbackHandler.notifyMessageUpdate(state.getMessages());
                callbackHandler.notifyStreamEnd();
            }

            resetStreamingAccumulator();
            callbackHandler.notifyStateChange(state.isBusy(), state.isLoading(), state.getError());
        }
    }

    // ===== Private handlers =====

    private void handleAssistantMessage(String jsonContent) {
        try {
            JsonObject msgJson = gson.fromJson(jsonContent, JsonObject.class);
            if (msgJson == null) {
                return;
            }

            Message parsed = parseAssistantMessage(msgJson);
            if (parsed == null) {
                return;
            }

            Message target = resolveAssistantMessageForStream();
            // Preserve any usage already stamped by [USAGE] — a final [MESSAGE] from the
            // normalizer may have no usage and would wipe the context-ring snapshot.
            JsonObject priorUsage = extractUsageFromAssistantRaw(target.raw);
            // Always merge into existing raw so a final text-only [MESSAGE] never
            // replaces tool_use blocks captured earlier in the turn.
            if (target.raw != null) {
                target.raw = messageMerger.mergeAssistantMessage(target.raw, msgJson);
            } else {
                target.raw = parsed.raw;
            }
            // Prefer usage from the incoming message; otherwise restore the prior
            // snapshot so the next usage refresh still works.
            JsonObject incomingUsage = extractUsageFromAssistantRaw(target.raw);
            if (incomingUsage == null && priorUsage != null) {
                restoreUsageOnAssistantRaw(target.raw, priorUsage);
            }
            if (parsed.content != null && !parsed.content.isEmpty()) {
                if (!isStreaming || parsed.content.length() >= assistantContent.length()) {
                    target.content = parsed.content;
                    assistantContent.setLength(0);
                    assistantContent.append(parsed.content);
                }
            }
            // Structural changes (tool_use) must refresh UI even during streaming
            callbackHandler.notifyMessageUpdate(state.getMessages());
        } catch (Exception e) {
            LOG.warn("Failed to parse ZCode assistant message: " + e.getMessage());
        }
    }

    private void handleUserMessage(String jsonContent) {
        try {
            JsonObject msgJson = gson.fromJson(jsonContent, JsonObject.class);
            if (msgJson == null) {
                return;
            }

            if (hasToolResult(msgJson)) {
                Message toolResultMessage = new Message(Message.Type.USER, "[tool_result]", msgJson);
                state.addMessage(toolResultMessage);
                callbackHandler.notifyMessageUpdate(state.getMessages());
                return;
            }

            // Live user text is owned by SessionSendService at send-time. User echoes
            // must NOT addMessage again — that re-appends the user's first message after
            // the assistant and glues turns in the UI. Mirror Claude: patch existing only.
            String userText = extractText(msgJson);
            if (userText == null || userText.isEmpty()) {
                LOG.debug("ZCode user message has no text; skipping");
                return;
            }

            List<Message> messages = state.getMessagesReference();
            for (int i = messages.size() - 1; i >= 0; i--) {
                Message msg = messages.get(i);
                if (msg.type != Message.Type.USER) {
                    continue;
                }
                if (userText.equals(msg.content)) {
                    if (msg.raw == null) {
                        msg.raw = msgJson;
                    }
                    LOG.debug("ZCode user message matched existing send-time bubble; not duplicating");
                    callbackHandler.notifyMessageUpdate(state.getMessages());
                    return;
                }
            }
            // No matching send-time bubble (edge path). Still avoid inventing a trailing
            // user after an assistant mid-conversation — the webview optimistic path
            // owns display until SessionSendService persists the message.
            LOG.debug("ZCode user message with no matching state entry; not adding to avoid duplicate bubble");
        } catch (Exception e) {
            LOG.warn("Failed to parse ZCode user message: " + e.getMessage());
        }
    }

    private void handleResultMessage(String jsonContent) {
        if (jsonContent == null || !jsonContent.startsWith("{")) {
            return;
        }
        try {
            JsonObject resultJson = gson.fromJson(jsonContent, JsonObject.class);
            if (resultJson != null && resultJson.has("usage") && currentAssistantMessage != null) {
                if (currentAssistantMessage.raw == null) {
                    currentAssistantMessage.raw = new JsonObject();
                }
                currentAssistantMessage.raw.add("turnUsage", resultJson.get("usage").deepCopy());
                callbackHandler.notifyMessageUpdate(state.getMessages());
            }
        } catch (Exception e) {
            LOG.debug("ZCode result parse skipped: " + e.getMessage());
        }
    }

    private void handleSessionId(String id) {
        if (id != null && !id.trim().isEmpty()) {
            state.setSessionId(id.trim());
            callbackHandler.notifySessionIdReceived(id.trim());
            LOG.info("Captured ZCode session ID: " + id.trim());
        }
    }

    private void handleStreamStart() {
        isStreaming = true;
        streamEndedThisTurn = false;
        resetStreamingAccumulator();
        callbackHandler.notifyStreamStart();
    }

    private void handleStreamEnd() {
        streamEndedThisTurn = true;
        isStreaming = false;
        if (isThinking) {
            isThinking = false;
            callbackHandler.notifyThinkingStatusChanged(false);
        }
        // Re-push context usage at end of turn so the ring is not left at 0% when
        // mid-turn [USAGE] raced with MESSAGE overwrite or coalesced updateMessages.
        pushContextUsageFromCurrentAssistant();
        callbackHandler.notifyMessageUpdate(state.getMessages());
        callbackHandler.notifyStreamEnd();
        state.setBusy(false);
        state.setLoading(false);
        state.updateLastModifiedTime();
        callbackHandler.notifyStateChange(state.isBusy(), state.isLoading(), state.getError());
    }

    private void handleBlockReset() {
        // The normalizer emits block_reset right after a tool-use message, while the
        // preceding reasoning segment may still be marked active. Close it here so a
        // replay captured before the next delta still records the block boundary.
        if (this.isThinking) {
            this.isThinking = false;
            this.callbackHandler.notifyThinkingStatusChanged(false);
        }
        // Keep closed text and thinking in separate raw blocks for a reconnect mid-turn.
        this.currentAssistantMessage = null;
        this.textSegmentActive = false;
        this.thinkingSegmentActive = false;
        try {
            this.callbackHandler.notifyBlockReset();
        } catch (Exception e) {
            LOG.debug("notifyBlockReset not available or failed: " + e.getMessage());
        }
    }

    private void handleContentDelta(String content) {
        if (content == null || content.isEmpty()) {
            return;
        }
        if (this.isThinking) {
            this.isThinking = false;
            this.callbackHandler.notifyThinkingStatusChanged(false);
        }
        // The app-server normalizer only emits block resets at tools. Mirror
        // the local raw block transitions before emitting the next kind of delta.
        if (this.thinkingSegmentActive) {
            this.callbackHandler.notifyBlockReset();
        }
        Message target = this.resolveAssistantMessageForStream();
        this.assistantContent.append(content);
        target.content = this.assistantContent.toString();
        boolean newTextBlock = !this.textSegmentActive;
        this.appendStreamDeltaToRaw("text", "text", content, this.textSegmentActive);
        this.textSegmentActive = true;
        this.thinkingSegmentActive = false;
        this.callbackHandler.notifyContentDelta(content);
        // A new block position must also reach consumers of the raw snapshots.
        if (newTextBlock || !this.isStreaming) {
            this.callbackHandler.notifyMessageUpdate(this.state.getMessages());
        }
    }

    private void handleThinking() {
        if (!isThinking) {
            isThinking = true;
            callbackHandler.notifyThinkingStatusChanged(true);
        }
    }

    private void handleThinkingDelta(String content) {
        if (content == null || content.isEmpty()) {
            return;
        }
        if (!this.isThinking) {
            this.isThinking = true;
            this.callbackHandler.notifyThinkingStatusChanged(true);
        }
        if (this.textSegmentActive) {
            this.callbackHandler.notifyBlockReset();
        }
        this.appendStreamDeltaToRaw("thinking", "thinking", content, this.thinkingSegmentActive);
        this.thinkingSegmentActive = true;
        this.textSegmentActive = false;
        try {
            this.callbackHandler.notifyThinkingDelta(content);
        } catch (Exception e) {
            LOG.debug("notifyThinkingDelta failed: " + e.getMessage());
        }
        this.callbackHandler.notifyMessageUpdate(this.state.getMessages());
    }

    private void handleToolResult(String content) {
        if (content == null || !content.startsWith("{")) {
            return;
        }
        try {
            JsonObject toolResultBlock = gson.fromJson(content, JsonObject.class);
            String toolUseId = toolResultBlock.has("tool_use_id")
                    ? toolResultBlock.get("tool_use_id").getAsString()
                    : null;
            if (toolUseId == null) {
                return;
            }

            JsonArray contentArray = new JsonArray();
            contentArray.add(toolResultBlock);
            JsonObject messageObj = new JsonObject();
            messageObj.add("content", contentArray);
            JsonObject rawUser = new JsonObject();
            rawUser.addProperty("type", "user");
            rawUser.add("message", messageObj);

            Message toolResultMessage = new Message(Message.Type.USER, "[tool_result]", rawUser);
            state.addMessage(toolResultMessage);
            callbackHandler.notifyMessageUpdate(state.getMessages());
        } catch (Exception e) {
            LOG.warn("Failed to parse ZCode tool_result: " + e.getMessage());
        }
    }

    private void handleUsage(String content) {
        if (content == null || content.isEmpty()) {
            return;
        }
        try {
            JsonObject usage = gson.fromJson(content, JsonObject.class);
            if (usage == null) {
                return;
            }
            ensureAssistantRaw();
            // Prefer snake_case for stored message.usage (OpenAI shape); camelCase is fallback input.
            JsonObject canonical = com.github.claudecodegui.provider.zcode.ZcodeContextUsageBuilder
                    .normalizeUsageToSnakeCase(usage);
            JsonObject storedUsage = canonical != null ? canonical : usage;
            JsonObject message = currentAssistantMessage.raw.has("message")
                    && currentAssistantMessage.raw.get("message").isJsonObject()
                    ? currentAssistantMessage.raw.getAsJsonObject("message")
                    : new JsonObject();
            message.add("usage", storedUsage);
            currentAssistantMessage.raw.add("message", message);

            int used = com.github.claudecodegui.provider.zcode.ZcodeContextUsageBuilder.extractUsedTokens(storedUsage);
            if (used > 0) {
                int maxTokens = com.github.claudecodegui.handler.provider.ModelProviderHandler
                        .getModelContextLimit(state.getModel());
                LOG.info("ZCode [USAGE] context ring: used=" + used + " max=" + maxTokens
                        + " model=" + state.getModel());
                callbackHandler.notifyUsageUpdate(used, maxTokens);
            } else {
                LOG.warn("ZCode [USAGE] received but extractUsedTokens=0 payload=" + content);
            }
            callbackHandler.notifyMessageUpdate(state.getMessages());
        } catch (Exception e) {
            LOG.debug("ZCode usage parse skipped: " + e.getMessage());
        }
    }

    private void handleMessageEnd() {
        if (isThinking) {
            isThinking = false;
            callbackHandler.notifyThinkingStatusChanged(false);
        }
    }

    private Message parseAssistantMessage(JsonObject msg) {
        String text = extractText(msg);
        Message m = new Message(Message.Type.ASSISTANT, text != null ? text : "");
        m.raw = msg;
        return m;
    }

    private String extractText(JsonObject msg) {
        if (msg == null) {
            return "";
        }
        try {
            if (msg.has("message") && msg.get("message").isJsonObject()) {
                JsonObject message = msg.getAsJsonObject("message");
                if (message.has("content")) {
                    com.google.gson.JsonElement c = message.get("content");
                    if (c.isJsonArray()) {
                        StringBuilder sb = new StringBuilder();
                        for (com.google.gson.JsonElement el : c.getAsJsonArray()) {
                            if (el.isJsonObject()) {
                                JsonObject b = el.getAsJsonObject();
                                if (b.has("text")) {
                                    sb.append(b.get("text").getAsString());
                                }
                            }
                        }
                        return sb.toString();
                    } else if (c.isJsonPrimitive()) {
                        return c.getAsString();
                    }
                }
            }
            if (msg.has("content") && msg.get("content").isJsonPrimitive()) {
                return msg.get("content").getAsString();
            }
        } catch (Exception ignored) {
        }
        return "";
    }

    private boolean hasToolResult(JsonObject msg) {
        try {
            if (msg != null && msg.has("message") && msg.get("message").isJsonObject()) {
                JsonObject message = msg.getAsJsonObject("message");
                if (message.has("content") && message.get("content").isJsonArray()) {
                    for (com.google.gson.JsonElement el : message.getAsJsonArray("content")) {
                        if (el.isJsonObject() && el.getAsJsonObject().has("type")) {
                            if ("tool_result".equals(el.getAsJsonObject().get("type").getAsString())) {
                                return true;
                            }
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    private void ensureAssistantRaw() {
        Message target = resolveAssistantMessageForStream();
        if (target.raw == null) {
            JsonObject raw = new JsonObject();
            raw.addProperty("type", "assistant");
            JsonObject messageObj = new JsonObject();
            messageObj.add("content", new JsonArray());
            raw.add("message", messageObj);
            target.raw = raw;
        }
    }

    /** usage object from assistant raw.message.usage, or null. */
    private static JsonObject extractUsageFromAssistantRaw(JsonObject raw) {
        if (raw == null) {
            return null;
        }
        try {
            if (raw.has("message") && raw.get("message").isJsonObject()) {
                JsonObject message = raw.getAsJsonObject("message");
                if (message.has("usage") && message.get("usage").isJsonObject()) {
                    return message.getAsJsonObject("usage");
                }
            }
            if (raw.has("usage") && raw.get("usage").isJsonObject()) {
                return raw.getAsJsonObject("usage");
            }
        } catch (Exception ignored) {
            // ignore
        }
        return null;
    }

    private static void restoreUsageOnAssistantRaw(JsonObject raw, JsonObject usage) {
        if (raw == null || usage == null) {
            return;
        }
        JsonObject message = raw.has("message") && raw.get("message").isJsonObject()
                ? raw.getAsJsonObject("message")
                : new JsonObject();
        message.add("usage", usage.deepCopy());
        raw.add("message", message);
    }

    private void pushContextUsageFromCurrentAssistant() {
        Message target = assistantMessageForCurrentStream != null
                ? assistantMessageForCurrentStream
                : currentAssistantMessage;
        if (target == null) {
            return;
        }
        JsonObject usage = extractUsageFromAssistantRaw(target.raw);
        if (usage == null) {
            return;
        }
        int used = com.github.claudecodegui.provider.zcode.ZcodeContextUsageBuilder.extractUsedTokens(usage);
        if (used <= 0) {
            return;
        }
        int maxTokens = com.github.claudecodegui.handler.provider.ModelProviderHandler
                .getModelContextLimit(state.getModel());
        LOG.info("ZCode stream_end context ring push: used=" + used + " max=" + maxTokens);
        callbackHandler.notifyUsageUpdate(used, maxTokens);
    }

    /**
     * Resolve the assistant bubble for the current stream. Always creates a new
     * message on the first call after {@code stream_start} instead of reusing a
     * completed previous-turn assistant (see {@link #assistantMessageForCurrentStream}).
     */
    private Message resolveAssistantMessageForStream() {
        if (currentAssistantMessage != null) {
            return currentAssistantMessage;
        }
        if (assistantMessageForCurrentStream != null) {
            currentAssistantMessage = assistantMessageForCurrentStream;
            return currentAssistantMessage;
        }
        Message created = new Message(Message.Type.ASSISTANT, assistantContent.toString());
        state.addMessage(created);
        currentAssistantMessage = created;
        assistantMessageForCurrentStream = created;
        return created;
    }

    private void appendStreamDeltaToRaw(String type, String field, String delta, boolean segmentActive) {
        this.ensureAssistantRaw();
        JsonObject raw = this.currentAssistantMessage.raw;
        JsonObject message = raw.has("message") && raw.get("message").isJsonObject()
                ? raw.getAsJsonObject("message")
                : new JsonObject();
        JsonArray content = message.has("content") && message.get("content").isJsonArray()
                ? message.getAsJsonArray("content")
                : new JsonArray();

        JsonObject streamingBlock = null;
        for (int i = segmentActive ? content.size() - 1 : -1; i >= 0; i--) {
            if (content.get(i) instanceof JsonObject block && block.has("type")
                    && type.equals(block.get("type").getAsString())) {
                streamingBlock = block;
                break;
            }
        }
        if (streamingBlock == null) {
            streamingBlock = new JsonObject();
            streamingBlock.addProperty("type", type);
            streamingBlock.addProperty(field, delta);
            content.add(streamingBlock);
        } else {
            String previous = streamingBlock.has(field) ? streamingBlock.get(field).getAsString() : "";
            streamingBlock.addProperty(field, previous + delta);
        }
        message.add("content", content);
        raw.add("message", message);
    }

    private void resetStreamingAccumulator() {
        this.assistantContent.setLength(0);
        this.currentAssistantMessage = null;
        this.assistantMessageForCurrentStream = null;
        this.textSegmentActive = false;
        this.thinkingSegmentActive = false;
    }
}
