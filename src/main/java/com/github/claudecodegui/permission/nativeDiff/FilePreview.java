package com.github.claudecodegui.permission.nativeDiff;

import com.github.claudecodegui.util.PlatformUtils;
import com.github.claudecodegui.util.WslPathUtil;
import com.google.gson.JsonObject;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.BooleanSupplier;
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

    static final long MAX_PREVIEW_BYTES = 1024L * 1024L;
    static final int MAX_PREVIEW_LINES = 25_000;

    private static final Pattern HUNK = Pattern.compile(
            "^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@.*$");
    private static final Pattern WSL_MNT_PATH = Pattern.compile("^/mnt/([a-zA-Z])(?:/(.*))?$");

    public static FilePreview read(Path root, JsonObject change) throws Exception {
        return read(root, change, PlatformUtils.isWindows(), WslPathUtil::convertWslPathToWindowsUnc);
    }

    static Path normalizeRootPath(String sessionCwd, String projectBasePath) {
        return normalizeRootPath(
                sessionCwd,
                projectBasePath,
                PlatformUtils.isWindows(),
                WslPathUtil::convertWslPathToWindowsUnc);
    }

    /**
     * Resolves the effective working directory consistently with {@link #translateWslPath}
     * so a WSL Linux cwd reported by {@code thread/settings/updated} (such as {@code /mnt/c/proj}
     * or {@code /home/user/proj}) maps to the same Windows path form as proposed file paths.
     */
    static Path normalizeRootPath(
            String sessionCwd,
            String projectBasePath,
            boolean isWindows,
            UnaryOperator<String> wslToUnc
    ) {
        String rawCwd = sessionCwd != null && !sessionCwd.isBlank() ? sessionCwd : projectBasePath;
        if (rawCwd == null || rawCwd.isBlank()) {
            return null;
        }
        String translated = rawCwd;
        if (isWindows && rawCwd.charAt(0) == '/') {
            Matcher mnt = WSL_MNT_PATH.matcher(rawCwd);
            if (mnt.matches()) {
                String drive = mnt.group(1).toUpperCase(Locale.ROOT);
                String rest = mnt.group(2);
                translated = rest == null || rest.isEmpty()
                        ? drive + ":\\"
                        : drive + ":\\" + rest.replace('/', '\\');
            } else {
                String uncPrefix = extractWslUncPrefix(projectBasePath);
                if (uncPrefix != null) {
                    translated = joinWslUnc(uncPrefix, rawCwd);
                } else {
                    String unc = wslToUnc == null ? null : wslToUnc.apply(rawCwd);
                    if (unc != null && !unc.isEmpty()) {
                        translated = unc;
                    }
                }
            }
        }
        try {
            return Path.of(translated);
        } catch (InvalidPathException ignored) {
            return null;
        }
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
        if (exists) {
            require(Files.size(path) <= MAX_PREVIEW_BYTES, "Target file exceeds native preview size limit");
        }
        String before = exists ? Files.readString(path, StandardCharsets.UTF_8) : "";
        require(before.length() <= MAX_PREVIEW_BYTES, "Target file exceeds native preview size limit");
        String after;
        if (kind != Kind.UPDATE && (hasText(change, "content") || hasText(change, "diff"))) {
            // Native add/delete carries literal whole-file content in diff (which may be empty).
            String content = hasText(change, "content") ? text(change, "content") : text(change, "diff");
            require(content.length() <= MAX_PREVIEW_BYTES, "Patch payload exceeds native preview size limit");
            require(kind != Kind.DELETE || before.equals(content),
                    "Target file content does not match delete preview");
            after = kind == Kind.ADD ? content : "";
        } else {
            String patchText = required(change, hasText(change, "diff") ? "diff" : "unified_diff");
            require(patchText.length() <= MAX_PREVIEW_BYTES, "Patch payload exceeds native preview size limit");
            after = apply(before, patchText);
            require(kind != Kind.DELETE || after.isEmpty(),
                    "Delete patch does not remove the entire file");
        }
        require(after.length() <= MAX_PREVIEW_BYTES, "Resulting preview exceeds native preview size limit");
        String relativePath = formatRelativePath(normalizedRoot.relativize(path));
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

    /**
     * Returns true when two previews in the same batch target the same physical file,
     * including symlink aliases and case-insensitive volume aliases (both updates and additions).
     */
    static boolean samePhysicalTarget(FilePreview a, FilePreview b) {
        return samePhysicalTarget(a, b, null);
    }

    static boolean samePhysicalTarget(FilePreview a, FilePreview b, BooleanSupplier caseInsensitiveOverride) {
        if (a == null || b == null) {
            return false;
        }
        if (a.path().toString().equals(b.path().toString())) {
            return true;
        }
        if (a.realPath() != null && b.realPath() != null && a.realPath().equals(b.realPath())) {
            return true;
        }
        return samePhysicalPath(a.path(), b.path(), a.realRoot(), caseInsensitiveOverride);
    }

    /**
     * Compares two local paths by physical file identity: uses {@link Files#isSameFile}
     * when both exist, and falls back to real existing ancestor + case-sensitivity rules
     * when one or both paths do not exist yet (e.g. additions or unsaved buffers).
     */
    static boolean samePhysicalPath(Path a, Path b, Path realRoot) {
        return samePhysicalPath(a, b, realRoot, null);
    }

    static boolean samePhysicalPath(Path a, Path b, Path realRoot, BooleanSupplier caseInsensitiveOverride) {
        if (a == null || b == null) {
            return false;
        }
        Path normA = a.toAbsolutePath().normalize();
        Path normB = b.toAbsolutePath().normalize();
        // Use literal string equality here because WindowsPath.equals ignores case even on
        // case-sensitive NTFS directories or when testing explicit case-sensitivity policies.
        if (normA.toString().equals(normB.toString())) {
            return true;
        }
        try {
            if (Files.exists(normA) && Files.exists(normB)) {
                return Files.isSameFile(normA, normB);
            }
            Path canonicalA = resolveCanonicalTarget(normA);
            Path canonicalB = resolveCanonicalTarget(normB);
            if (canonicalA == null || canonicalB == null) {
                return false;
            }
            if (canonicalA.toString().equals(canonicalB.toString())) {
                return true;
            }
            if (canonicalA.getNameCount() != canonicalB.getNameCount()) {
                return false;
            }
            Path existingAncestorA = deepestExistingRealAncestor(normA);
            Path existingAncestorB = deepestExistingRealAncestor(normB);
            if (existingAncestorA == null || !existingAncestorA.equals(existingAncestorB)) {
                return false;
            }
            Path relA = existingAncestorA.relativize(canonicalA);
            Path relB = existingAncestorB.relativize(canonicalB);
            if (relA.getNameCount() != relB.getNameCount()) {
                return false;
            }
            boolean exactMatch = true;
            for (int i = 0; i < relA.getNameCount(); i++) {
                String segA = relA.getName(i).toString();
                String segB = relB.getName(i).toString();
                if (!segA.equals(segB)) {
                    exactMatch = false;
                }
                if (!segA.equalsIgnoreCase(segB)) {
                    return false;
                }
            }
            if (exactMatch) {
                return true;
            }
            return caseInsensitiveOverride != null
                    ? caseInsensitiveOverride.getAsBoolean()
                    : isCaseInsensitiveDirectory(existingAncestorA, realRoot);
        } catch (Exception ignored) {
            return false;
        }
    }

    private static Path resolveCanonicalTarget(Path path) throws Exception {
        Path ancestor = path;
        List<Path> suffix = new ArrayList<>();
        while (ancestor != null && !Files.exists(ancestor)) {
            Path fileName = ancestor.getFileName();
            if (fileName == null) {
                return null;
            }
            suffix.add(fileName);
            ancestor = ancestor.getParent();
        }
        if (ancestor == null) {
            return null;
        }
        Path resolved = ancestor.toRealPath();
        for (int i = suffix.size() - 1; i >= 0; i--) {
            resolved = resolved.resolve(suffix.get(i));
        }
        return resolved.normalize();
    }

    private static Path deepestExistingRealAncestor(Path path) throws Exception {
        Path ancestor = path;
        while (ancestor != null && !Files.exists(ancestor)) {
            ancestor = ancestor.getParent();
        }
        return ancestor == null ? null : ancestor.toRealPath();
    }

    /**
     * Read-only probe to determine whether the volume backing {@code dir} treats filenames
     * case-insensitively without writing anything to disk.
     */
    static boolean isCaseInsensitiveDirectory(Path dir, Path realRoot) {
        for (Path candidate = dir; candidate != null; candidate = candidate.getParent()) {
            Boolean detected = probePathCaseInsensitivity(candidate);
            if (detected != null) {
                return detected;
            }
            if (realRoot != null && candidate.equals(realRoot)) {
                break;
            }
        }
        if (realRoot != null) {
            Boolean detected = probePathCaseInsensitivity(realRoot);
            if (detected != null) {
                return detected;
            }
        }
        return PlatformUtils.isWindows() || PlatformUtils.isMac();
    }

    private static Boolean probePathCaseInsensitivity(Path existingPath) {
        Path fileName = existingPath.getFileName();
        Path parent = existingPath.getParent();
        if (fileName == null || parent == null) {
            return null;
        }
        String name = fileName.toString();
        String flipped = flipAsciiCase(name);
        if (flipped.equals(name)) {
            return null;
        }
        Path alternate = parent.resolve(flipped);
        try {
            if (!Files.exists(alternate, LinkOption.NOFOLLOW_LINKS)) {
                return false;
            }
            return Files.isSameFile(existingPath, alternate);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String flipAsciiCase(String value) {
        StringBuilder out = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c >= 'a' && c <= 'z') {
                out.append((char) (c - 'a' + 'A'));
            } else if (c >= 'A' && c <= 'Z') {
                out.append((char) (c - 'A' + 'a'));
            } else {
                out.append(c);
            }
        }
        return out.toString();
    }

    public boolean unchanged() {
        try {
            return inside(path, realRoot)
                    && existed == Files.exists(path)
                    && (!existed || (Files.isRegularFile(path)
                    && Files.size(path) <= MAX_PREVIEW_BYTES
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
     * Joins relative path components with {@code /} while preserving literal
     * characters (such as backslashes on POSIX filesystems) inside each component.
     */
    static String formatRelativePath(Path relative) {
        if (relative == null) {
            return "";
        }
        int count = relative.getNameCount();
        if (count == 0) {
            return "";
        }
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < count; i++) {
            if (i > 0) {
                out.append('/');
            }
            out.append(relative.getName(i).toString());
        }
        return out.toString();
    }

    /**
     * Applies unified hunks only when coordinates and source context match,
     * preserving each source line's original line ending and each added line's
     * actual terminator from the diff.
     */
    public static String apply(String before, String patch) {
        List<String> sourceLines = new ArrayList<>();
        List<String> sourceEndings = new ArrayList<>();
        splitLinesPreservingEndings(before, sourceLines, sourceEndings);

        List<String> patchLines = new ArrayList<>();
        List<String> patchEndings = new ArrayList<>();
        splitLinesPreservingEndings(patch, patchLines, patchEndings);

        List<String> outLines = new ArrayList<>();
        List<String> outEndings = new ArrayList<>();
        int cursor = 0;
        boolean found = false;

        for (int i = 0; i < patchLines.size(); i++) {
            String header = patchLines.get(i);
            Matcher hunk = HUNK.matcher(header);
            if (!hunk.matches()) {
                if (!found && (header.startsWith("--- ") || header.startsWith("+++ ")
                        || header.startsWith("diff ") || header.startsWith("index ")
                        || header.isEmpty())) {
                    continue;
                }
                if (header.isEmpty() && i == patchLines.size() - 1) {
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
            while (i + 1 < patchLines.size() && !patchLines.get(i + 1).startsWith("@@")) {
                i++;
                String line = patchLines.get(i);
                String patchEnding = patchEndings.get(i);
                if (line.isEmpty()) {
                    // Unified diffs sometimes omit the leading space on blank context lines.
                    if (oldRead < oldCount && newRead < newCount
                            && cursor < sourceLines.size() && sourceLines.get(cursor).isEmpty()) {
                        String ending = sourceEndings.get(cursor);
                        cursor++;
                        oldRead++;
                        outLines.add("");
                        outEndings.add(ending);
                        newRead++;
                        continue;
                    }
                    if (i == patchLines.size() - 1 && oldRead == oldCount && newRead == newCount) {
                        break;
                    }
                }
                if (line.equals("\\ No newline at end of file")) {
                    continue;
                }
                require(!line.isEmpty() && " +-".indexOf(line.charAt(0)) >= 0, "Invalid hunk line");
                char prefix = line.charAt(0);
                String value = line.substring(1);
                boolean noNewlineNext = i + 1 < patchLines.size()
                        && patchLines.get(i + 1).equals("\\ No newline at end of file");
                if (prefix == ' ') {
                    require(cursor < sourceLines.size() && sourceLines.get(cursor).equals(value),
                            "Hunk context does not match source file");
                    String ending = sourceEndings.get(cursor);
                    cursor++;
                    oldRead++;
                    outLines.add(value);
                    outEndings.add(noNewlineNext ? "" : ending);
                    newRead++;
                } else if (prefix == '-') {
                    require(cursor < sourceLines.size() && sourceLines.get(cursor).equals(value),
                            "Hunk context does not match source file");
                    cursor++;
                    oldRead++;
                } else {
                    outLines.add(value);
                    String addEnding = noNewlineNext ? "" : (patchEnding.isEmpty() ? "\n" : patchEnding);
                    outEndings.add(addEnding);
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
                require(lines.size() < MAX_PREVIEW_LINES, "File exceeds native preview line limit");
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
            require(lines.size() < MAX_PREVIEW_LINES, "File exceeds native preview line limit");
            lines.add(text.substring(start));
            endings.add("");
        }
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
