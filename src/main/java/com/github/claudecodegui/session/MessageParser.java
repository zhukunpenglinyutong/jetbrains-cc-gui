package com.github.claudecodegui.session;

import com.github.claudecodegui.util.PluginIdeContext;
import com.github.claudecodegui.util.TagExtractor;
import com.github.claudecodegui.util.UserMessageSanitizer;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.intellij.openapi.diagnostic.Logger;

import java.time.Instant;
import java.time.format.DateTimeParseException;

/**
 * Message parser.
 * Parses server-returned messages and converts them to Message objects.
 */
public class MessageParser {
    private static final Logger LOG = Logger.getInstance(MessageParser.class);
    private static final String NO_RESPONSE_REQUESTED = "No response requested.";

    /**
     * Parse a server-returned message.
     */
    public ClaudeSession.Message parseServerMessage(JsonObject msg) {
        String type = msg.has("type") ? msg.get("type").getAsString() : null;
        JsonObject rawMessage = this.resolveRawMessage(msg);
        boolean compactSummary = ("user".equals(type) || "assistant".equals(type)) && isCompactSummaryRaw(rawMessage);

        // Filter out isMeta messages
        if (!compactSummary && msg.has("isMeta") && msg.get("isMeta").getAsBoolean()) {
            return null;
        }

        // Filter out sidechain messages (subagent transcripts) so they never
        // enter the main session list. This mirrors the isSidechain filter
        // ClaudeSessionLiteReader applies on history reload, keeping reloaded
        // history consistent with the live stream (whose subagent messages are
        // already filtered upstream by ai-bridge's parent_tool_use_id check).
        // parseServerMessage runs on the history-reload path, so this is a
        // defense-in-depth guard against any isSidechain-tagged entry slipping
        // through into the rendered chat.
        if (msg.has("isSidechain") && !msg.get("isSidechain").isJsonNull()
                && msg.get("isSidechain").getAsBoolean()) {
            return null;
        }

        if ("system".equals(type) && isCompactBoundaryRaw(rawMessage)) {
            return new ClaudeSession.Message(ClaudeSession.Message.Type.SYSTEM, "", rawMessage);
        }
        // Summaries can quote command tags and context headings as transcript text.
        if (compactSummary) {
            ClaudeSession.Message.Type summaryType = "user".equals(type)
                    ? ClaudeSession.Message.Type.USER : ClaudeSession.Message.Type.ASSISTANT;
            return new ClaudeSession.Message(summaryType, this.extractMessageContent(msg), rawMessage);
        }
        if (shouldFilterCommandMessage(rawMessage, type)) {
            return null;
        }

        // Claude Code uses this assistant placeholder for commands that do not need a response.
        if ("assistant".equals(type)
                && NO_RESPONSE_REQUESTED.equals(extractMessageContent(msg).trim())) {
            return null;
        }

        if ("user".equals(type)) {
            String extracted = this.extractMessageContent(msg);
            // A flattened message can start with an attachment label even
            // though its final text block is a complete slash command record.
            boolean commandRecord = TagExtractor.extractTypedSlashCommand(extractLastUserText(rawMessage)) != null;
            String content = commandRecord ? extracted : UserMessageSanitizer.sanitizeClaudeUserFacingText(extracted);
            JsonObject sanitizedRaw = sanitizeUserRawMessage(PluginIdeContext.visibleMessage(rawMessage));
            // Check if it contains a tool_result
            if (content == null || content.trim().isEmpty()) {
                if (hasToolResult(sanitizedRaw)) {
                    return new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "[tool_result]", sanitizedRaw);
                }
                if (hasImageContent(sanitizedRaw) || hasContentBlockType(sanitizedRaw, "attachment")) {
                    return new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "", sanitizedRaw);
                }
                return null;
            }
            return new ClaudeSession.Message(ClaudeSession.Message.Type.USER, content, sanitizedRaw);
        } else if ("assistant".equals(type)) {
            String content = extractMessageContent(msg);
            return new ClaudeSession.Message(ClaudeSession.Message.Type.ASSISTANT, content, rawMessage);
        }

        return null;
    }

    /**
     * Provider history adapters may return an already-normalized frontend envelope whose
     * structured SDK payload lives in {@code raw}. Keep only that payload in session state;
     * otherwise MessageJsonConverter sees the envelope's display-only content and drops
     * nested tool_use/tool_result blocks during auto-restore.
     */
    private JsonObject resolveRawMessage(JsonObject msg) {
        if (msg.has("raw") && msg.get("raw").isJsonObject()) {
            return msg.getAsJsonObject("raw");
        }
        return msg;
    }

    /** Restore the outer Codex history timestamp on both startup and explicit history loads. */
    public static void restoreFrontendTimestamp(ClaudeSession.Message message, JsonObject envelope) {
        if (!(envelope.get("timestamp") instanceof JsonPrimitive timestamp)) {
            return;
        }
        try {
            long millis;
            if (timestamp.isNumber()) {
                millis = timestamp.getAsBigDecimal().longValueExact();
            } else {
                String value = timestamp.getAsString();
                try {
                    millis = Long.parseLong(value);
                } catch (NumberFormatException ignored) {
                    millis = Instant.parse(value).toEpochMilli();
                }
            }
            // JavaScript Date accepts at most 100 million days on either side of the epoch.
            if (millis >= -8_640_000_000_000_000L && millis <= 8_640_000_000_000_000L) {
                message.timestamp = millis;
            }
        } catch (NumberFormatException | DateTimeParseException | ArithmeticException ignored) {
            // Malformed history must not interrupt restoration of the remaining rows.
        }
    }

    /** Whether this raw row carries the stats for a following summary. */
    public static boolean isCompactBoundaryRaw(JsonObject raw) {
        return raw != null && raw.get("subtype") instanceof JsonPrimitive subtype
                && subtype.isString() && "compact_boundary".equals(subtype.getAsString());
    }

    /** Whether this raw row is a persisted compaction summary. */
    public static boolean isCompactSummaryRaw(JsonObject raw) {
        return raw != null && raw.get("isCompactSummary") instanceof JsonPrimitive summary
                && summary.isBoolean() && summary.getAsBoolean();
    }

    /**
     * Sanitize user-facing text blocks inside the raw message payload so
     * frontend renderers (which inspect {@code raw.message.content}) do not
     * display appended legacy IDE/Grok rules context. Literal user XML is kept.
     */
    private static JsonObject sanitizeUserRawMessage(JsonObject rawMessage) {
        if (rawMessage == null) {
            return null;
        }
        JsonObject target = rawMessage.has("message") && rawMessage.get("message").isJsonObject()
                ? rawMessage.getAsJsonObject("message")
                : rawMessage;
        if (!target.has("content") || target.get("content").isJsonNull()) {
            return rawMessage;
        }
        JsonElement contentEl = target.get("content");
        if (contentEl.isJsonPrimitive() && contentEl.getAsJsonPrimitive().isString()) {
            String original = contentEl.getAsString();
            String sanitized = UserMessageSanitizer.sanitizeClaudeUserFacingText(original);
            if (sanitized != null && !sanitized.equals(original)) {
                JsonObject copy = rawMessage.deepCopy();
                JsonObject copyTarget = copy.has("message") && copy.get("message").isJsonObject()
                        ? copy.getAsJsonObject("message")
                        : copy;
                copyTarget.addProperty("content", sanitized);
                return copy;
            }
            return rawMessage;
        }
        if (contentEl.isJsonArray()) {
            JsonArray arr = contentEl.getAsJsonArray();
            boolean changed = false;
            for (int i = 0; i < arr.size(); i++) {
                JsonElement el = arr.get(i);
                if (el.isJsonObject()) {
                    JsonObject block = el.getAsJsonObject();
                    if (block.has("type") && "text".equals(block.get("type").getAsString())
                            && block.has("text") && !block.get("text").isJsonNull()) {
                        String orig = block.get("text").getAsString();
                        String san = UserMessageSanitizer.sanitizeClaudeUserFacingText(orig);
                        if (san != null && !san.equals(orig)) {
                            changed = true;
                            break;
                        }
                    }
                }
            }
            if (!changed) {
                return rawMessage;
            }
            JsonObject copy = rawMessage.deepCopy();
            JsonObject copyTarget = copy.has("message") && copy.get("message").isJsonObject()
                    ? copy.getAsJsonObject("message")
                    : copy;
            JsonArray copyArr = copyTarget.getAsJsonArray("content");
            for (int i = 0; i < copyArr.size(); i++) {
                JsonElement el = copyArr.get(i);
                if (el.isJsonObject()) {
                    JsonObject block = el.getAsJsonObject();
                    if (block.has("type") && "text".equals(block.get("type").getAsString())
                            && block.has("text") && !block.get("text").isJsonNull()) {
                        String orig = block.get("text").getAsString();
                        String san = UserMessageSanitizer.sanitizeClaudeUserFacingText(orig);
                        block.addProperty("text", san != null ? san : "");
                    }
                }
            }
            return copy;
        }
        return rawMessage;
    }

    /**
     * Check whether a command message should be filtered out.
     * Only applies to user messages - assistant messages may contain
     * command tags in code examples and should not be filtered.
     */
    private static boolean shouldFilterCommandMessage(JsonObject msg, String type) {
        // Only filter user messages - assistant messages may contain command tags in code examples
        if (!"user".equals(type)) {
            return false;
        }

        String text = extractLastUserText(msg);
        if (text == null || text.contains("<command-message>") && text.contains("</command-message>")) {
            return false;
        }
        return text.contains("<command-name>")
                || text.contains("<local-command-stdout>")
                || text.contains("<local-command-stderr>")
                || text.contains("<command-args>");
    }

    /** Read the final input text, since attachments and IDE context can precede a CLI command record. */
    static String extractLastUserText(JsonObject msg) {
        if (msg == null) {
            return null;
        }
        // Editor selections may quote these tags, including in legacy trailing context.
        msg = PluginIdeContext.visibleMessage(msg);
        if (!msg.has("message") || !msg.get("message").isJsonObject()) {
            return null;
        }

        JsonElement contentElement = msg.getAsJsonObject("message").get("content");
        if (contentElement instanceof JsonPrimitive text && text.isString()) {
            return text.getAsString();
        }
        if (contentElement instanceof JsonArray contentArray) {
            for (int i = contentArray.size() - 1; i >= 0; i--) {
                if (contentArray.get(i) instanceof JsonObject block
                        && block.get("type") instanceof JsonPrimitive type && type.isString()
                        && "text".equals(type.getAsString())
                        && block.get("text") instanceof JsonPrimitive text && text.isString()) {
                    return text.getAsString();
                }
            }
        }
        return null;
    }

    /**
     * Return whether a live session message can be reproduced by a history read.
     *
     * <p>{@link #parseServerMessage(JsonObject)} permanently filters some rows the
     * live pipeline admits — the {@code "No response requested."} assistant
     * placeholder and command-tag user rows (the live handlers filter neither).
     * Consumers that compare a loaded history against the live list (the
     * staleness guard in SessionMessageOrchestrator) must count only rows the
     * parser would keep, or one filtered row makes the live list permanently
     * longer than any history read and every later reload is rejected.</p>
     *
     * @param message live session message
     * @return true when a history read could produce this row
     */
    static boolean isHistoryReproducible(ClaudeSession.Message message) {
        if (message.type == ClaudeSession.Message.Type.SYSTEM) {
            return isCompactBoundaryRaw(message.raw);
        }
        if (message.type == ClaudeSession.Message.Type.ASSISTANT) {
            return message.content == null
                    || !NO_RESPONSE_REQUESTED.equals(message.content.trim());
        }
        if (message.type == ClaudeSession.Message.Type.USER) {
            if (isCompactSummaryRaw(message.raw)) {
                // The summary is a persisted user row; the command-tag filter
                // exists for CLI bookkeeping, not for quoted transcript text.
                return true;
            }
            return message.raw == null || !shouldFilterCommandMessage(message.raw, "user");
        }
        // ERROR bubbles and other synthesized rows are never persisted.
        return false;
    }

    /**
     * Check whether the message contains a tool_result.
     */
    public boolean hasToolResult(JsonObject msg) {
        return hasContentBlockType(msg, "tool_result");
    }

    public boolean hasImageContent(JsonObject msg) {
        return hasContentBlockType(msg, "image");
    }

    private boolean hasContentBlockType(JsonObject msg, String blockType) {
        if (msg.has("content") && containsContentBlockType(msg.get("content"), blockType)) {
            return true;
        }
        if (msg.has("message") && msg.get("message").isJsonObject()) {
            JsonObject message = msg.getAsJsonObject("message");
            if (message.has("content") && containsContentBlockType(message.get("content"), blockType)) {
                return true;
            }
        }
        return false;
    }

    private boolean containsContentBlockType(JsonElement contentElement, String blockType) {
        if (contentElement == null || !contentElement.isJsonArray()) {
            return false;
        }

        JsonArray contentArray = contentElement.getAsJsonArray();
        for (int i = 0; i < contentArray.size(); i++) {
            JsonElement element = contentArray.get(i);
            if (element.isJsonObject()) {
                JsonObject block = element.getAsJsonObject();
                if (block.has("type") && blockType.equals(block.get("type").getAsString())) {
                    return true;
                }
            }
        }

        return false;
    }

    /**
     * Extract the message content.
     */
    public String extractMessageContent(JsonObject msg) {
        if (msg.has("type") && "user".equals(msg.get("type").getAsString())) {
            msg = PluginIdeContext.visibleMessage(msg);
        }
        if (!msg.has("message")) {
            if (msg.has("content")) {
                return extractContentFromElement(msg.get("content"));
            }
            return "";
        }

        JsonObject message = msg.getAsJsonObject("message");
        if (!message.has("content") || message.get("content").isJsonNull()) {
            return "";
        }

        return extractContentFromElement(message.get("content"));
    }

    /**
     * Extract content from a JsonElement.
     */
    private String extractContentFromElement(JsonElement contentElement) {
        if (contentElement.isJsonPrimitive()) {
            return contentElement.getAsString();
        }

        if (contentElement.isJsonArray()) {
            return extractFromArrayContent(contentElement.getAsJsonArray());
        }

        if (contentElement.isJsonObject()) {
            JsonObject contentObj = contentElement.getAsJsonObject();
            if (contentObj.has("text") && !contentObj.get("text").isJsonNull()) {
                return contentObj.get("text").getAsString();
            }
            LOG.warn("Content is an object but has no 'text' field: " + contentObj.toString());
        }

        return "";
    }

    /**
     * Extract text from array-format content.
     */
    private String extractFromArrayContent(JsonArray contentArray) {
        StringBuilder sb = new StringBuilder();
        boolean hasContent = false;

        for (int i = 0; i < contentArray.size(); i++) {
            JsonElement element = contentArray.get(i);
            if (element.isJsonObject()) {
                JsonObject block = element.getAsJsonObject();
                String blockType = (block.has("type") && !block.get("type").isJsonNull())
                    ? block.get("type").getAsString()
                    : null;

                if ("text".equals(blockType) && block.has("text") && !block.get("text").isJsonNull()) {
                    if (sb.length() > 0) {
                        sb.append("\n");
                    }
                    sb.append(block.get("text").getAsString());
                    hasContent = true;
                } else if ("tool_use".equals(blockType)) {
                    // Skip tool_use block, don't display tool usage text
                } else if ("thinking".equals(blockType)) {
                    // Skip thinking block, don't display fixed text
                } else if ("image".equals(blockType)) {
                    // Skip image block, don't display fixed text
                }
            } else if (element.isJsonPrimitive()) {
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
}
