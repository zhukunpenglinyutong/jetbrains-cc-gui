package com.github.claudecodegui.session;

import com.github.claudecodegui.markdown.MarkdownReviewPrompt;
import com.google.gson.JsonPrimitive;

import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Short, single-line labels for IDE tabs, independent of generated history titles. */
final class FirstPromptTitle {
    private static final int LIMIT = 10;
    private static final Pattern CHARACTER = Pattern.compile("\\X");
    private static final Pattern SPACE = Pattern.compile("(?U)[\\s\\p{Cc}]+");

    private final Runnable changed;
    private volatile String title;
    private boolean waitingForStart;

    FirstPromptTitle(Runnable changed) {
        this.changed = changed;
    }

    String get() {
        return title;
    }

    void reset() {
        waitingForStart = false;
        if (title != null) {
            title = null;
            changed.run();
        }
    }

    void remember(String text) {
        if (title == null && !waitingForStart) {
            title = fromText(text);
            if (title != null) {
                changed.run();
            }
        }
    }

    /** A page can start in the middle. Use the committed directory, never a later question. */
    void readHistory(List<HistoryPrompt> directory, boolean hasEarlierTurns, List<ClaudeSession.Message> messages) {
        if (title != null) {
            return;
        }
        waitingForStart = false;
        if (hasEarlierTurns) {
            for (int i = 0; i < directory.size() && directory.get(i).turn() == i; i++) {
                remember(directory.get(i).text());
                if (title != null) {
                    return;
                }
            }
            waitingForStart = true;
            return;
        }
        for (ClaudeSession.Message message : messages) {
            if (message.type != ClaudeSession.Message.Type.USER || "[tool_result]".equals(message.content)
                    || MessageParser.isCompactSummaryRaw(message.raw)
                    || (message.raw != null && message.raw.get("isMeta") instanceof JsonPrimitive meta && meta.getAsBoolean())) {
                continue;
            }
            remember(message.content);
            if (title != null) {
                return;
            }
        }
    }

    static String fromText(String text) {
        if (text == null || text.isBlank()) {
            return null;
        }
        String review = MarkdownReviewPrompt.displaySummary(text);
        String line = SPACE.matcher(review == null ? text : review).replaceAll(" ").strip();
        // Count grapheme clusters so the last character can be a complete emoji or accented letter.
        Matcher characters = CHARACTER.matcher(line);
        int end = 0;
        for (int i = 0; i < LIMIT && characters.find(); i++) {
            end = characters.end();
        }
        return end == 0 ? null : line.substring(0, end).stripTrailing();
    }

}
