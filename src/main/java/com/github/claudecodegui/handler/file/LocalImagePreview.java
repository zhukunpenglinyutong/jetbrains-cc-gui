package com.github.claudecodegui.handler.file;

import com.github.claudecodegui.pet.CodexPetImageSupport;
import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.util.WslPathUtil;

import java.io.File;
import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;

/** Only preview exact workspace files or images successfully viewed in the current conversation. */
final class LocalImagePreview {
    private static final int MAX_BYTES = 10 * 1024 * 1024;
    private static final long MAX_PIXELS = 16L * 1024 * 1024;

    private LocalImagePreview() {}

    static String read(String path, List<File> bases) {
        return read(path, bases, null);
    }

    static String read(String path, List<File> bases, SessionState session) {
        if (path == null || path.isBlank()) {
            return null;
        }
        Path requested;
        try {
            if (path.regionMatches(true, 0, "file:", 0, 5)) {
                URI uri = URI.create(path);
                if (uri.getAuthority() != null || uri.getPath() == null || uri.getPath().startsWith("//")) {
                    return null;
                }
                requested = Path.of(uri);
            } else {
                if (path.contains("://")) {
                    return null;
                }
                String unc = WslPathUtil.convertWslPathToWindowsUnc(path);
                requested = Path.of(unc != null ? unc : path);
            }
        } catch (IllegalArgumentException invalid) {
            return null;
        }
        for (File base : bases) {
            try {
                Path root = base.toPath().toAbsolutePath().normalize();
                Path realRoot = root.toRealPath();
                Path candidate = root.resolve(requested);
                if (!candidate.normalize().startsWith(root) && !candidate.normalize().startsWith(realRoot)) {
                    continue;
                }
                Path file = candidate.toRealPath();
                return file.startsWith(realRoot) ? readImage(file) : null;
            } catch (IOException unavailable) {
                // A relative path may belong to a different workspace root.
            }
        }
        // A tool can inspect a screenshot in a private temporary directory. A Markdown
        // reference alone never grants access to that directory or its other files.
        if (session == null || !requested.isAbsolute() || !requested.equals(requested.normalize())
                || requested.toString().startsWith("\\\\") || !session.hasCompletedImageView(path)) {
            return null;
        }
        try {
            return readImage(requested);
        } catch (IOException unavailable) {
            return null;
        }
    }

    private static String readImage(Path file) throws IOException {
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) || Files.size(file) > MAX_BYTES) {
            return null;
        }
        try (var stream = Files.newInputStream(file, LinkOption.NOFOLLOW_LINKS)) {
            byte[] bytes = stream.readNBytes(MAX_BYTES + 1);
            String mime = CodexPetImageSupport.detectMimeType(file, bytes);
            var dimensions = CodexPetImageSupport.readDimensions(mime, bytes);
            if (bytes.length > MAX_BYTES || dimensions == null
                    || (long) dimensions.getWidth() * dimensions.getHeight() > MAX_PIXELS) {
                return null;
            }
            return "data:" + mime + ";base64," + Base64.getEncoder().encodeToString(bytes);
        }
    }
}
