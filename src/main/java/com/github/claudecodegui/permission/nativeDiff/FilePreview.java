package com.github.claudecodegui.permission.nativeDiff;

import com.github.claudecodegui.util.PlatformUtils;
import com.github.claudecodegui.util.WslPathUtil;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.io.IOException;
import java.nio.charset.MalformedInputException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;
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
        Path realPath,
        BasicFileAttributes fallbackAttributes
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

    /**
     * Signals a known disk-vs-proposal mismatch (file modified, deleted, or created
     * out from under the patch) so callers decline instead of opening a stale approval card.
     */
    static final class StalePreviewException extends IllegalArgumentException {
        private final String targetDetail;

        StalePreviewException(String message, String targetDetail) {
            super(message);
            this.targetDetail = targetDetail == null ? "" : targetDetail;
        }

        String targetDetail() {
            return targetDetail;
        }
    }

    /** Result of validating an entire proposedChanges batch before choosing a UI. */
    record BatchPreflight(
            List<FilePreview> previews,
            String conflictDetail,
            String staleDetail,
            Exception firstError
    ) {
        boolean hasConflict() {
            return conflictDetail != null;
        }

        boolean isStale() {
            return staleDetail != null;
        }

        boolean canShowNative() {
            return conflictDetail == null && staleDetail == null && firstError == null && !previews.isEmpty();
        }
    }

    static final long MAX_PREVIEW_BYTES = 1024L * 1024L;
    static final int MAX_PREVIEW_LINES = 25_000;

    private static final List<String> MOVE_PATH_KEYS = List.of("movePath", "move_path", "newPath", "new_path");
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
     * or {@code /home/user/proj}) or a forward-slash WSL UNC root ({@code //wsl.localhost/...})
     * maps to the same Windows path form as proposed file paths.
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
        if (isWindows) {
            String completeUnc = normalizeCompleteWslUnc(rawCwd);
            if (completeUnc != null) {
                translated = completeUnc;
            } else if (rawCwd.charAt(0) == '/') {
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
        }
        try {
            return Path.of(translated);
        } catch (InvalidPathException ignored) {
            return null;
        }
    }

    /**
     * Validates every entry in {@code proposedChanges} before choosing native UI, webview
     * fallback, or conflict/stale decline so an unsupported entry earlier in the batch cannot
     * bypass conflict or mismatch checks on later entries (including rename destinations).
     */
    static BatchPreflight preflightBatch(
            Path root,
            JsonArray proposedChanges,
            BooleanSupplier caseInsensitiveOverride,
            Predicate<FilePreview> unchangedCheck
    ) {
        return preflightBatch(root, proposedChanges, caseInsensitiveOverride, unchangedCheck, 0L);
    }

    static BatchPreflight preflightBatch(
            Path root,
            JsonArray proposedChanges,
            BooleanSupplier caseInsensitiveOverride,
            Predicate<FilePreview> unchangedCheck,
            long startedAtMs
    ) {
        return preflightBatch(root, proposedChanges, PlatformUtils.isWindows(),
                WslPathUtil::convertWslPathToWindowsUnc, caseInsensitiveOverride, unchangedCheck, startedAtMs);
    }

    static BatchPreflight preflightBatch(
            Path root,
            JsonArray proposedChanges,
            boolean isWindows,
            UnaryOperator<String> wslToUnc,
            BooleanSupplier caseInsensitiveOverride,
            Predicate<FilePreview> unchangedCheck,
            long startedAtMs
    ) {
        if (root == null) {
            return new BatchPreflight(
                    List.of(), null, null, new IllegalArgumentException("Working directory is missing"));
        }
        if (proposedChanges == null || proposedChanges.isEmpty()) {
            return new BatchPreflight(
                    List.of(), null, null, new IllegalArgumentException("Missing file change preview payload"));
        }
        Path normalizedRoot;
        Path realRoot;
        try {
            normalizedRoot = root.toAbsolutePath().normalize();
            realRoot = normalizedRoot.toRealPath();
        } catch (Exception error) {
            return new BatchPreflight(List.of(), null, null, error);
        }

        BatchTargets targets = new BatchTargets(realRoot, caseInsensitiveOverride);
        List<FilePreview> previews = new ArrayList<>();
        StalePreviewException firstStale = null;
        Exception firstUnsupported = null;

        for (JsonElement element : proposedChanges) {
            try {
                require(element.isJsonObject(), "Invalid file change entry");
                JsonObject change = element.getAsJsonObject();
                String rawPath = required(change, "path");
                require(!rawPath.isEmpty(), "Missing required field: path");
                JsonObject kindObject = change.has("kind") && change.get("kind").isJsonObject()
                        ? change.getAsJsonObject("kind") : change;
                Kind kind = Kind.parse(kindObject == change ? text(change, "kind") : text(kindObject, "type"));
                String movePath = readMovePath(change, kindObject);
                Path source = resolvePath(normalizedRoot, rawPath, isWindows, wslToUnc);

                if (!movePath.isEmpty()) {
                    // A move writes the destination and unlinks the source. Verify BOTH names,
                    // including when they belong to the same proposal, before web handoff.
                    Path destination = resolvePath(normalizedRoot, movePath, isWindows, wslToUnc);
                    verifyMove(normalizedRoot, realRoot, source, destination, movePath, change, startedAtMs,
                            targets, previews);
                    if (firstUnsupported == null) {
                        firstUnsupported = new IllegalArgumentException("File move/rename preview is not supported natively");
                    }
                    continue;
                }

                require(source.startsWith(normalizedRoot) && inside(source, realRoot),
                        "File is outside the working directory");
                String relativePath = formatRelativePath(normalizedRoot.relativize(source));
                targets.add(source, relativePath, kind);
                FilePreview snapshot;
                try {
                    snapshot = snapshot(source, relativePath, realRoot, kind, startedAtMs);
                } catch (MalformedInputException | PreviewTooLargeException unsupported) {
                    // A web card may still offer approval. Preserve a bounded disk baseline for
                    // files whose contents cannot be held in a native text preview.
                    BasicFileAttributes attrs = Files.readAttributes(source, BasicFileAttributes.class);
                    checkProposalTime(source, relativePath, startedAtMs);
                    previews.add(new FilePreview(source, relativePath, kind, "", "", true,
                            realRoot, source.toRealPath(), attrs));
                    throw unsupported;
                }
                // Keep the disk baseline for web approval even if rendering the patch fails.
                previews.add(snapshot);
                FilePreview preview = snapshot.render(change);
                previews.set(previews.size() - 1, preview);
            } catch (StalePreviewException stale) {
                if (firstStale == null) {
                    firstStale = stale;
                }
            } catch (Exception error) {
                if (firstUnsupported == null) {
                    firstUnsupported = error;
                }
            }
        }

        String conflict = targets.conflict();
        if (conflict != null) {
            return new BatchPreflight(List.of(), conflict, null,
                    new IllegalArgumentException("Conflicting file changes in batch: " + conflict));
        }
        if (firstStale != null) {
            return new BatchPreflight(List.of(), null, firstStale.targetDetail(), firstStale);
        }
        for (FilePreview preview : previews) {
            if (unchangedCheck != null && !unchangedCheck.test(preview)) {
                return new BatchPreflight(List.of(), null, preview.relativePath(),
                        new StalePreviewException("Target file has unsaved changes or changed on disk", preview.relativePath()));
            }
        }
        return new BatchPreflight(List.copyOf(previews), null, null, firstUnsupported);
    }

    private static void verifyMove(
            Path normalizedRoot,
            Path realRoot,
            Path source,
            Path destination,
            String movePath,
            JsonObject change,
            long startedAtMs,
            BatchTargets targets,
            List<FilePreview> previews
    ) {
        String detail = movePath;
        try {
            requireNotStale(source.startsWith(normalizedRoot) && inside(source, realRoot),
                    "Cannot verify rename source", text(change, "path"));
            requireNotStale(destination.startsWith(normalizedRoot) && inside(destination, realRoot),
                    "Cannot verify rename destination", movePath);
            String from = formatRelativePath(normalizedRoot.relativize(source));
            String to = formatRelativePath(normalizedRoot.relativize(destination));
            targets.add(source, from, Kind.DELETE);
            targets.add(destination, to, Kind.ADD);
            detail = to;
            FilePreview added = snapshot(destination, to, realRoot, Kind.ADD, 0L);
            detail = from;
            FilePreview removed = snapshot(source, from, realRoot, Kind.DELETE, startedAtMs);
            validatePreviewLimits(removed.before(), "Target file");
            previews.add(removed);
            previews.add(added);

            // Codex may append a display-only move annotation after the unified diff.
            String patch = text(change, hasText(change, "diff") ? "diff" : "unified_diff");
            String suffix = "\n\nMoved to: " + movePath;
            if (patch.endsWith(suffix)) {
                patch = patch.substring(0, patch.length() - suffix.length());
            }
            if (patch.startsWith("@@") || patch.contains("\n@@")) {
                validatePreviewLimits(patch, "Patch payload");
                apply(removed.before(), patch, from);
            }
        } catch (StalePreviewException stale) {
            throw stale;
        } catch (Exception error) {
            throw new StalePreviewException("Cannot verify rename: " + error.getMessage(), detail);
        }
    }

    /**
     * Revalidates live batch-wide physical relationships right before dispatch so a file
     * replaced by a hard link or symlink alias while the dialog was open cannot pass per-file checks.
     */
    static String findLiveBatchConflict(List<FilePreview> files, BooleanSupplier caseInsensitiveOverride) {
        if (files == null || files.size() < 2) {
            return null;
        }
        BatchTargets targets = new BatchTargets(files.get(0).realRoot(), caseInsensitiveOverride);
        for (FilePreview file : files) {
            try {
                targets.add(file.path(), file.relativePath(), file.kind());
            } catch (IOException error) {
                return file.relativePath();
            }
        }
        return targets.conflict();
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
        Path path = resolvePath(normalizedRoot, rawPath, isWindows, wslToUnc);
        require(path.startsWith(normalizedRoot), "File is outside the working directory");
        require(inside(path, realRoot), "File symlink escapes the working directory");
        JsonObject kindObject = change.has("kind") && change.get("kind").isJsonObject()
                ? change.getAsJsonObject("kind") : change;
        require(readMovePath(change, kindObject).isEmpty(),
                "File move/rename preview is not supported natively");
        String kindName = kindObject == change ? required(change, "kind") : required(kindObject, "type");
        Kind kind = Kind.parse(kindName);
        String relativePath = formatRelativePath(normalizedRoot.relativize(path));
        return snapshot(path, relativePath, realRoot, kind, 0L).render(change);
    }

    private static final class PreviewTooLargeException extends IllegalArgumentException {
        PreviewTooLargeException() {
            super("Target file exceeds native preview size limit");
        }
    }

    private static FilePreview snapshot(Path path, String relativePath, Path realRoot, Kind kind, long startedAtMs)
            throws IOException {
        boolean exists = Files.exists(path);
        boolean linkExists = exists || Files.exists(path, LinkOption.NOFOLLOW_LINKS);
        if (linkExists && !exists) {
            throw new StalePreviewException("Target is a broken symbolic link", relativePath);
        }
        if (exists && !Files.isRegularFile(path)) {
            throw new StalePreviewException("Target is not a regular file", relativePath);
        }
        if (!exists && hasNonDirectoryParent(path, realRoot)) {
            throw new StalePreviewException("Target parent path is a regular file", relativePath);
        }
        if ((kind == Kind.ADD) == exists) {
            throw new StalePreviewException(
                    kind == Kind.ADD
                            ? "Target file already exists on disk"
                            : "Target file does not exist on disk",
                    relativePath);
        }
        if (exists) {
            // A hunk can still match after edits outside its context, while Codex may
            // reapply the original patch to a different occurrence. Check proposal time
            // before size/format fallbacks and again after capturing the source.
            checkProposalTime(path, relativePath, startedAtMs);
            if (Files.size(path) > MAX_PREVIEW_BYTES) {
                throw new PreviewTooLargeException();
            }
        }
        String before = exists ? Files.readString(path, StandardCharsets.UTF_8) : "";
        if (exists) {
            checkProposalTime(path, relativePath, startedAtMs);
        }
        Path target = resolveCanonicalTarget(path);
        requireNotStale(target != null && target.startsWith(realRoot), "Target path changed", relativePath);
        return new FilePreview(path, relativePath, kind, before, "", exists, realRoot, target, null);
    }

    private static void checkProposalTime(Path path, String relativePath, long startedAtMs) throws IOException {
        // Older daemons omit the timestamp. If present, saves in the same millisecond
        // cannot be ordered reliably and must be reviewed against a new proposal.
        if (startedAtMs > 0L) {
            requireNotStale(Files.getLastModifiedTime(path).toMillis() < startedAtMs,
                    "Target file was modified since the proposal was created", relativePath);
        }
    }

    private FilePreview render(JsonObject change) {
        validatePreviewLimits(before, "Target file");
        String after;
        if (kind != Kind.UPDATE && (hasText(change, "content") || hasText(change, "diff"))) {
            // Native add/delete carries literal whole-file content in diff (which may be empty).
            String content = hasText(change, "content") ? text(change, "content") : text(change, "diff");
            validatePreviewLimits(content, "Patch payload");
            if (kind == Kind.DELETE && !before.equals(content)) {
                throw new StalePreviewException("Target file content does not match delete preview", relativePath);
            }
            after = kind == Kind.ADD ? content : "";
        } else {
            String patchText = required(change, hasText(change, "diff") ? "diff" : "unified_diff");
            validatePreviewLimits(patchText, "Patch payload");
            after = apply(before, patchText, relativePath);
            if (kind == Kind.DELETE && !after.isEmpty()) {
                throw new StalePreviewException("Delete patch does not remove the entire file", relativePath);
            }
        }
        validatePreviewLimits(after, "Resulting preview");
        return new FilePreview(path, relativePath, kind, before, after, existed, realRoot, realPath, null);
    }

    private static Path resolvePath(
            Path normalizedRoot,
            String rawPath,
            boolean isWindows,
            UnaryOperator<String> wslToUnc
    ) {
        String resolvedPath = translateWslPath(normalizedRoot, rawPath, isWindows, wslToUnc);
        return normalizedRoot.resolve(resolvedPath).normalize();
    }

    private static String readMovePath(JsonObject change, JsonObject kindObject) {
        for (String key : MOVE_PATH_KEYS) {
            String fromChange = text(change, key);
            if (!fromChange.isEmpty()) {
                return fromChange;
            }
            if (kindObject != change) {
                String fromKind = text(kindObject, key);
                if (!fromKind.isEmpty()) {
                    return fromKind;
                }
            }
        }
        return "";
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
        if (!isWindows || rawPath == null || rawPath.isEmpty()) {
            return rawPath;
        }
        String completeUnc = normalizeCompleteWslUnc(rawPath);
        if (completeUnc != null) {
            return completeUnc;
        }
        if (rawPath.charAt(0) != '/') {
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

    private static String normalizeCompleteWslUnc(String path) {
        String prefix = extractWslUncPrefix(path);
        if (prefix == null) {
            return null;
        }
        String normalized = path.replace('\\', '/');
        int hostEnd = normalized.indexOf('/', 2);
        int distroEnd = normalized.indexOf('/', hostEnd + 1);
        if (distroEnd < 0) {
            return prefix + "\\";
        }
        String tail = normalized.substring(distroEnd);
        return joinWslUnc(prefix, tail);
    }

    private static String extractWslUncPrefix(String path) {
        if (path == null || path.length() < 6) {
            return null;
        }
        String lower = path.toLowerCase(Locale.ROOT);
        if (!lower.startsWith("\\\\wsl") && !lower.startsWith("//wsl")) {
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

    static boolean samePhysicalTarget(FilePreview a, FilePreview b) {
        return samePhysicalTarget(a, b, null);
    }

    static boolean samePhysicalTarget(FilePreview a, FilePreview b, BooleanSupplier caseInsensitiveOverride) {
        return a != null && b != null && findLiveBatchConflict(List.of(a, b), caseInsensitiveOverride) != null;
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

    private static boolean hasNonDirectoryParent(Path path, Path realRoot) {
        Path parent = path.getParent();
        while (parent != null) {
            if (Files.exists(parent, LinkOption.NOFOLLOW_LINKS)) {
                return !Files.isDirectory(parent);
            }
            if (realRoot != null && parent.equals(realRoot)) {
                break;
            }
            parent = parent.getParent();
        }
        return false;
    }

    static Path resolveCanonicalTarget(Path path) throws IOException {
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
        if (fileName == null || parent == null || !Files.isDirectory(existingPath)) {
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
            if (!existed) {
                return Files.notExists(path, LinkOption.NOFOLLOW_LINKS)
                        && inside(path, realRoot)
                        && !hasNonDirectoryParent(path, realRoot)
                        && realPath.equals(resolveCanonicalTarget(path));
            }
            if (fallbackAttributes != null) {
                BasicFileAttributes live = Files.readAttributes(path, BasicFileAttributes.class);
                return live.isRegularFile() && path.toRealPath().equals(realPath)
                        && live.size() == fallbackAttributes.size()
                        && live.lastModifiedTime().equals(fallbackAttributes.lastModifiedTime())
                        && Objects.equals(live.fileKey(), fallbackAttributes.fileKey());
            }
            return Files.isRegularFile(path)
                    && Files.size(path) <= MAX_PREVIEW_BYTES
                    && path.toRealPath().equals(realPath)
                    && before.equals(Files.readString(path, StandardCharsets.UTF_8));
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
     * Enforces consistent UTF-8 byte-size and line-count limits across every operation
     * (Add, Update, Delete) on both input payloads and reconstructed previews.
     */
    static void validatePreviewLimits(String text, String label) {
        if (text == null || text.isEmpty()) {
            return;
        }
        long utf8Bytes = 0L;
        int lines = 0;
        int len = text.length();
        for (int i = 0; i < len; i++) {
            char c = text.charAt(i);
            if (c <= 0x7F) {
                utf8Bytes += 1L;
                if (c == '\r' || (c == '\n' && (i == 0 || text.charAt(i - 1) != '\r'))) {
                    lines++;
                    require(lines <= MAX_PREVIEW_LINES, label + " exceeds native preview line limit");
                }
            } else if (c <= 0x7FF) {
                utf8Bytes += 2L;
            } else if (Character.isHighSurrogate(c) && i + 1 < len && Character.isLowSurrogate(text.charAt(i + 1))) {
                utf8Bytes += 4L;
                i++;
            } else {
                utf8Bytes += 3L;
            }
            require(utf8Bytes <= MAX_PREVIEW_BYTES, label + " exceeds native preview size limit");
        }
        if (text.charAt(len - 1) != '\n' && text.charAt(len - 1) != '\r') {
            lines++;
            require(lines <= MAX_PREVIEW_LINES, label + " exceeds native preview line limit");
        }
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
        return apply(before, patch, "");
    }

    private static String apply(String before, String patch, String relativePath) {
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
            requireNotStale(target >= cursor && target <= sourceLines.size(),
                    "Invalid hunk start line", relativePath);
            for (int k = cursor; k < target; k++) {
                outLines.add(sourceLines.get(k));
                outEndings.add(sourceEndings.get(k));
            }
            cursor = target;
            int newStart = Integer.parseInt(hunk.group(3));
            requireNotStale(outLines.size() == (newCount == 0 ? newStart : newStart - 1),
                    "Target hunk line number mismatch", relativePath);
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
                    requireNotStale(cursor < sourceLines.size() && sourceLines.get(cursor).equals(value),
                            "Hunk context does not match source file", relativePath);
                    String ending = sourceEndings.get(cursor);
                    cursor++;
                    oldRead++;
                    outLines.add(value);
                    outEndings.add(noNewlineNext ? "" : ending);
                    newRead++;
                } else if (prefix == '-') {
                    requireNotStale(cursor < sourceLines.size() && sourceLines.get(cursor).equals(value),
                            "Hunk context does not match source file", relativePath);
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
            if (c == '\n' || c == '\r') {
                require(lines.size() < MAX_PREVIEW_LINES, "File exceeds native preview line limit");
                lines.add(text.substring(start, i));
                if (c == '\r' && i + 1 < len && text.charAt(i + 1) == '\n') {
                    endings.add("\r\n");
                    i++;
                } else {
                    endings.add(c == '\r' ? "\r" : "\n");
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

    private static void requireNotStale(boolean condition, String message, String relativePath) {
        if (!condition) {
            throw new StalePreviewException(message, relativePath);
        }
    }
}
