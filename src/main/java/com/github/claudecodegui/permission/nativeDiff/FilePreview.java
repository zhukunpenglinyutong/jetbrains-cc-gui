package com.github.claudecodegui.permission.nativeDiff;

import com.github.claudecodegui.util.PlatformUtils;
import com.github.claudecodegui.util.WslPathUtil;
import com.google.gson.JsonObject;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.function.UnaryOperator;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Reconstructs a native proposal in memory; never writes the target file. */
public record FilePreview(
        Path path,
        String before,
        String after,
        boolean existed,
        Path realRoot,
        Path realPath
) {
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
        String kind = kindObject == change ? required(change, "kind") : required(kindObject, "type");
        require(List.of("add", "update", "delete").contains(kind), "Unknown change kind: " + kind);
        boolean exists = Files.exists(path);
        require(!exists || Files.isRegularFile(path), "Target is not a regular file");
        require("add".equals(kind) != exists, "File existence does not match patch kind");
        String before = exists ? Files.readString(path, StandardCharsets.UTF_8) : "";
        String after;
        if (!"update".equals(kind) && (hasText(change, "content") || hasText(change, "diff"))) {
            // Native add/delete carries literal whole-file content in diff.
            String content = hasText(change, "content") ? text(change, "content") : text(change, "diff");
            require(!"delete".equals(kind) || before.equals(content),
                    "Target file content does not match delete preview");
            after = "add".equals(kind) ? content : "";
        } else {
            after = apply(before, required(change, hasText(change, "diff") ? "diff" : "unified_diff"));
            require(!"delete".equals(kind) || after.isEmpty(),
                    "Delete patch does not remove the entire file");
        }
        return new FilePreview(path, before, after, exists, realRoot, exists ? path.toRealPath() : null);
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

    /** Applies unified hunks only when coordinates and source context match. */
    public static String apply(String before, String patch) {
        String normalized = before.replace("\r\n", "\n");
        List<String> source = lines(normalized);
        List<String> output = new ArrayList<>();
        String[] changes = patch.replace("\r\n", "\n").split("\n", -1);
        int cursor = 0;
        boolean found = false;
        boolean newline = normalized.endsWith("\n");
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
            require(target >= cursor && target <= source.size(), "Invalid hunk start line");
            output.addAll(source.subList(cursor, target));
            cursor = target;
            int newStart = Integer.parseInt(hunk.group(3));
            require(output.size() == (newCount == 0 ? newStart : newStart - 1),
                    "Target hunk line number mismatch");
            int oldRead = 0;
            int newRead = 0;
            while (i + 1 < changes.length && !changes[i + 1].startsWith("@@")) {
                String line = changes[++i];
                if (line.isEmpty()) {
                    if (i == changes.length - 1) {
                        break;
                    }
                    // Unified diffs sometimes omit the leading space on blank context lines.
                    if (oldRead < oldCount && newRead < newCount
                            && cursor < source.size() && source.get(cursor).isEmpty()) {
                        cursor++;
                        oldRead++;
                        output.add("");
                        newRead++;
                        newline = !(i + 1 < changes.length
                                && changes[i + 1].equals("\\ No newline at end of file"));
                        continue;
                    }
                }
                if (line.equals("\\ No newline at end of file")) {
                    continue;
                }
                require(!line.isEmpty() && " +-".indexOf(line.charAt(0)) >= 0, "Invalid hunk line");
                char prefix = line.charAt(0);
                String value = line.substring(1);
                if (prefix != '+') {
                    require(cursor < source.size() && source.get(cursor).equals(value),
                            "Hunk context does not match source file");
                    cursor++;
                    oldRead++;
                }
                if (prefix != '-') {
                    output.add(value);
                    newRead++;
                    newline = !(i + 1 < changes.length
                            && changes[i + 1].equals("\\ No newline at end of file"));
                }
            }
            require(oldRead == oldCount && newRead == newCount, "Hunk line count mismatch");
        }
        require(found, "Patch contains no unified diff hunks");
        if (cursor < source.size()) {
            newline = normalized.endsWith("\n");
        }
        output.addAll(source.subList(cursor, source.size()));
        String after = String.join("\n", output) + (!output.isEmpty() && newline ? "\n" : "");
        return before.contains("\r\n") ? after.replace("\n", "\r\n") : after;
    }

    private static List<String> lines(String text) {
        if (text.isEmpty()) {
            return List.of();
        }
        List<String> result = new ArrayList<>(Arrays.asList(text.split("\n", -1)));
        if (text.endsWith("\n")) {
            result.remove(result.size() - 1);
        }
        return result;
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
