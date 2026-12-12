package com.github.claudecodegui.permission.nativeDiff;

import com.github.claudecodegui.util.PlatformUtils;
import com.github.claudecodegui.util.WslPathUtil;
import com.google.gson.JsonObject;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.UnaryOperator;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Reconstructs a native proposal in memory; never writes the target file. */
public record FilePreview(
        Path path,
        String relativePath,
        Kind kind,
        String before,
        String after,
        boolean existed,
        Path realRoot,
        Path realPath
) {
    public enum Kind {
        ADD("add"),
        UPDATE("update"),
        DELETE("delete");

        private final String wireName;

        Kind(String wireName) {
            this.wireName = wireName;
        }

        public String wireName() {
            return wireName;
        }

        static Kind parse(String raw) {
            for (Kind value : values()) {
                if (value.wireName.equals(raw)) {
                    return value;
                }
            }
            throw new IllegalArgumentException("Unknown change kind: " + raw);
        }
    }

    private static final Pattern HUNK = Pattern.compile(
            "^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@.*$");
    private static final Pattern WSL_MNT_PATH = Pattern.compile("^/mnt/([a-zA-Z])(?:/(.*))?$");

    public static FilePreview read(Path root, JsonObject change) throws Exception {
        return read(root, change, PlatformUtils.isWindows(), WslPathUtil::convertWslPathToWindowsUnc);
    }

    static FilePreview read(
            Path root,
            JsonObject change,
            boolean isWindows,
            UnaryOperator<String> wslToUnc
    ) throws Exception {
        require(root != null, "Working directory is missing");
        Path normalizedRoot = root.toAbsolutePath().normalize();
        Path realRoot = normalizedRoot.toRealPath();
        String rawPath = required(change, "path");
        String resolvedPath = translateWslPath(normalizedRoot, rawPath, isWindows, wslToUnc);
        Path path = normalizedRoot.resolve(resolvedPath).normalize();
        require(path.startsWith(normalizedRoot), "File is outside the working directory");
        require(inside(path, realRoot), "File symlink escapes the working directory");
        JsonObject kindObject = change.has("kind") && change.get("kind").isJsonObject()
                ? change.getAsJsonObject("kind") : change;
        for (String key : List.of("movePath", "move_path", "newPath")) {
            require(text(change, key).isEmpty() && text(kindObject, key).isEmpty(),
                    "File move/rename preview is not supported natively");
        }
        String kindName = kindObject == change ? required(change, "kind") : required(kindObject, "type");
        Kind kind = Kind.parse(kindName);
        boolean exists = Files.exists(path);
        require(!exists || Files.isRegularFile(path), "Target is not a regular file");
        require((kind == Kind.ADD) != exists, "File existence does not match patch kind");
        String before = exists ? Files.readString(path, StandardCharsets.UTF_8) : "";
        String after;
        if (kind != Kind.UPDATE && (hasText(change, "content") || hasText(change, "diff"))) {
            // Native add/delete carries literal whole-file content in diff (which may be empty).
            String content = hasText(change, "content") ? text(change, "content") : text(change, "diff");
            require(kind != Kind.DELETE || before.equals(content),
                    "Target file content does not match delete preview");
            after = kind == Kind.ADD ? content : "";
        } else {
            after = apply(before, required(change, hasText(change, "diff") ? "diff" : "unified_diff"));
            require(kind != Kind.DELETE || after.isEmpty(),
                    "Delete patch does not remove the entire file");
        }
        String relativePath = normalizedRoot.relativize(path).toString().replace('\\', '/');
        return new FilePreview(
                path,
                relativePath,
                kind,
                before,
                after,
                exists,
                realRoot,
                exists ? path.toRealPath() : null);
    }

    /**
     * Translates a WSL Linux path returned by a WSL Codex daemon into a Windows
     * path matching {@code root} (either a drive path for {@code /mnt/<drive>/...}
     * or a WSL UNC path for distro-local paths such as {@code /home/...}).
     */
    static String translateWslPath(
            Path root,
            String rawPath,
            boolean isWindows,
            UnaryOperator<String> wslToUnc
    ) {
        if (!isWindows || rawPath == null || rawPath.isEmpty() || rawPath.charAt(0) != '/') {
            return rawPath;
        }
        String rootText = root == null ? "" : root.toString();
        String uncPrefix = extractWslUncPrefix(rootText);
        if (uncPrefix != null) {
            return joinWslUnc(uncPrefix, rawPath);
        }
        Matcher mnt = WSL_MNT_PATH.matcher(rawPath);
        if (mnt.matches()) {
            String drive = mnt.group(1).toUpperCase(Locale.ROOT);
            String rest = mnt.group(2);
            if (rest == null || rest.isEmpty()) {
                return drive + ":\\";
            }
            return drive + ":\\" + rest.replace('/', '\\');
        }
        String unc = wslToUnc == null ? null : wslToUnc.apply(rawPath);
        return unc != null && !unc.isEmpty() ? unc : rawPath;
    }

    private static String extractWslUncPrefix(String path) {
        if (path == null || (!path.startsWith("\\\\wsl") && !path.startsWith("//wsl"))) {
            return null;
        }
        String normalized = path.replace('\\', '/');
        int hostEnd = normalized.indexOf('/', 2);
        if (hostEnd <= 2) {
            return null;
        }
        int distroStart = hostEnd + 1;
        int distroEnd = normalized.indexOf('/', distroStart);
        String host = normalized.substring(2, hostEnd);
        String distro = distroEnd < 0
                ? normalized.substring(distroStart)
                : normalized.substring(distroStart, distroEnd);
        if (host.isEmpty() || distro.isEmpty()) {
            return null;
        }
        return "\\\\" + host + "\\" + distro;
    }

    private static String joinWslUnc(String uncPrefix, String linuxPath) {
        String tail = linuxPath.replace('/', '\\');
        while (tail.startsWith("\\")) {
            tail = tail.substring(1);
        }
        return tail.isEmpty() ? uncPrefix + "\\" : uncPrefix + "\\" + tail;
    }

    public boolean unchanged() {
        try {
            return inside(path, realRoot)
                    && existed == Files.exists(path)
                    && (!existed || (Files.isRegularFile(path)
                    && path.toRealPath().equals(realPath)
                    && before.equals(Files.readString(path, StandardCharsets.UTF_8))));
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean inside(Path path, Path realRoot) throws Exception {
        Path ancestor = path;
        while (ancestor != null && !Files.exists(ancestor, LinkOption.NOFOLLOW_LINKS)) {
            ancestor = ancestor.getParent();
        }
        return ancestor != null && ancestor.toRealPath().startsWith(realRoot);
    }

    /**
     * Applies unified hunks only when coordinates and source context match,
     * preserving each individual line's original line ending (LF vs CRLF).
     */
    public static String apply(String before, String patch) {
        List<String> sourceLines = new ArrayList<>();
        List<String> sourceEndings = new ArrayList<>();
        splitLinesPreservingEndings(before, sourceLines, sourceEndings);

        List<String> outLines = new ArrayList<>();
        List<String> outEndings = new ArrayList<>();
        String[] changes = patch.replace("\r\n", "\n").split("\n", -1);
        int cursor = 0;
        boolean found = false;
        String fallbackEnding = firstNonEmptyEnding(sourceEndings);

        for (int i = 0; i < changes.length; i++) {
            Matcher hunk = HUNK.matcher(changes[i]);
            if (!hunk.matches()) {
                if (!found && (changes[i].startsWith("--- ") || changes[i].startsWith("+++ ")
                        || changes[i].startsWith("diff ") || changes[i].startsWith("index ")
                        || changes[i].isEmpty())) {
                    continue;
                }
                if (changes[i].isEmpty() && i == changes.length - 1) {
                    continue;
                }
                throw new IllegalArgumentException("Unrecognized patch header or line");
            }
            found = true;
            int oldCount = hunk.group(2) == null ? 1 : Integer.parseInt(hunk.group(2));
            int newCount = hunk.group(4) == null ? 1 : Integer.parseInt(hunk.group(4));
            int start = Integer.parseInt(hunk.group(1));
            int target = oldCount == 0 ? start : start - 1;
            require(target >= cursor && target <= sourceLines.size(), "Invalid hunk start line");
            for (int k = cursor; k < target; k++) {
                outLines.add(sourceLines.get(k));
                outEndings.add(sourceEndings.get(k));
            }
            cursor = target;
            int newStart = Integer.parseInt(hunk.group(3));
            require(outLines.size() == (newCount == 0 ? newStart : newStart - 1),
                    "Target hunk line number mismatch");
            int oldRead = 0;
            int newRead = 0;
            String preferredAddEnding = previousNonEmptyEnding(outEndings, fallbackEnding);
            while (i + 1 < changes.length && !changes[i + 1].startsWith("@@")) {
                String line = changes[++i];
                if (line.isEmpty()) {
                    if (i == changes.length - 1) {
                        break;
                    }
                    // Unified diffs sometimes omit the leading space on blank context lines.
                    if (oldRead < oldCount && newRead < newCount
                            && cursor < sourceLines.size() && sourceLines.get(cursor).isEmpty()) {
                        String ending = sourceEndings.get(cursor);
                        cursor++;
                        oldRead++;
                        outLines.add("");
                        outEndings.add(ending);
                        newRead++;
                        if (!ending.isEmpty()) {
                            preferredAddEnding = ending;
                        }
                        continue;
                    }
                }
                if (line.equals("\\ No newline at end of file")) {
                    continue;
                }
                require(!line.isEmpty() && " +-".indexOf(line.charAt(0)) >= 0, "Invalid hunk line");
                char prefix = line.charAt(0);
                String value = line.substring(1);
                boolean noNewlineNext = i + 1 < changes.length
                        && changes[i + 1].equals("\\ No newline at end of file");
                if (prefix == ' ') {
                    require(cursor < sourceLines.size() && sourceLines.get(cursor).equals(value),
                            "Hunk context does not match source file");
                    String ending = sourceEndings.get(cursor);
                    cursor++;
                    oldRead++;
                    outLines.add(value);
                    outEndings.add(noNewlineNext ? "" : ending);
                    newRead++;
                    if (!ending.isEmpty()) {
                        preferredAddEnding = ending;
                    }
                } else if (prefix == '-') {
                    require(cursor < sourceLines.size() && sourceLines.get(cursor).equals(value),
                            "Hunk context does not match source file");
                    String removedEnding = sourceEndings.get(cursor);
                    if (!removedEnding.isEmpty()) {
                        preferredAddEnding = removedEnding;
                    }
                    cursor++;
                    oldRead++;
                } else {
                    outLines.add(value);
                    outEndings.add(noNewlineNext ? "" : preferredAddEnding);
                    newRead++;
                }
            }
            require(oldRead == oldCount && newRead == newCount, "Hunk line count mismatch");
        }
        require(found, "Patch contains no unified diff hunks");
        for (int k = cursor; k < sourceLines.size(); k++) {
            outLines.add(sourceLines.get(k));
            outEndings.add(sourceEndings.get(k));
        }
        StringBuilder result = new StringBuilder();
        for (int k = 0; k < outLines.size(); k++) {
            result.append(outLines.get(k)).append(outEndings.get(k));
        }
        return result.toString();
    }

    private static void splitLinesPreservingEndings(String text, List<String> lines, List<String> endings) {
        if (text.isEmpty()) {
            return;
        }
        int start = 0;
        int len = text.length();
        for (int i = 0; i < len; i++) {
            char c = text.charAt(i);
            if (c == '\n') {
                if (i > start && text.charAt(i - 1) == '\r') {
                    lines.add(text.substring(start, i - 1));
                    endings.add("\r\n");
                } else {
                    lines.add(text.substring(start, i));
                    endings.add("\n");
                }
                start = i + 1;
            }
        }
        if (start < len) {
            lines.add(text.substring(start));
            endings.add("");
        }
    }

    private static String firstNonEmptyEnding(List<String> endings) {
        for (String ending : endings) {
            if (!ending.isEmpty()) {
                return ending;
            }
        }
        return "\n";
    }

    private static String previousNonEmptyEnding(List<String> endings, String fallback) {
        for (int i = endings.size() - 1; i >= 0; i--) {
            if (!endings.get(i).isEmpty()) {
                return endings.get(i);
            }
        }
        return fallback;
    }

    static String text(JsonObject object, String field) {
        return hasText(object, field) ? object.get(field).getAsString() : "";
    }

    private static boolean hasText(JsonObject object, String field) {
        return object.has(field) && object.get(field).isJsonPrimitive()
                && object.getAsJsonPrimitive(field).isString();
    }

    private static String required(JsonObject object, String field) {
        require(hasText(object, field), "Missing required field: " + field);
        return text(object, field);
    }

    private static void require(boolean condition, String message) {
        if (!condition) {
            throw new IllegalArgumentException(message);
        }
    }
}
