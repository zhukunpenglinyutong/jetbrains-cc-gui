package com.github.claudecodegui.permission.nativeDiff;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.function.BooleanSupplier;

/** A fresh index for each preparation or dispatch pass. Never reuse filesystem state across passes. */
final class BatchTargets {
    private final Path root;
    private final BooleanSupplier caseInsensitiveOverride;
    private final Node paths = new Node();
    private final Map<Object, List<Target>> files = new HashMap<>();
    private String conflict;

    BatchTargets(Path root, BooleanSupplier caseInsensitiveOverride) {
        this.root = root;
        this.caseInsensitiveOverride = caseInsensitiveOverride;
    }

    String conflict() {
        return conflict;
    }

    void add(Path path, String relativePath, FilePreview.Kind kind) throws IOException {
        if (conflict != null) {
            return;
        }
        // Follow directory aliases, but preserve a symlink at the leaf as its own directory entry.
        Path parent = FilePreview.resolveCanonicalTarget(path.getParent());
        if (parent == null || path.getFileName() == null) {
            throw new IOException("Unable to resolve target parent");
        }
        Path entry = parent.resolve(path.getFileName());
        if (!entry.startsWith(root)) {
            throw new IOException("Target parent is outside the working directory");
        }
        String other = registerPath(entry, relativePath);
        if (other == null && Files.exists(path)) {
            other = registerFile(path, relativePath, kind);
        }
        if (other != null) {
            conflict = other + ", " + relativePath;
        }
    }

    /** Detects duplicate paths and file/directory collisions in either insertion order. */
    private String registerPath(Path entry, String relativePath) {
        Node node = paths;
        Path directory = root;
        for (Path segment : root.relativize(entry)) {
            if (node.file != null) {
                return node.file;
            }
            if (node.children == null) {
                boolean ignoreCase = caseInsensitiveOverride != null
                        ? caseInsensitiveOverride.getAsBoolean()
                        : FilePreview.isCaseInsensitiveDirectory(directory, root);
                node.children = ignoreCase ? new TreeMap<>(String.CASE_INSENSITIVE_ORDER) : new HashMap<>();
            }
            node = node.children.computeIfAbsent(segment.toString(), unused -> new Node());
            if (node.firstTarget == null) {
                node.firstTarget = relativePath;
            }
            directory = directory.resolve(segment);
        }
        if (node.file != null || node.children != null) {
            return node.firstTarget;
        }
        node.file = relativePath;
        return null;
    }

    private static final class Node {
        private Map<String, Node> children;
        private String firstTarget;
        private String file;
    }

    /**
     * Hard links share a file key. Removing distinct names is safe, as is writing one
     * and removing another. Two writes or removing a symlink's write target conflict.
     */
    private String registerFile(Path path, String relativePath, FilePreview.Kind kind) throws IOException {
        Object key = Files.readAttributes(path, BasicFileAttributes.class).fileKey();
        List<Target> candidates = files.computeIfAbsent(key, unused -> new ArrayList<>());
        Target current = new Target(path, relativePath, kind != FilePreview.Kind.DELETE, Files.isSymbolicLink(path));
        for (Target other : candidates) {
            // Providers without file keys require a direct identity check for potential conflicts.
            if (current.conflictsWith(other) && (key != null || Files.isSameFile(path, other.path()))) {
                return other.relativePath();
            }
        }
        candidates.add(current);
        return null;
    }

    private record Target(Path path, String relativePath, boolean writes, boolean symlink) {
        boolean conflictsWith(Target other) {
            if (writes && other.writes) {
                return true;
            }
            if (writes) {
                return symlink && !other.symlink;
            }
            return other.writes && other.symlink && !symlink;
        }
    }
}
