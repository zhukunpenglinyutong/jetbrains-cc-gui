package com.github.claudecodegui.handler.history;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Set;

/** Checks whether source order alone can establish that a historical call ran. */
final class CodexExecSourceOrder {
    private static final Set<String> BLOCK_KEYWORDS = Set.of("else", "try", "finally", "do");
    private static final Set<String> SKIPPING_KEYWORDS = Set.of("else", "while", "do");
    private static final Set<String> HEADED_KEYWORDS = Set.of("if", "for", "switch");
    // A var can be the bare body of a condition; these two can only begin a new statement.
    private static final Set<String> LEXICAL_KEYWORDS = Set.of("const", "let");

    private record Frame(int open, boolean conditional, boolean head, boolean block) { }

    private CodexExecSourceOrder() { }

    static int identifierEnd(String script, int start) {
        int end = start + 1;
        while (end < script.length() && CodexExecHistoryReplay.isJavaScriptIdentifierPart(script.charAt(end))) {
            end++;
        }
        return end;
    }

    static boolean reachesCallInSourceOrder(String script, int position) {
        List<Integer> arrows = new ArrayList<>();
        int depth = 0;
        int braces = 0;
        for (int cursor = 0; cursor < position; cursor++) {
            char value = script.charAt(cursor);
            if (value == '\'' || value == '"' || value == '`') {
                int end = CodexExecHistoryReplay.skipJavaScriptString(script, cursor);
                if (end > position) {
                    return false;
                }
                cursor = end - 1;
                continue;
            }
            if (value == '/') {
                int end = CodexExecHistoryReplay.skipTrivia(script, cursor, script.length());
                if (end <= cursor || end > position) {
                    return false;
                }
                cursor = end - 1;
                continue;
            }
            if (value == '=' && cursor + 1 < position && script.charAt(cursor + 1) == '>') {
                int body = CodexExecHistoryReplay.skipTrivia(script, cursor + 2, script.length());
                if (body < script.length() && script.charAt(body) == '{') {
                    int end = CodexExecHistoryReplay.findMatchingObjectEnd(script, body);
                    if (end < body || end >= position) {
                        return false;
                    }
                    cursor = end;
                } else {
                    arrows.add(depth);
                    cursor++;
                }
                continue;
            }
            if (value == '(' || value == '[' || value == '{') {
                depth++;
                if (value == '{') {
                    braces++;
                }
                continue;
            }
            if (value == ')' || value == ']' || value == '}') {
                int scope = depth;
                arrows.removeIf(arrow -> arrow >= scope);
                depth--;
                if (value == '}') {
                    braces--;
                }
                continue;
            }
            if (value == ',' || value == ';') {
                int scope = depth;
                arrows.removeIf(arrow -> arrow >= scope);
            }
        }
        // Deferred callbacks and conditional blocks need their own execution evidence, not lexical ordering.
        return arrows.isEmpty() && braces == 0 && !followsCondition(script, position);
    }

    /** A bare if/else/loop, a short circuit, exit() or an unused default in the current statement can skip a call. */
    private static boolean followsCondition(String script, int position) {
        Deque<Frame> frames = new ArrayDeque<>();
        boolean conditional = false;
        boolean head = false;
        char previous = '\0';
        String previousWord = null;
        int cursor = 0;
        while (cursor < position) {
            char value = script.charAt(cursor);
            int next = cursor + 1;
            String word = null;
            if (value == '/' || Character.isWhitespace(value)) {
                // Trivia is not a token, so it cannot stand between a keyword and the block it opens.
                cursor = Math.max(next, CodexExecHistoryReplay.skipTrivia(script, cursor, script.length()));
                continue;
            }
            switch (value) {
                case '\'', '"', '`' -> next = CodexExecHistoryReplay.skipJavaScriptString(script, cursor);
                case '(', '[', '{' -> {
                    boolean block = value == '{' && (previous == '\0' || ");{}".indexOf(previous) >= 0
                            || BLOCK_KEYWORDS.contains(String.valueOf(previousWord)));
                    frames.push(new Frame(cursor, conditional, head && value == '(', block));
                    head &= value != '(';
                    conditional = false;
                }
                case ')', ']', '}' -> {
                    Frame frame = frames.poll();
                    // The head of if/for/switch always runs; its body does not, until a closing block ends the statement.
                    conditional = frame != null && !frame.block() && (frame.conditional() || frame.head());
                }
                // Only the first clause of a C-style for head is certain to run.
                case ';' -> conditional = frames.peek() != null && frames.peek().head();
                case '?' -> conditional = true;
                case '&', '|' -> conditional |= next < position && script.charAt(next) == value;
                default -> {
                    if (CodexExecHistoryReplay.isJavaScriptIdentifierPart(value)) {
                        next = identifierEnd(script, cursor);
                        word = cursor > 0 && script.charAt(cursor - 1) == '.' ? null : script.substring(cursor, next);
                        if ("exit".equals(word)) {
                            // Everything after a reachable exit() may never run, though the script still reports success.
                            return true;
                        }
                        conditional = SKIPPING_KEYWORDS.contains(String.valueOf(word))
                                || conditional && !LEXICAL_KEYWORDS.contains(String.valueOf(word));
                        head |= HEADED_KEYWORDS.contains(String.valueOf(word));
                    }
                }
            }
            previous = script.charAt(next - 1);
            previousWord = word;
            cursor = next;
        }
        return conditional || frames.stream().anyMatch(frame -> frame.conditional() || closesIntoBinding(script, frame.open()));
    }

    /** Defaults in parameter lists and destructuring patterns run only when their value is missing. */
    private static boolean closesIntoBinding(String script, int open) {
        char value = script.charAt(open);
        int close = value == '(' ? CodexExecHistoryReplay.findMatchingParenthesisEnd(script, open)
                : value == '[' ? CodexExecHistoryReplay.findMatchingArrayEnd(script, open) : CodexExecHistoryReplay.findMatchingObjectEnd(script, open);
        int next = close < open ? script.length() : CodexExecHistoryReplay.skipTrivia(script, close + 1, script.length());
        return script.startsWith("=>", next) || value != '(' && script.startsWith("=", next) && !script.startsWith("==", next);
    }

    static int expressionEnd(String script, int start) {
        int end = start;
        int depth = 0;
        while (end < script.length()) {
            char value = script.charAt(end);
            if (value == '\'' || value == '"' || value == '`') {
                end = CodexExecHistoryReplay.skipJavaScriptString(script, end);
                continue;
            }
            if (value == '/') {
                // A delimiter inside a comment does not end the initializer.
                end = Math.max(end + 1, CodexExecHistoryReplay.skipTrivia(script, end, script.length()));
                continue;
            }
            if (value == '(' || value == '[' || value == '{') {
                depth++;
            } else if (value == ')' || value == ']' || value == '}') {
                depth--;
            } else if (value == ';' && depth == 0) {
                return end;
            }
            end++;
        }
        return -1;
    }
}
