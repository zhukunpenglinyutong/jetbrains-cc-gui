package com.github.claudecodegui.dependency;

import com.github.claudecodegui.cli.CliToolStatus;
import com.github.claudecodegui.util.PlatformUtils;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.TimeUnit;

/** Native Codex casks only. Paths, commands and arguments never come from a webview. */
final class CodexHomebrew {
    @FunctionalInterface
    interface Runner {
        String run(ProcessBuilder command, long timeoutMillis) throws Exception;
    }

    private final List<Path> prefixes;
    private final Runner runner;

    CodexHomebrew() {
        this(PlatformUtils.isMac() ? List.of(Path.of("/opt/homebrew"), Path.of("/usr/local")) : List.of(),
                (command, timeout) -> DependencyManager.runProcess(command, timeout, "BREW_CODEX"));
    }

    CodexHomebrew(List<Path> prefixes, Runner runner) {
        this.prefixes = prefixes;
        this.runner = runner;
    }

    Path findPrefix(CliToolStatus local) {
        if (local == null || !local.isInstalled() || local.getPath() == null || !CliUpdateChecker.stable(local.getVersion())) {
            return null;
        }
        for (Path prefix : prefixes) {
            Path link = prefix.resolve("bin/codex");
            if (!link.toString().equals(local.getPath())) {
                continue;
            }
            try {
                Path root = prefix.toRealPath();
                Path cask = root.resolve("Caskroom/codex").resolve(local.getVersion());
                Path brew = prefix.resolve("bin/brew");
                // Intel Homebrew links /usr/local/bin/brew to ../Homebrew/bin/brew.
                Path program = brew.toRealPath();
                if (Files.isSymbolicLink(link) && Files.isRegularFile(link) && Files.isExecutable(link)
                        && link.toRealPath().startsWith(cask) && Files.isRegularFile(brew) && Files.isExecutable(brew)
                        && (program.equals(root.resolve("bin/brew")) || program.equals(root.resolve("Homebrew/bin/brew")))) {
                    return prefix;
                }
            } catch (IOException | SecurityException ignored) {
                // A broken link or unreadable installation is never eligible for an upgrade.
            }
        }
        return null;
    }

    String latest(Path prefix, String installed) {
        try {
            ProcessBuilder info = command(prefix, "info", "--json=v2", "--cask", "codex");
            String json = runner.run(info, TimeUnit.SECONDS.toMillis(20));
            JsonObject cask = JsonParser.parseString(json).getAsJsonObject().getAsJsonArray("casks").get(0).getAsJsonObject();
            if ("homebrew/cask".equals(cask.get("tap").getAsString()) && "codex".equals(cask.get("token").getAsString())
                    && installed.equals(cask.get("installed").getAsString())) {
                return cask.get("version").getAsString();
            }
        } catch (Exception ignored) {
            // Offline, malformed or stale metadata cannot authorize an update.
        }
        return null;
    }

    void upgrade(Path prefix) throws Exception {
        ProcessBuilder upgrade = command(prefix, "upgrade", "--cask", "codex");
        // Let "info" refresh the cask catalog. Only the upgrade must reuse that checked catalog.
        upgrade.environment().put("HOMEBREW_NO_AUTO_UPDATE", "1");
        upgrade.environment().put("HOMEBREW_NO_INSTALL_CLEANUP", "1");
        runner.run(upgrade, TimeUnit.MINUTES.toMillis(3));
    }

    private static ProcessBuilder command(Path prefix, String... args) {
        ProcessBuilder builder = new ProcessBuilder(prefix.resolve("bin/brew").toString());
        builder.command().addAll(List.of(args));
        builder.directory(prefix.toFile());
        builder.environment().put("HOMEBREW_NO_ANALYTICS", "1");
        return builder;
    }
}
