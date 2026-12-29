package com.github.claudecodegui.util;

import org.junit.Test;

import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class PathUtilsPlatformTest {
    @Test
    public void nativePathsAndBothUncFormsPassThroughUnchanged() {
        assertNull(PathUtils.convertMsysToWindowsPath(null));
        for (String path : List.of("", "C:/workspace", "D:\\a b", "x:relative", "//server/share",
                "\\\\server\\share", "/usr/local", "relative/path", "~someone")) {
            assertEquals(path, PathUtils.convertMsysToWindowsPath(path));
        }
    }

    @Test
    public void mapsOnlySupportedMsysFormsOnWindows() {
        assertPlatformPath("/c", "C:\\");
        assertPlatformPath("/d/work tree/文件", "D:\\work tree\\文件");
        assertPlatformPath("/dev/null", "NUL");
        String home = PlatformUtils.getHomeDirectory();
        if (home != null && !home.isEmpty()) {
            assertPlatformPath("~", home.replace('/', '\\'));
            assertPlatformPath("~/repo", home.replace('/', '\\') + "\\repo");
            assertPlatformPath("/home/alice/repo", home.replace('/', '\\') + "\\repo");
        }
        String temp = PlatformUtils.getTempDirectory();
        if (!temp.isEmpty()) {
            assertPlatformPath("/tmp/run", temp.replace('/', '\\') + "\\run");
        }
    }

    private static void assertPlatformPath(String input, String windows) {
        assertEquals(PlatformUtils.isWindows() ? windows : input, PathUtils.convertMsysToWindowsPath(input));
    }

    @Test
    public void temporaryCandidatesAreIndependentNormalizedListsWithPrefixMatching() {
        assertFalse(PathUtils.isTempDirectory(null));
        assertFalse(PathUtils.isTempDirectory(""));
        List<String> paths = PathUtils.getTempPaths();
        String temp = PlatformUtils.getTempDirectory();
        if (!temp.isEmpty()) {
            assertTrue(paths.contains(temp.replace('\\', '/').toLowerCase()));
            assertTrue(PathUtils.isTempDirectory(temp + "\\child"));
            // Existing consumers match prefixes even without a path separator.
            assertTrue(PathUtils.isTempDirectory(temp + "-sibling"));
        }
        if (!PlatformUtils.isWindows()) {
            assertTrue(paths.containsAll(List.of("/tmp", "/var/tmp", "/private/tmp")));
        }
        List<String> expected = List.copyOf(paths);
        paths.clear();
        assertEquals(expected, PathUtils.getTempPaths());
    }
}
