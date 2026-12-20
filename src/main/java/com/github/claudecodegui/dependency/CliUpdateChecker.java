package com.github.claudecodegui.dependency;

import com.github.claudecodegui.cli.CliStatusDetector;
import com.github.claudecodegui.cli.CliToolId;
import com.github.claudecodegui.cli.CliToolStatus;
import com.intellij.openapi.diagnostic.Logger;

import java.nio.file.Path;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;

/** Check CLI versions and handle explicit Codex cask upgrades. Call off the EDT. */
public final class CliUpdateChecker {
    private static final Logger LOG = Logger.getInstance(CliUpdateChecker.class);
    // Keep package names out of the webview request. Never pass a user-supplied package to npm.
    private static final Map<CliToolId, String> PACKAGES = Map.of(
            CliToolId.CODEX, "@openai/codex",
            CliToolId.KIMI, "@moonshot-ai/kimi-code",
            CliToolId.OPENCODE, "opencode-ai",
            CliToolId.PI, "@earendil-works/pi-coding-agent",
            CliToolId.OMP, "@oh-my-pi/pi-coding-agent",
            CliToolId.DSH, "@deepseek-ai/dsh",
            CliToolId.MINIMAX, "@minimax-ai/code"
    );
    private static final Pattern STABLE = Pattern.compile("[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}");
    private static final Pattern PREVIEW = Pattern.compile(STABLE.pattern() + "-[0-9A-Za-z.-]{1,64}");
    // A registry whose latest release is a preview has no stable update to offer.
    private static final String NO_STABLE_RELEASE = "";
    private static final long SUCCESS_TTL = TimeUnit.HOURS.toMillis(6);
    private static final long FAILURE_TTL = TimeUnit.MINUTES.toMillis(15);

    public record Result(String currentVersion, String latestVersion, boolean updateAvailable, boolean homebrew) {}

    public record Outcome(String status, String version) {}

    private final CodexHomebrew homebrew;
    private final AtomicBoolean upgrading = new AtomicBoolean();
    private final Map<CliToolId, Cache> caches = new ConcurrentHashMap<>();
    private final Function<CliToolId, CliToolStatus> detect;
    private final Function<String, String> lookup;
    private final LongSupplier clock;

    public CliUpdateChecker() {
        this(CliStatusDetector::detect, name -> new DependencyManager().queryCliVersion(name), System::currentTimeMillis);
    }

    CliUpdateChecker(Function<CliToolId, CliToolStatus> detect, Function<String, String> lookup, LongSupplier clock) {
        this(detect, lookup, clock, new CodexHomebrew());
    }

    CliUpdateChecker(Function<CliToolId, CliToolStatus> detect, Function<String, String> lookup, LongSupplier clock, CodexHomebrew homebrew) {
        this.homebrew = homebrew;
        this.detect = detect;
        this.lookup = lookup;
        this.clock = clock;
    }

    /** One lock per tool across IDE windows. Re-probe locally sooner so external upgrades clear the notice. */
    private static final class Cache {
        CliToolStatus local;
        long probeAfter;
        Path brewPrefix;
        String latest;
        long queryAfter;
    }

    public Result check(CliToolId tool, boolean manual) {
        if (tool == null || !PACKAGES.containsKey(tool)) {
            return null;
        }
        Cache cache = caches.computeIfAbsent(tool, ignored -> new Cache());
        synchronized (cache) {
            long now = clock.getAsLong();
            if (manual || now >= cache.probeAfter) {
                cache.local = detect.apply(tool);
                cache.probeAfter = now + TimeUnit.SECONDS.toMillis(30);
            }
            CliToolStatus local = cache.local;
            if (local == null || !local.isInstalled() || !stable(local.getVersion())) {
                return null;
            }
            // Older Kimi Python installations use a different package and version sequence.
            if (tool == CliToolId.KIMI && DependencyManager.compareVersions(local.getVersion(), "2.0.0") < 0) {
                return null;
            }
            Path prefix = tool == CliToolId.CODEX ? homebrew.findPrefix(local) : null;
            if (manual || now >= cache.queryAfter || !Objects.equals(prefix, cache.brewPrefix)) {
                cache.brewPrefix = prefix;
                String version = prefix == null ? lookup.apply(PACKAGES.get(tool)) : homebrew.latest(prefix, local.getVersion());
                cache.latest = stable(version) ? version
                        : version != null && PREVIEW.matcher(version).matches() ? NO_STABLE_RELEASE : null;
                cache.queryAfter = now + (cache.latest == null ? FAILURE_TTL : SUCCESS_TTL);
            }
            if (cache.latest == null) {
                return null;
            }
            String latest = cache.latest.isEmpty() ? local.getVersion() : cache.latest;
            boolean newer = DependencyManager.compareVersions(local.getVersion(), latest) < 0;
            return new Result(local.getVersion(), latest, newer, prefix != null);
        }
    }

    static boolean stable(String version) {
        return version != null && STABLE.matcher(version).matches();
    }

    /** Run on the shared checker to serialize upgrades across IDE windows. */
    public Outcome installCodex(Result offer, BooleanSupplier busy, Consumer<String> progress) {
        if (offer == null || !offer.homebrew() || !offer.updateAvailable()) {
            return new Outcome("changed", null);
        }
        if (!upgrading.compareAndSet(false, true)) {
            return new Outcome("busy", null);
        }
        try {
            if (busy.getAsBoolean()) {
                return new Outcome("busy", null);
            }
            CliToolStatus local = detect.apply(CliToolId.CODEX);
            Path prefix = homebrew.findPrefix(local);
            if (prefix == null || !offer.currentVersion().equals(local.getVersion())
                    || !stable(offer.latestVersion()) || DependencyManager.compareVersions(local.getVersion(), offer.latestVersion()) >= 0) {
                return new Outcome("changed", null);
            }
            String latest = homebrew.latest(prefix, local.getVersion());
            if (latest == null) {
                return new Outcome("failed", null);
            }
            if (!latest.equals(offer.latestVersion()) || !prefix.equals(homebrew.findPrefix(local))) {
                return new Outcome("changed", null);
            }
            if (busy.getAsBoolean()) {
                return new Outcome("busy", null);
            }
            try {
                progress.accept("installing");
                homebrew.upgrade(prefix);
                progress.accept("verifying");
                CliToolStatus after = detect.apply(CliToolId.CODEX);
                if (prefix.equals(homebrew.findPrefix(after)) && DependencyManager.compareVersions(after.getVersion(), latest) >= 0) {
                    return new Outcome("updated", after.getVersion());
                }
                LOG.warn("[CliUpdateChecker] Homebrew finished but Codex " + latest + " was not found; found "
                        + (after == null ? null : after.getVersion() + " at " + after.getPath()));
            } finally {
                CliStatusDetector.invalidateCache();
            }
            return new Outcome("failed", null);
        } catch (Exception error) {
            // The cause carries the trimmed stderr of the failed brew command.
            LOG.warn("[CliUpdateChecker] Codex Homebrew upgrade failed", error);
            return new Outcome("failed", null);
        } finally {
            caches.remove(CliToolId.CODEX);
            upgrading.set(false);
        }
    }
}
