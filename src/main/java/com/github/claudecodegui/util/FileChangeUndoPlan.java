package com.github.claudecodegui.util;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.function.UnaryOperator;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** A validated baseline; null content means that no file existed before the edits. */
public record FileChangeUndoPlan(String filePath, String content) {
    private static final Pattern HUNK = Pattern.compile("^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@.*");
    private static final String NOT_REVERSIBLE = "This edit cannot be reversed safely from its recorded details";

    /** IntelliJ normalizes backslashes to separators even on POSIX, potentially targeting a different file. */
    public static void requireUnambiguousVfsPath(String path) {
        require(PlatformUtils.isWindows() || path.indexOf('\\') < 0, NOT_REVERSIBLE);
    }

    /** Freeze every path against the same directory as the reviewed target. */
    public static JsonArray resolveOperationPaths(JsonArray operations, UnaryOperator<String> resolve) {
        require(operations != null && !operations.isEmpty(), "No operations to undo");
        JsonArray frozen = operations.deepCopy();
        for (JsonElement element : frozen) {
            JsonObject operation = element.getAsJsonObject();
            for (String key : List.of("moveFrom", "creationPath")) {
                if (hasRecordedText(operation, key) && !string(operation, key).isBlank()) {
                    operation.addProperty(key, resolve.apply(string(operation, key)));
                }
            }
        }
        return frozen;
    }

    private static JsonArray withLegacyCreation(JsonArray operations) {
        require(operations != null && !operations.isEmpty(), "No operations to undo");
        JsonArray recorded = operations.deepCopy();
        JsonObject creation = recorded.get(0).getAsJsonObject();
        require(string(creation, "oldString").isEmpty(), NOT_REVERSIBLE);
        creation.addProperty("fileChangeKind", "add");
        return recorded;
    }

    /** Rebuilds a complete baseline while respecting the review's file status. */
    public static FileChangeUndoPlan rebuildForReview(String filePath, String content, JsonArray operations,
                                                       String status, boolean legacyCreation) {
        FileChangeUndoPlan plan = rebuild(filePath, content, legacyCreation ? withLegacyCreation(operations) : operations);
        // The Webview downgrades an addition to modified when another chat touched
        // the path. Its original creation record alone must not authorize deletion.
        require(plan.content() != null || "A".equals(status), "Cannot undo file creation for a shared or modified file");
        return plan;
    }

    /** Reverses recorded operations without changing any files. */
    public static FileChangeUndoPlan rebuild(String filePath, String content, JsonArray operations) {
        if (operations == null || operations.isEmpty()) {
            throw new IllegalArgumentException("No operations to undo");
        }
        String path = filePath;
        String before = content;
        for (int index = operations.size() - 1; index >= 0; index--) {
            JsonObject op = operations.get(index).getAsJsonObject();
            String kind = string(op, "fileChangeKind");
            String oldText = string(op, "oldString");
            String newText = string(op, "newString");
            if ("add".equals(kind)) {
                // A ledger receipt for another path cannot authorize deletion,
                // even when both files happen to have identical contents.
                if (op.has("ledgerKey") || op.has("creationPath")) {
                    require(hasRecordedText(op, "creationPath") && path.equals(string(op, "creationPath")), NOT_REVERSIBLE);
                }
                require(isOldTextKnown(op) && hasRecordedText(op, "newString"), NOT_REVERSIBLE);
                // An already absent file is as undone as this reversal can make it;
                // only surviving content may veto the deletion.
                require(before == null || normalize(before).equals(normalize(newText)),
                        "Added file has changed since the recorded edit");
                before = null;
            } else if ("delete".equals(kind)) {
                require(isOldTextKnown(op) && hasRecordedText(op, "oldString"), "The transcript did not record the deleted file content");
                require(before == null, "Deleted file has been recreated since the recorded edit");
                before = oldText;
            } else {
                // A legacy write names no prior content, so reversing it could only blank the file.
                require(isOldTextKnown(op) && (!kind.isEmpty() || !oldText.isEmpty() || newText.isEmpty()), NOT_REVERSIBLE);
                require(before != null, "Modified file no longer exists");
                String patch = string(op, "patch");
                if (!patch.isEmpty()) {
                    before = reverseHunk(before, patch);
                } else if (!oldText.equals(newText)) {
                    require(hasRecordedText(op, "oldString") && hasRecordedText(op, "newString"), NOT_REVERSIBLE);
                    before = reverseReplacement(before, oldText, newText);
                }
            }
            String moveFrom = string(op, "moveFrom");
            if (!moveFrom.isEmpty()) {
                path = moveFrom;
            }
        }
        return new FileChangeUndoPlan(path, before);
    }

    private static String reverseReplacement(String content, String oldText, String newText) {
        require(!newText.isEmpty(), "Deletion cannot be restored without its patch location");
        // Match on the same line separators as the IDE so another occurrence
        // with different separators cannot look like a unique match.
        String normalized = normalize(content);
        String replacement = normalize(newText);
        int position = normalized.indexOf(replacement);
        require(position >= 0, "Current file no longer matches the recorded edit");
        require(normalized.indexOf(replacement, position + 1) < 0, "Recorded edit matches multiple locations in the current file");
        int start = position;
        int end = position + replacement.length();
        if (normalized.length() != content.length()) {
            start = LineSeparatorUtil.mapToOriginalPosition(content, normalized, start);
            end = LineSeparatorUtil.mapToOriginalPosition(content, normalized, end);
        }
        String matched = content.substring(start, end);
        String restored = LineSeparatorUtil.normalizeToMatch(oldText, matched.indexOf('\n') >= 0 ? matched : content);
        return content.substring(0, start) + restored + content.substring(end);
    }

    private static String reverseHunk(String content, String patch) {
        String[] patchLines = normalize(patch).split("\n", -1);
        require(patchLines.length > 0 && patchLines[0].startsWith("@@"), "Invalid patch hunk");
        List<String> expected = new ArrayList<>();
        List<String> restored = new ArrayList<>();
        boolean oldNoNewline = false;
        boolean hasEndMarker = false;
        char previousPrefix = ' ';
        for (int index = 1; index < patchLines.length; index++) {
            String line = patchLines[index];
            if (line.equals("\\ No newline at end of file")) {
                hasEndMarker = true;
                oldNoNewline |= previousPrefix != '+';
                continue;
            }
            if (line.isEmpty()) {
                continue;
            }
            char prefix = line.charAt(0);
            require(prefix == '+' || prefix == '-' || prefix == ' ', "Invalid patch body");
            if (prefix != '-') {
                expected.add(line.substring(1));
            }
            if (prefix != '+') {
                restored.add(line.substring(1));
            }
            previousPrefix = prefix;
        }
        String normalized = normalize(content);
        boolean finalNewline = normalized.endsWith("\n");
        List<String> lines = new ArrayList<>(Arrays.asList(normalized.split("\n", -1)));
        if (finalNewline || normalized.isEmpty()) {
            lines.remove(lines.size() - 1);
        }
        Matcher location = HUNK.matcher(patchLines[0]);
        int position = -1;
        if (location.matches()) {
            int start = Integer.parseInt(location.group(3));
            position = "0".equals(location.group(4)) ? start : Math.max(0, start - 1);
        }
        if (!matchesAt(lines, expected, position)) {
            // Context may shift after unrelated edits, but an ambiguous match
            // cannot safely identify which occurrence belongs to this session.
            require(!expected.isEmpty(), "Deletion patch has no recorded position");
            position = -1;
            for (int candidate = 0; candidate <= lines.size() - expected.size(); candidate++) {
                if (matchesAt(lines, expected, candidate)) {
                    require(position == -1, "Patch context is ambiguous in the current file");
                    position = candidate;
                }
            }
            require(position >= 0, "Current file no longer matches the patch context");
        }
        boolean touchesEnd = position + expected.size() == lines.size();
        lines.subList(position, position + expected.size()).clear();
        lines.addAll(position, restored);
        if (touchesEnd && hasEndMarker) {
            finalNewline = !oldNoNewline;
        }
        String result = String.join("\n", lines) + (finalNewline && !lines.isEmpty() ? "\n" : "");
        return content.contains("\r\n") ? result.replace("\n", "\r\n") : result;
    }

    private static boolean matchesAt(List<String> lines, List<String> expected, int position) {
        return position >= 0 && position + expected.size() <= lines.size()
                && lines.subList(position, position + expected.size()).equals(expected);
    }

    private static boolean isOldTextKnown(JsonObject op) {
        return !op.has("oldStringKnown") || op.get("oldStringKnown").isJsonNull() || op.get("oldStringKnown").getAsBoolean();
    }

    private static boolean hasRecordedText(JsonObject op, String key) {
        JsonElement value = op.get(key);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString();
    }

    private static String string(JsonObject object, String key) {
        return object.has(key) && !object.get(key).isJsonNull() ? object.get(key).getAsString() : "";
    }

    private static String normalize(String content) {
        return content.replace("\r\n", "\n");
    }

    private static void require(boolean condition, String error) {
        if (!condition) {
            throw new IllegalArgumentException(error);
        }
    }
}
