package com.github.claudecodegui.util;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import static com.github.claudecodegui.util.PlatformPathSyntax.normalizeToUnix;

/** Local directory candidates and the case-insensitive prefix rule used by PathUtils. */
final class TempDirectoryPaths {
    private TempDirectoryPaths() {
    }

    static List<String> getTempPaths() {
        Set<String> paths = new HashSet<>();

        // Primary temp directory from PlatformUtils (handles TEMP/TMP/TMPDIR/java.io.tmpdir)
        String primaryTemp = PlatformUtils.getTempDirectory();
        if (!primaryTemp.isEmpty()) {
            paths.add(normalizeToUnix(primaryTemp).toLowerCase());
        }

        // java.io.tmpdir as additional fallback
        String javaTmpDir = System.getProperty("java.io.tmpdir");
        if (javaTmpDir != null && !javaTmpDir.isEmpty()) {
            paths.add(normalizeToUnix(javaTmpDir).toLowerCase());
        }

        if (PlatformUtils.isWindows()) {
            String localAppData = PlatformUtils.getEnvIgnoreCase("LOCALAPPDATA");
            if (localAppData != null && !localAppData.isEmpty()) {
                paths.add(normalizeToUnix(localAppData + "\\Temp").toLowerCase());
            }
        } else {
            paths.add("/tmp");
            paths.add("/var/tmp");
            paths.add("/private/tmp"); // macOS
        }

        return new ArrayList<>(paths);
    }

    static boolean isTempDirectory(String path) {
        if (path == null || path.isEmpty()) {
            return false;
        }

        String normalizedPath = normalizeToUnix(path).toLowerCase();
        List<String> tempPaths = getTempPaths();

        for (String tempPath : tempPaths) {
            if (tempPath != null && normalizedPath.startsWith(tempPath)) {
                return true;
            }
        }

        return false;
    }
}
