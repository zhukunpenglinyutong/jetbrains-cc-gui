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
        for (String response : new String[]{"1.0.2-beta", "1.0.2\nnoise", "9999999999999.1.0", "unknown"}) {
            remote.set(response);
            assertNull(checker.check(CODEX, true));
        }
    }

    private final List<List<String>> commands = new ArrayList<>();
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
        CodexHomebrew brew = new CodexHomebrew(List.of(bin.getParent()), (builder, timeout) -> {
            List<String> command = builder.command();
            commands.add(command);
            if ("info".equals(command.get(1))) {
                return """
                        {"casks":[{"tap":"%s","token":"codex","installed":"%s","version":"%s"}]}
                        """.formatted(tap, installed, release);
            }
            assertEquals("1", builder.environment().get("HOMEBREW_NO_AUTO_UPDATE"));
            assertEquals("1", builder.environment().get("HOMEBREW_NO_INSTALL_CLEANUP"));
            if (upgradeWorks) {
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
        assertEquals(1, commands.size());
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
        assertTrue(commands.stream().allMatch(cmd -> "info".equals(cmd.get(1))));
    }

    @Test
    public void upgradesOnceAndRequiresTheNewLocalBinaryBeforeReportingSuccess() throws Exception {
        CliUpdateChecker checker = fakeHomebrew();
        var offer = checker.check(CODEX, false);
        assertEquals(1, commands.size());
        assertEquals(List.of(bin.resolve("brew").toString(), "info", "--json=v2", "--cask", "codex"), commands.get(0));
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
        assertEquals(List.of(bin.resolve("brew").toString(), "upgrade", "--cask", "codex"), commands.get(commands.size() - 1));
        assertFalse(checker.check(CODEX, false).updateAvailable());
        assertEquals("changed", checker.installCodex(offer, () -> false, phase -> {}).status());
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
