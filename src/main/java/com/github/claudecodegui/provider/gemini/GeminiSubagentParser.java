package com.github.claudecodegui.provider.gemini;

import com.github.claudecodegui.provider.gemini.GeminiSubagentHistoryLoader.CompletionMessage;

import java.nio.charset.StandardCharsets;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Decodes parent-step completions and matches tool calls to their child conversations. */
final class GeminiSubagentParser {

    private static final Pattern MESSAGE_PATTERN = Pattern.compile(
            "\\[Message\\]\\s+timestamp=\\S+\\s+sender=([^\\s]+)\\s+priority=\\S+\\s+content=(.*)",
            Pattern.DOTALL
    );
    private static final Pattern CONVERSATION_ID_PATTERN = Pattern.compile(
            "(?:conversationId|conversation_id)[\"']?\\s*[:=]\\s*[\"']?"
                    + "([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})",
            Pattern.CASE_INSENSITIVE
    );

    private GeminiSubagentParser() {
    }

    static CompletionMessage parseCompletionEnvelope(byte[] payload) {
        if (payload == null || payload.length == 0) {
            return null;
        }
        String text = new String(payload, StandardCharsets.UTF_8);
        return parseCompletionEnvelope(text);
    }

    static CompletionMessage parseCompletionEnvelope(String text) {
        if (text == null || text.isEmpty()) {
            return null;
        }
        int searchFrom = 0;
        while (searchFrom < text.length()) {
            int idx = text.indexOf("[Message] ", searchFrom);
            if (idx < 0) {
                break;
            }
            String candidate = text.substring(idx);
            Matcher matcher = MESSAGE_PATTERN.matcher(candidate);
            if (matcher.matches()) {
                String sender = matcher.group(1);
                String content = matcher.group(2);
                if (sender != null && !sender.contains("/task-") && !sender.startsWith("task-") && content != null) {
                    String cleanContent = stripControlTail(content).trim();
                    if (!cleanContent.isEmpty()) {
                        return new CompletionMessage(sender, cleanContent);
                    }
                }
            }
            searchFrom = idx + "[Message] ".length();
        }
        return null;
    }

    private static String stripControlTail(String content) {
        for (int i = 0; i < content.length(); i++) {
            char c = content.charAt(i);
            if ((c < 0x20 && c != '\r' && c != '\n' && c != '\t') || c == 0x7F) {
                return content.substring(0, i);
            }
        }
        return content;
    }

    static List<String> extractConversationIds(String text) {
        if (text == null || text.isEmpty()) {
            return List.of();
        }
        Matcher matcher = CONVERSATION_ID_PATTERN.matcher(text);
        Set<String> unique = new LinkedHashSet<>();
        while (matcher.find()) {
            String candidate = matcher.group(1);
            if (GeminiHistoryReader.isSafeSessionId(candidate)) {
                unique.add(candidate);
            }
        }
        return unique.isEmpty() ? List.of() : List.copyOf(unique);
    }

    static String resolveAgentId(
            String requestedAgentId,
            String toolUseId,
            Map<String, List<String>> toolCallChildren
    ) {
        if (requestedAgentId != null && !requestedAgentId.isBlank()) {
            return requestedAgentId.trim();
        }
        if (toolUseId == null || toolUseId.isBlank() || toolCallChildren.isEmpty()) {
            return null;
        }
        String baseCallId = toolUseId.trim();
        int childIndex = 0;
        int sep = baseCallId.lastIndexOf("--");
        if (sep > 0 && sep + 2 < baseCallId.length()) {
            String suffix = baseCallId.substring(sep + 2);
            if (suffix.chars().allMatch(Character::isDigit)) {
                try {
                    childIndex = Integer.parseInt(suffix);
                    baseCallId = baseCallId.substring(0, sep);
                } catch (NumberFormatException ignored) {
                    childIndex = 0;
                }
            }
        }
        List<String> children = toolCallChildren.get(baseCallId);
        if (children != null && childIndex >= 0 && childIndex < children.size()) {
            return children.get(childIndex);
        }
        return null;
    }
}
