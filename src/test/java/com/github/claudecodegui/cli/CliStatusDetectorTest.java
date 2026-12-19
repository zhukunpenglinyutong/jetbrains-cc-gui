package com.github.claudecodegui.cli;

import com.github.claudecodegui.util.PlatformUtils;
import org.junit.Test;

import java.io.File;
import java.util.List;
import java.util.Map;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

public class CliStatusDetectorTest {

    @Test
    public void envKeysFor_geminiExposesTheThreeOverrideKeys() {
        assertArrayEquals(
                new String[]{"GEMINI_BIN", "GEMINI_PATH", "GEMINI_CLI_PATH"},
                CliStatusDetector.envKeysFor(CliToolId.GEMINI)
        );
    }

    @Test
    public void envKeysFor_everyToolUsesBinPathCliPathConvention() {
        for (CliToolId tool : CliToolId.values()) {
            // ZCode has no PATH binary, so its override keys are the bundle
            // file path rather than BIN/PATH/CLI_PATH.
            if (tool == CliToolId.ZCODE) {
                continue;
            }
            String[] keys = CliStatusDetector.envKeysFor(tool);
            String suffix = tool.getId().toUpperCase();
            assertEquals(tool + " first env key", suffix + "_BIN", keys[0]);
            assertEquals(tool + " second env key", suffix + "_PATH", keys[1]);
            assertEquals(tool + " third env key", suffix + "_CLI_PATH", keys[2]);
        }
    }

    @Test
    public void envKeysFor_zcodePointsAtTheBundleFile() {
        assertArrayEquals(
                new String[]{"ZCODE_CLI_PATH", "ZCODE_PATH"},
                CliStatusDetector.envKeysFor(CliToolId.ZCODE)
        );
    }

    @Test
    public void homeBinDirs_geminiLooksInLocalBin() {
        String home = "/home/test-user";
        List<String> dirs = CliStatusDetector.homeBinDirs(CliToolId.GEMINI, home);

        // Home candidate comes first (precedence over PATH-style fallback dirs,
        // which homeBinDirs also appends by design).
        String expected = new File(new File(home, ".local"), "bin").getAbsolutePath();
        assertEquals(expected, dirs.get(0));
        assertEquals(true, dirs.contains(expected));
    }

    /** Checks the official Windows install path even when the IDE has a sparse PATH. */
    @Test
    public void homeBinDirs_geminiLooksInOfficialWindowsInstallDirectory() {
        assumeTrue(PlatformUtils.isWindows());
        String home = "C:\\Users\\test-user";
        String localAppData = System.getenv("LOCALAPPDATA");
        File local = localAppData == null || localAppData.isBlank() ? new File(home, "AppData\\Local") : new File(localAppData);
        assertTrue(CliStatusDetector.homeBinDirs(CliToolId.GEMINI, home).contains(new File(local, "agy\\bin").getAbsolutePath()));
    }

    @Test
    public void homeBinDirs_minimaxAndGeminiAreIsolated() {
        String home = "/home/test-user";
        List<String> minimaxDirs = CliStatusDetector.homeBinDirs(CliToolId.MINIMAX, home);
        List<String> geminiDirs = CliStatusDetector.homeBinDirs(CliToolId.GEMINI, home);

        String localBin = new File(new File(home, ".local"), "bin").getAbsolutePath();
        String minimaxBin = new File(new File(home, ".minimax"), "bin").getAbsolutePath();
        String minimaxCode = new File(home, ".minimax-code").getAbsolutePath();

        assertEquals(minimaxBin, minimaxDirs.get(0));
        assertEquals(minimaxCode, minimaxDirs.get(1));
        assertEquals(localBin, minimaxDirs.get(2));

        assertEquals(localBin, geminiDirs.get(0));
        assertFalse(geminiDirs.contains(minimaxBin));
        assertFalse(geminiDirs.contains(minimaxCode));
    }

    @Test
    public void homeBinDirs_blankHomeYieldsNoDirs() {
        assertEquals(List.of(), CliStatusDetector.homeBinDirs(CliToolId.GEMINI, " "));
        assertEquals(List.of(), CliStatusDetector.homeBinDirs(CliToolId.GEMINI, null));
    }

    @Test
    public void extraEnvFor_disablesAgyAutoUpdateForGeminiOnly() {
        assertEquals(
                Map.of("AGY_CLI_DISABLE_AUTO_UPDATE", "true"),
                CliStatusDetector.extraEnvFor(CliToolId.GEMINI)
        );
        for (CliToolId tool : CliToolId.values()) {
            if (tool == CliToolId.GEMINI) {
                continue;
            }
            assertEquals(tool + " should not set agy auto-update env", Map.of(), CliStatusDetector.extraEnvFor(tool));
        }
    }
}
