package com.github.claudecodegui.dependency;

import com.github.claudecodegui.cli.CliToolId;
import com.github.claudecodegui.cli.CliToolStatus;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import static com.github.claudecodegui.cli.CliToolId.CODEX;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

public class CliUpdateCheckerTest {
    @Rule public TemporaryFolder folder = new TemporaryFolder();

    @Test
    public void cachesByToolAndRechecksTheLocalVersionAfterExternalUpgrade() {
        AtomicLong now = new AtomicLong();
        AtomicInteger queries = new AtomicInteger();
        AtomicReference<String> local = new AtomicReference<>("0.99.5");
        CliUpdateChecker checker = new CliUpdateChecker(
                tool -> CliToolStatus.installed(tool, local.get(), null),
                name -> {
                    queries.incrementAndGet();
                    return "@openai/codex".equals(name) ? "0.100.1" : "0.91.0";
                }, now::get);
        assertTrue(checker.check(CODEX, false).updateAvailable());
        assertTrue(checker.check(CODEX, false).updateAvailable());
        assertFalse(checker.check(CliToolId.OPENCODE, false).updateAvailable());
        assertEquals(2, queries.get());
        local.set("0.100.1");
        now.set(31_000);
        assertFalse(checker.check(CODEX, false).updateAvailable());
        assertEquals(2, queries.get());
        checker.check(CODEX, true);
        assertEquals(3, queries.get());
        now.addAndGet(TimeUnit.HOURS.toMillis(6));
        checker.check(CODEX, false);
        assertEquals(4, queries.get());
    }

    @Test
    public void ignoresMissingUnsupportedUnknownAndPreviewInstallsBeforeNetworkAccess() {
        CliUpdateChecker checker = new CliUpdateChecker(tool -> switch (tool) {
            case CODEX -> CliToolStatus.notInstalled(tool);
            case PI -> CliToolStatus.installed(tool, "unknown", null);
            case OMP -> CliToolStatus.installed(tool, "1.0.0-rc.1", null);
            case KIMI -> CliToolStatus.installed(tool, "1.1.1", null);
            default -> throw new AssertionError("Unexpected probe");
        }, name -> { throw new AssertionError("Unexpected lookup"); }, () -> 0L);
        for (CliToolId id : new CliToolId[]{CODEX, CliToolId.PI, CliToolId.OMP, CliToolId.KIMI,
                CliToolId.GEMINI, CliToolId.GROK, CliToolId.ZCODE}) {
            assertNull(checker.check(id, false));
        }
    }

    @Test
    public void backsOffOnUnavailableOrUntrustedRegistryOutput() {
        AtomicLong now = new AtomicLong();
        AtomicReference<String> remote = new AtomicReference<>();
        CliUpdateChecker checker = new CliUpdateChecker(tool -> CliToolStatus.installed(tool, "1.0.0", null),
                name -> remote.get(), now::get);
        assertNull(checker.check(CODEX, false));
        remote.set("1.0.1");
        assertNull(checker.check(CODEX, false));
        now.set(TimeUnit.MINUTES.toMillis(15));
        assertTrue(checker.check(CODEX, false).updateAvailable());
        for (String response : new String[]{"1.0.2\nnoise", "9999999999999.1.0", "unknown", "1.0.2-"}) {
            remote.set(response);
            assertNull(checker.check(CODEX, true));
        }
    }

    @Test
    public void previewLatestMeansNoStableUpdateForTheNormalPeriod() {
        AtomicLong now = new AtomicLong();
        AtomicInteger queries = new AtomicInteger();
        CliUpdateChecker checker = new CliUpdateChecker(tool -> CliToolStatus.installed(tool, "0.2.4", null),
                name -> {
                    queries.incrementAndGet();
                    return "0.3.0-rc.2";
                }, now::get);
        CliUpdateChecker.Result result = checker.check(CliToolId.DSH, false);
        assertNotNull(result);
        assertFalse(result.updateAvailable());
        assertEquals("0.2.4", result.latestVersion());
        now.set(TimeUnit.HOURS.toMillis(6) - 1);
        assertFalse(checker.check(CliToolId.DSH, false).updateAvailable());
        assertEquals(1, queries.get());
        now.set(TimeUnit.HOURS.toMillis(6));
        checker.check(CliToolId.DSH, false);
        assertEquals(2, queries.get());
    }

    private final List<List<String>> commands = new ArrayList<>();
    private final List<String> deadlines = new ArrayList<>();
    private boolean online = true;
    private String failure;
    private String tap = "homebrew/cask";
    private String release = "0.177.4";
    private String installed = "0.177.1";
    private boolean upgradeWorks = true;
    private Path bin;
    private Path link;

    private void setCaskVersion(String version) throws Exception {
        installed = version;
        Path cask = folder.getRoot().toPath().resolve("Caskroom/codex").resolve(version).resolve("bin");
        Files.createDirectories(cask);
        Path target = Files.createFile(cask.resolve("codex"));
        assumeTrue(target.toFile().setExecutable(true));
        Files.deleteIfExists(link);
        Files.createSymbolicLink(link, target);
    }

    private CliUpdateChecker fakeHomebrew() throws Exception {
        assumeTrue("Homebrew uses Unix symlinks", java.io.File.separatorChar == '/');
        bin = folder.newFolder("bin").toPath();
        link = bin.resolve("codex");
        setCaskVersion(installed);
        assumeTrue(Files.createFile(bin.resolve("brew")).toFile().setExecutable(true));
        CodexHomebrew brew = new CodexHomebrew(List.of(bin.getParent()), (builder, timeout, kill) -> {
            List<String> command = builder.command();
            commands.add(command);
            deadlines.add(command.get(1) + ":" + timeout + ":" + kill);
            if (!"info".equals(command.get(1))) {
                assertEquals("1", builder.environment().get("HOMEBREW_NO_AUTO_UPDATE"));
            }
            if ("outdated".equals(command.get(1))) {
                assertEquals("1", builder.environment().get("HOMEBREW_FORCE_API_AUTO_UPDATE"));
                throw new java.io.IOException(online ? "BREW_CODEX_EXIT_1" : "BREW_CODEX_TIMEOUT");
            }
            if ("info".equals(command.get(1))) {
                if (!online) {
                    throw new java.io.IOException("BREW_CODEX_EXIT_1");
                }
                return """
                        {"casks":[{"tap":"%s","token":"codex","installed":"%s","version":"%s"}]}
                        """.formatted(tap, installed, release);
            }
            assertEquals("1", builder.environment().get("HOMEBREW_NO_INSTALL_CLEANUP"));
            if (failure != null && failure.equals(command.get(1))) {
                throw new java.io.IOException("BREW_CODEX_EXIT_1", new java.io.IOException("curl: (28) timed out"));
            }
            if ("upgrade".equals(command.get(1)) && upgradeWorks) {
                setCaskVersion(release);
            }
            return "";
        });
        return new CliUpdateChecker(tool -> CliToolStatus.installed(tool, installed, link.toString()),
                name -> "0.177.9", () -> 0L, brew);
    }

    @Test
    public void checksCaskTargetInsteadOfGuessingFromBinPrefix() throws Exception {
        CliUpdateChecker checker = fakeHomebrew();
        var offer = checker.check(CODEX, false);
        assertTrue(offer.homebrew());
        assertEquals(release, offer.latestVersion());
        Files.delete(link);
        Files.createSymbolicLink(link, Files.createFile(bin.resolve("other")));
        assertEquals("changed", checker.installCodex(offer, () -> false, phase -> {}).status());
        assertEquals(2, commands.size());
        assertFalse(checker.check(CODEX, false).homebrew());
        assertEquals("0.177.9", checker.check(CODEX, false).latestVersion());
    }

    @Test
    public void validatesReleaseAndChecksBusyAgainBeforeRunningBrew() throws Exception {
        CliUpdateChecker checker = fakeHomebrew();
        var offer = checker.check(CODEX, false);
        AtomicInteger probes = new AtomicInteger();
        List<String> phases = new ArrayList<>();
        assertEquals("busy", checker.installCodex(offer, () -> probes.incrementAndGet() == 2, phases::add).status());
        assertTrue(phases.isEmpty());
        release = "0.177.5";
        assertEquals("changed", checker.installCodex(offer, () -> false, phase -> {}).status());
        tap = "custom/cask";
        assertNull(checker.check(CODEX, true));
        assertEquals("failed", checker.installCodex(offer, () -> false, phase -> {}).status());
        assertTrue(commands.stream().allMatch(cmd -> List.of("outdated", "info").contains(cmd.get(1))));
    }

    @Test
    public void refreshesTheCaskCatalogWithoutUpdatingHomebrewAndStillRefusesOfflineMetadata() throws Exception {
        CliUpdateChecker checker = fakeHomebrew();
        assertEquals(release, checker.check(CODEX, false).latestVersion());
        assertEquals(List.of("outdated", "--cask", "codex"), commands.get(0).subList(1, 4));
        assertEquals("info", commands.get(1).get(1));
        assertEquals(List.of("outdated:20000:true", "info:20000:true"), deadlines);
        online = false;
        assertNull(checker.check(CODEX, true));
    }

    @Test
    public void upgradesOnceAndRequiresTheNewLocalBinaryBeforeReportingSuccess() throws Exception {
        CliUpdateChecker checker = fakeHomebrew();
        var offer = checker.check(CODEX, false);
        assertEquals(2, commands.size());
        assertEquals(List.of(bin.resolve("brew").toString(), "info", "--json=v2", "--cask", "codex"), commands.get(1));
        upgradeWorks = false;
        assertEquals("failed", checker.installCodex(offer, () -> false, phase -> {}).status());
        upgradeWorks = true;
        List<String> phases = new ArrayList<>();
        var result = checker.installCodex(offer, () -> false, phase -> {
            phases.add(phase + ":" + commands.get(commands.size() - 1).get(1));
            assertEquals("busy", checker.installCodex(offer, () -> false, ignored -> {}).status());
        });
        assertEquals(List.of("installing:info", "verifying:upgrade"), phases);
        assertEquals("updated", result.status());
        assertEquals(release, result.version());
        assertEquals(List.of(bin.resolve("brew").toString(), "fetch", "--cask", "codex"), commands.get(commands.size() - 2));
        assertEquals(List.of(bin.resolve("brew").toString(), "upgrade", "--cask", "codex"), commands.get(commands.size() - 1));
        // The download may be stopped; the swap is never killed because Homebrew cannot roll it back then.
        assertEquals(List.of("fetch:600000:true", "upgrade:300000:false"), deadlines.subList(deadlines.size() - 2, deadlines.size()));
        assertFalse(checker.check(CODEX, false).updateAvailable());
        assertEquals("changed", checker.installCodex(offer, () -> false, phase -> {}).status());
    }

    @Test
    public void aFailedDownloadNeverStartsTheSwap() throws Exception {
        CliUpdateChecker checker = fakeHomebrew();
        var offer = checker.check(CODEX, false);
        failure = "fetch";
        List<String> phases = new ArrayList<>();
        assertEquals("failed", checker.installCodex(offer, () -> false, phases::add).status());
        assertEquals(List.of("installing"), phases);
        assertEquals("fetch", commands.get(commands.size() - 1).get(1));
        assertTrue(commands.stream().noneMatch(cmd -> "upgrade".equals(cmd.get(1))));
    }

    @Test
    public void logsTheBrewFailureWithItsStderr() throws Exception {
        CliUpdateChecker checker = fakeHomebrew();
        var offer = checker.check(CODEX, false);
        failure = "upgrade";
        java.io.PrintStream original = System.err;
        var captured = new java.io.ByteArrayOutputStream();
        // Outside the IDE, the platform logger writes warnings to stderr.
        System.setErr(new java.io.PrintStream(captured, true, java.nio.charset.StandardCharsets.UTF_8));
        try {
            assertEquals("failed", checker.installCodex(offer, () -> false, phase -> {}).status());
        } finally {
            System.setErr(original);
        }
        String log = captured.toString(java.nio.charset.StandardCharsets.UTF_8);
        assertTrue(log, log.contains("WARN: [CliUpdateChecker] Codex Homebrew upgrade failed"));
        assertTrue(log, log.contains("curl: (28) timed out"));
    }

    @Test
    public void optInNativeCodexCheckUsesInstalledChannel() {
        String channel = System.getenv("CCGUI_TEST_CODEX_UPDATE");
        assumeTrue("Requires local Codex and a release channel", "1".equals(channel) || "homebrew".equals(channel));
        CliUpdateChecker.Result result = new CliUpdateChecker().check(CODEX, false);
        assertNotNull(result);
        if ("homebrew".equals(channel)) {
            assertTrue(result.homebrew());
        }
        assertEquals(DependencyManager.compareVersions(result.currentVersion(), result.latestVersion()) < 0,
                result.updateAvailable());
    }
}
