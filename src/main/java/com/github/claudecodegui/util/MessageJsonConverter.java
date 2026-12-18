package com.github.claudecodegui.util;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.provider.ModelProviderHandler;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.MessageParser;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.intellij.openapi.diagnostic.Logger;

import java.util.ArrayList;
import java.util.List;

/**
 * Converts session messages to JSON for webview transport.
 * Handles error content truncation and tool_result size limits.
 */
public class MessageJsonConverter {

    private static final Logger LOG = Logger.getInstance(MessageJsonConverter.class);

    private static final int MAX_ERROR_CONTENT_CHARS = 1000;
    private static final String[] ERROR_CONTENT_PREFIXES = {
        "API Error", "API error", "Error:", "Error "
    };
    private static final int MAX_TOOL_RESULT_CHARS = 20000;

    /**
     * Convert a list of session messages to JSON string for webview transport.
     */
    public static String convertMessagesToJson(List<ClaudeSession.Message> messages) {
        Gson gson = new Gson();
        JsonArray messagesArray = new JsonArray();
        for (ClaudeSession.Message msg : messages) {
            JsonObject msgObj = new JsonObject();
            msgObj.addProperty("type", msg.type.toString().toLowerCase());
            msgObj.addProperty("timestamp", msg.timestamp);
            boolean userMessage = msg.type == ClaudeSession.Message.Type.USER;
            String content = msg.content != null ? msg.content : "";
            msgObj.addProperty("content", truncateErrorContent(userMessage
                    ? PluginIdeContext.visibleText(content, msg.raw) : content));
            if (msg.raw != null) {
                msgObj.add("raw", truncateRawForTransport(msg.raw, userMessage));
            }
            messagesArray.add(msgObj);
        }
        return gson.toJson(messagesArray);
    }

    /**
     * Capture only the active assistant's delta buffers and block offsets for a stream replay.
     * The transcript itself is serialized separately so tool results and attachments can stay off the replay boundary.
     *
     * @param messages stable transcript for this replay
     * @param awaitingBlockDelta whether the last block closed before the next was materialized
     * @return cumulative buffers and closed-block offsets
     */
    public static JsonObject buildStreamingReplayBaseline(List<ClaudeSession.Message> messages, boolean awaitingBlockDelta) {
        ClaudeSession.Message assistant = null;
        for (int i = messages.size() - 1; i >= 0; i--) {
            ClaudeSession.Message message = messages.get(i);
            if (message.type == ClaudeSession.Message.Type.SYSTEM && MessageParser.isCompactBoundaryRaw(message.raw)) {
                break;
            }
            if (MessageParser.isCompactSummaryRaw(message.raw)) {
                // Claude partial summaries also carry summarizeMetadata, without the native checkpoint flag.
                boolean nativeCheckpoint = message.raw.get("summarizeMetadata") instanceof JsonObject metadata
                        && new JsonPrimitive(true).equals(metadata.get("native"));
                if (message.type == ClaudeSession.Message.Type.USER && !nativeCheckpoint) {
                    break;
                }
                continue;
            }
            if (message.type == ClaudeSession.Message.Type.ASSISTANT) {
                assistant = message;
                break;
            }
            // An inserted steer belongs to the active reply, just like a tool result.
            if (message.type == ClaudeSession.Message.Type.USER
                    && (message.raw == null || !new JsonPrimitive(true).equals(message.raw.get("steered")))
                    && !"[tool_result]".equals(message.content == null ? null : message.content.trim())
                    && (message.raw == null || !new MessageParser().hasToolResult(message.raw))) {
                break;
            }
        }

        StringBuilder content = new StringBuilder();
        StringBuilder thinking = new StringBuilder();
        JsonArray boundaries = new JsonArray();
        JsonElement rawContent = assistant == null || assistant.raw == null ? null : findContentElement(assistant.raw);
        if (rawContent != null && rawContent.isJsonArray()) {
            JsonArray blocks = rawContent.getAsJsonArray();
            for (int i = 0; i < blocks.size(); i++) {
                if (!blocks.get(i).isJsonObject()) {
                    continue;
                }
                JsonObject block = blocks.get(i).getAsJsonObject();
                String type = stringValue(block.get("type"));
                if ("text".equals(type)) {
                    content.append(stringValue(block.get("text")));
                } else if ("thinking".equals(type)) {
                    if (block.get("thinking") instanceof JsonPrimitive reasoning && reasoning.isString()) {
                        thinking.append(reasoning.getAsString());
                    } else {
                        thinking.append(stringValue(block.get("text")));
                    }
                } else {
                    continue;
                }
                // A later raw block closes this segment even if no subsequent delta has arrived.
                if (i + 1 < blocks.size()) {
                    boundaries.add(streamingBlockBoundary(content.length(), thinking.length()));
                }
            }
        }
        String renderedText = content.toString();
        // Some handlers update the message's text before materializing its raw text block.
        if (assistant != null && assistant.content != null && assistant.content.startsWith(renderedText)) {
            renderedText = assistant.content;
        }
        // A tool can precede the very first thought. Its zero offsets still
        // tell the renderer to place the next block after the tool.
        if (awaitingBlockDelta) {
            boundaries.add(streamingBlockBoundary(renderedText.length(), thinking.length()));
        }
        JsonObject baseline = new JsonObject();
        baseline.addProperty("content", renderedText);
        baseline.addProperty("thinking", thinking.toString());
        baseline.add("boundaries", boundaries);
        return baseline;
    }

    private static JsonObject streamingBlockBoundary(int contentLength, int thinkingLength) {
        JsonObject boundary = new JsonObject();
        boundary.addProperty("contentLength", contentLength);
        boundary.addProperty("thinkingLength", thinkingLength);
        return boundary;
    }

    private static String stringValue(JsonElement value) {
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString()
                ? value.getAsString() : "";
    }

    /**
     * Truncate content only if it looks like an error message.
     * Normal assistant responses are never truncated.
     */
    public static String truncateErrorContent(String content) {
        if (content == null || content.length() <= MAX_ERROR_CONTENT_CHARS) {
            return content;
        }
        for (String prefix : ERROR_CONTENT_PREFIXES) {
            if (content.startsWith(prefix)) {
                return content.substring(0, MAX_ERROR_CONTENT_CHARS)
                    + "... [truncated, total " + content.length() + " chars]";
            }
        }
        return content;
    }

    /**
     * Check if content starts with a known error prefix.
     */
    public static boolean isErrorContent(String content) {
        if (content == null) { return false; }
        for (String prefix : ERROR_CONTENT_PREFIXES) {
            if (content.startsWith(prefix)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Truncate oversized raw JSON for transport.
     * Handles tool_result and error text blocks.
     */
    public static JsonObject truncateRawForTransport(JsonObject raw) {
        return truncateRawForTransport(raw, raw.has("type")
                && new JsonPrimitive("user").equals(raw.get("type")));
    }

    private static JsonObject truncateRawForTransport(JsonObject raw, boolean userMessage) {
        JsonObject transport = buildTransportRaw(userMessage ? PluginIdeContext.visibleMessage(raw) : raw);
        JsonElement contentEl = findContentElement(transport);

        if (contentEl == null) {
            return transport;
        }

        // Handle string content (frontend normalizeBlocks also handles this case)
        if (contentEl.isJsonPrimitive() && contentEl.getAsJsonPrimitive().isString()) {
            String s = contentEl.getAsString();
            if (s.length() > MAX_ERROR_CONTENT_CHARS && isErrorContent(s)) {
                JsonObject copied = transport.deepCopy();
                String truncated = truncateErrorContent(s);
                if (copied.has("content")) {
                    copied.addProperty("content", truncated);
                } else if (copied.has("message") && copied.get("message").isJsonObject()) {
                    copied.getAsJsonObject("message").addProperty("content", truncated);
                }
                return copied;
            }
            return transport;
        }

        if (!contentEl.isJsonArray()) {
            return transport;
        }

        JsonArray contentArr = contentEl.getAsJsonArray();
        boolean needsCopy = false;
        for (JsonElement el : contentArr) {
            if (!el.isJsonObject()) { continue; }
            JsonObject block = el.getAsJsonObject();
            if (!block.has("type") || block.get("type").isJsonNull()) { continue; }
            String blockType = block.get("type").getAsString();
            // Check tool_result blocks for oversized content
            if ("tool_result".equals(blockType)) {
                if (!block.has("content") || block.get("content").isJsonNull()) { continue; }
                JsonElement c = block.get("content");
                if (c.isJsonPrimitive() && c.getAsJsonPrimitive().isString()) {
                    if (c.getAsString().length() > MAX_TOOL_RESULT_CHARS) {
                        needsCopy = true;
                        break;
                    }
                }
            }
            // Check text blocks for oversized error content
            if ("text".equals(blockType) && block.has("text") && !block.get("text").isJsonNull()) {
                JsonElement t = block.get("text");
                if (t.isJsonPrimitive() && t.getAsJsonPrimitive().isString()) {
                    String s = t.getAsString();
                    if (s.length() > MAX_ERROR_CONTENT_CHARS && isErrorContent(s)) {
                        needsCopy = true;
                        break;
                    }
                }
            }
        }

        if (!needsCopy) {
            return transport;
        }

        JsonObject copied = transport.deepCopy();
        JsonElement copiedContentEl = findContentElement(copied);

        if (copiedContentEl == null || !copiedContentEl.isJsonArray()) {
            return copied;
        }

        JsonArray copiedArr = copiedContentEl.getAsJsonArray();
        for (JsonElement el : copiedArr) {
            if (!el.isJsonObject()) { continue; }
            JsonObject block = el.getAsJsonObject();
            if (!block.has("type") || block.get("type").isJsonNull()) { continue; }
            String blockType = block.get("type").getAsString();
            // Truncate oversized tool_result content
            if ("tool_result".equals(blockType)) {
                if (!block.has("content") || block.get("content").isJsonNull()) { continue; }
                JsonElement c = block.get("content");
                if (c.isJsonPrimitive() && c.getAsJsonPrimitive().isString()) {
                    String s = c.getAsString();
                    if (s.length() > MAX_TOOL_RESULT_CHARS) {
                        block.addProperty("content", truncateString(s));
                    }
                }
            }
            // Truncate error content in text blocks
            if ("text".equals(blockType) && block.has("text") && !block.get("text").isJsonNull()) {
                JsonElement t = block.get("text");
                if (t.isJsonPrimitive() && t.getAsJsonPrimitive().isString()) {
                    String s = t.getAsString();
                    if (s.length() > MAX_ERROR_CONTENT_CHARS && isErrorContent(s)) {
                        block.addProperty("text", truncateErrorContent(s));
                    }
                }
            }
        }

        return copied;
    }

    private static JsonObject buildTransportRaw(JsonObject raw) {
        JsonObject transport = new JsonObject();
        copyFieldIfPresent(raw, transport, "uuid");
        // The daemon's steered-row rewrite preserves uuid/parentUuid/timestamp
        // together (session-service.js); dropping parentUuid here would break the
        // chain the rewind anchors are read from.
        copyFieldIfPresent(raw, transport, "parentUuid");
        copyFieldIfPresent(raw, transport, "type");
        copyFieldIfPresent(raw, transport, PluginIdeContext.REMOVED_FIELD);
        copyFieldIfPresent(raw, transport, "clientMessageId");
        copyFieldIfPresent(raw, transport, "codexItemId");
        copyFieldIfPresent(raw, transport, "codexThreadId");
        copyFieldIfPresent(raw, transport, "codexTurnId");
        copyFieldIfPresent(raw, transport, "codexSnapshot");
        copyFieldIfPresent(raw, transport, "historySource");
        copyFieldIfPresent(raw, transport, "codexItemType");
        copyFieldIfPresent(raw, transport, "codexAuthoritative");
        copyFieldIfPresent(raw, transport, "isMeta");
        copyFieldIfPresent(raw, transport, "text");
        // Transcript time; turnMetadataReconstruction.ts derives a restored turn's duration from it.
        copyFieldIfPresent(raw, transport, "timestamp");
        // Compact-related fields for filtering compact summary messages
        copyFieldIfPresent(raw, transport, "isCompactSummary");
        copyFieldIfPresent(raw, transport, "isVisibleInTranscriptOnly");
        copyFieldIfPresent(raw, transport, "summarizeMetadata");
        // The CLI carries the real compaction stats on a separate
        // `type:system, subtype:compact_boundary` row. The webview pairs that
        // row with the summary to render the stats subtitle, so both its
        // discriminator and metadata must survive transport.
        copyFieldIfPresent(raw, transport, "subtype");
        copyFieldIfPresent(raw, transport, "compactMetadata");
        // Origin field for distinguishing human input from synthetic messages
        copyFieldIfPresent(raw, transport, "origin");
        // Steer provenance stamped by the history rewrite: a steered queued
        // command becomes a user row, and the webview needs the flag plus the
        // attempt id and folded row uuid to render and reconcile it.
        copyFieldIfPresent(raw, transport, "steered");
        copyFieldIfPresent(raw, transport, "steerId");
        copyFieldIfPresent(raw, transport, "rowUuid");
        // Whole-turn aggregated usage stamped by ClaudeMessageHandler.handleResult /
        // CodexMessageHandler.handleResultMessage, for the per-turn token display.
        // Whole-turn estimated cost is calculated by the backend from the same pricing
        // configuration used by Usage Statistics; the frontend only formats it.
        // Deliberately NOT copying the top-level usage field: it carries
        // session-cumulative values for the status bar. message.id/usage (per API
        // call) are copied below only so the webview can rebuild turnUsage for
        // restored turns; the footer never renders them directly.
        copyFieldIfPresent(raw, transport, "turnUsage");
        copyFieldIfPresent(raw, transport, "turnCostUsd");
        // Agent/Task tool metadata (agentId, totalDurationMs, totalTokens,
        // toolStats, ...) stamped by the SDK on tool_result messages. The
        // frontend's SubagentList / AgentGroupBlock read this to render
        // subagent usage and status; without it sync subagents show no metadata.
        copyToolUseResultIfPresent(raw, transport);

        if (raw.has("content")) {
            transport.add("content", raw.get("content").deepCopy());
        }

        if (raw.has("message") && raw.get("message").isJsonObject()) {
            JsonObject sourceMessage = raw.getAsJsonObject("message");
            JsonObject transportMessage = new JsonObject();
            if (sourceMessage.has("content")) {
                transportMessage.add("content", sourceMessage.get("content").deepCopy());
            }
            copyFieldIfPresent(sourceMessage, transportMessage, "id");
            copyFieldIfPresent(sourceMessage, transportMessage, "usage");
            if (transportMessage.size() > 0) {
                transport.add("message", transportMessage);
            }
        }

        if (transport.size() > 0) {
            return transport;
        }
        LOG.warn("buildTransportRaw: no recognized fields in raw JSON, returning empty object");
        return new JsonObject();
    }

    private static JsonElement findContentElement(JsonObject raw) {
        if (raw.has("content")) {
            return raw.get("content");
        }
        if (raw.has("message") && raw.get("message").isJsonObject()) {
            JsonObject message = raw.getAsJsonObject("message");
            if (message.has("content")) {
                return message.get("content");
            }
        }
        return null;
    }

    private static void copyFieldIfPresent(JsonObject source, JsonObject target, String fieldName) {
        if (source.has(fieldName)) {
            target.add(fieldName, source.get(fieldName).deepCopy());
        }
    }

    /**
     * Copy the toolUseResult metadata field, truncating any oversized string
     * values so a chatty subagent result cannot blow up the transport payload.
     * The SDK may stamp toolUseResult as a raw error string, a usage object, or
     * an object holding nested arrays of content blocks, so truncation must
     * walk every shape rather than only the top-level object.
     */
    private static void copyToolUseResultIfPresent(JsonObject source, JsonObject target) {
        if (!source.has("toolUseResult") || source.get("toolUseResult").isJsonNull()) {
            return;
        }
        JsonElement toolUseResult = source.get("toolUseResult").deepCopy();
        target.add("toolUseResult", truncateStringFields(toolUseResult));
    }

    /**
     * Recursively truncate oversized strings inside any JSON shape (primitive,
     * object, or array) so no single field can exceed the transport budget.
     */
    private static JsonElement truncateStringFields(JsonElement el) {
        if (el == null || el.isJsonNull()) {
            return el;
        }
        if (el.isJsonPrimitive()) {
            JsonPrimitive primitive = el.getAsJsonPrimitive();
            if (primitive.isString()) {
                String s = primitive.getAsString();
                return s.length() > MAX_TOOL_RESULT_CHARS
                        ? new JsonPrimitive(truncateString(s)) : el;
            }
            // Non-string primitives (number, boolean) pass through unchanged.
            return el;
        }
        if (el.isJsonObject()) {
            JsonObject obj = el.getAsJsonObject();
            for (String key : new ArrayList<>(obj.keySet())) {
                obj.add(key, truncateStringFields(obj.get(key)));
            }
            return obj;
        }
        if (el.isJsonArray()) {
            JsonArray arr = el.getAsJsonArray();
            for (int i = 0; i < arr.size(); i++) {
                arr.set(i, truncateStringFields(arr.get(i)));
            }
            return arr;
        }
        return el;
    }

    /**
     * Truncate a string to fit within {@link #MAX_TOOL_RESULT_CHARS}, preserving
     * both the head and the tail and inserting a marker that records the original
     * length. The marker's overhead is reserved up front so the returned string
     * never exceeds the budget (naive head/tail split ignores the marker and can
     * overshoot by the marker length).
     */
    private static String truncateString(String s) {
        if (s.length() <= MAX_TOOL_RESULT_CHARS) {
            return s;
        }
        String marker = "\n...\n(truncated, original length: " + s.length() + " chars)\n...\n";
        int available = Math.max(0, MAX_TOOL_RESULT_CHARS - marker.length());
        int head = available * 2 / 3;
        int tail = available - head;
        return s.substring(0, head) + marker + s.substring(s.length() - tail);
    }

    /**
     * Build the current usage payload from session messages.
     *
     * @param messages session messages
     * @param handlerContext current provider and model context
     * @return JSON payload, or null when no usage is available
     */
    public static String buildUsageUpdateJson(
            List<ClaudeSession.Message> messages,
            HandlerContext handlerContext
    ) {
        if (messages == null || handlerContext == null) {
            return null;
        }
        try {
            LOG.debug("buildUsageUpdateJson called with " + messages.size() + " messages");
            String currentProvider = handlerContext.getCurrentProvider();
            JsonObject lastUsage = TokenUsageUtils.findLastUsageFromSessionMessages(messages, currentProvider);
            if (lastUsage == null) {
                LOG.debug("No usage info found in messages");
                return null;
            }

            int usedTokens = TokenUsageUtils.extractContextTokens(lastUsage, currentProvider);
            String model = "codex".equalsIgnoreCase(currentProvider)
                    ? ModelProviderHandler.resolveCurrentSessionModel(handlerContext) : handlerContext.getCurrentModel();
            int maxTokens = TokenUsageUtils.resolveContextWindow(lastUsage, currentProvider, model, () ->
                    ModelProviderHandler.resolveContextLimit(currentProvider, model,
                            ModelProviderHandler.sessionCwd(handlerContext), handlerContext.getSession() == null ? null
                                    : handlerContext.getSession().getState().getRuntimeSupplierId(currentProvider)));
            int percentage = Math.min(100, maxTokens > 0 ? (int) ((usedTokens * 100.0) / maxTokens) : 0);

            JsonObject usageUpdate = new JsonObject();
            usageUpdate.addProperty("percentage", percentage);
            usageUpdate.addProperty("totalTokens", usedTokens);
            usageUpdate.addProperty("limit", maxTokens);
            usageUpdate.addProperty("usedTokens", usedTokens);
            usageUpdate.addProperty("maxTokens", maxTokens);
            return new Gson().toJson(usageUpdate);
        } catch (Exception e) {
            LOG.warn("Failed to build usage update: " + e.getMessage(), e);
            return null;
        }
    }
}
