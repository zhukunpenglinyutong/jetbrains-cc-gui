package com.github.claudecodegui.pet.office;

import org.junit.Assume;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.*;

public class PetOfficeAssetRootTest {
    @Rule public final TemporaryFolder temporary = new TemporaryFolder();

    @Test public void resolvesTheCanonicalPetDirectory() throws Exception {
        Path home = temporary.newFolder("home").toPath();
        Path pets = Files.createDirectories(home.resolve(".codex/pets"));
        assertEquals(pets, PetOfficeAssetRoot.resolvePets(home));
    }

    @Test public void rejectsARedirectedCodexHome() throws Exception {
        windows();
        Path home = temporary.newFolder("home").toPath();
        Path physical = Files.createDirectories(temporary.newFolder("storage").toPath().resolve(".codex"));
        Path link = home.resolve(".codex");
        junction(link, physical);
        try {
            assertThrows(java.io.IOException.class, () -> PetOfficeAssetRoot.resolvePets(home));
        } finally {
            Files.deleteIfExists(link);
        }
    }

    private static void windows() {
        Assume.assumeTrue(System.getProperty("os.name").toLowerCase(Locale.ROOT).contains("windows"));
    }

    private static void junction(Path link, Path target) throws Exception {
        Process process = new ProcessBuilder("cmd.exe", "/d", "/c", "mklink", "/J", link.toString(), target.toString()).redirectErrorStream(true).start();
        try {
            assertTrue(process.waitFor(10, TimeUnit.SECONDS));
            assertEquals(0, process.exitValue());
        } finally {
            process.destroyForcibly();
        }
    }
}
