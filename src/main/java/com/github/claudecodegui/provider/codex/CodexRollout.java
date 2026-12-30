package com.github.claudecodegui.provider.codex;

import com.github.luben.zstd.ZstdInputStream;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;

/** Codex may compress an idle rollout without changing the path reported by thread/list. */
public final class CodexRollout {
    private CodexRollout() { }

    public static boolean compressed(Path path) {
        return path.getFileName().toString().endsWith(".jsonl.zst");
    }

    public static boolean isFile(Path path) {
        return (path.getFileName().toString().endsWith(".jsonl") || compressed(path))
                && Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS);
    }

    public static String plainName(Path path) {
        String name = path.getFileName().toString();
        return compressed(path) ? name.substring(0, name.length() - ".zst".length()) : name;
    }

    /** Prefer the resumed, writable copy for reads. Deletion must visit both copies. */
    public static boolean isPreferredFile(Path path) {
        return isFile(path) && (!compressed(path) || !isFile(path.resolveSibling(plainName(path))));
    }

    public static BufferedReader open(Path path) throws IOException {
        if (!compressed(path)) {
            return Files.newBufferedReader(path, StandardCharsets.UTF_8);
        }
        InputStream input = Files.newInputStream(path);
        try {
            return new BufferedReader(new InputStreamReader(new ZstdInputStream(input), StandardCharsets.UTF_8.newDecoder()));
        } catch (IOException | RuntimeException | LinkageError e) {
            input.close();
            throw new IOException("Cannot open compressed Codex rollout", e);
        }
    }
}
