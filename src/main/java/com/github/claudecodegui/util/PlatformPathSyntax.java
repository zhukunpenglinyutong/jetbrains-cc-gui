package com.github.claudecodegui.util;

/** Separator and root syntax shared by native, UNC and MSYS paths. */
final class PlatformPathSyntax {
    private PlatformPathSyntax() {
    }

    static String normalizeToUnix(String path) {
        if (path == null || path.isEmpty()) {
            return "";
        }
        return path.replace("\\", "/");
    }

    static String normalizeToPlatform(String path) {
        if (path == null || path.isEmpty()) {
            return "";
        }
        if (PlatformUtils.isWindows()) {
            return path.replace("/", "\\");
        } else {
            return path.replace("\\", "/");
        }
    }

    static boolean isWindowsPath(String path) {
        if (path == null || path.isEmpty()) {
            return false;
        }
        // Check if it starts with a drive letter (e.g., C:, D:)
        return path.matches("^[a-zA-Z]:.*");
    }

    static boolean isUncPath(String path) {
        if (path == null || path.isEmpty()) {
            return false;
        }
        return path.startsWith("\\\\") || path.startsWith("//");
    }

    static String convertMsysToWindowsPath(String path) {
        if (path == null || path.isEmpty() || !PlatformUtils.isWindows()) {
            return path;
        }

        if (isWindowsPath(path) || isUncPath(path)) {
            return path;
        }

        // Handle tilde (home directory shorthand)
        if (path.equals("~") || path.startsWith("~/")) {
            String home = PlatformUtils.getHomeDirectory();
            if (home != null && !home.isEmpty()) {
                String expanded = path.equals("~") ? home : home + path.substring(1);
                return normalizeToPlatform(expanded);
            }
        }

        // All remaining conversions require a leading slash
        if (!path.startsWith("/")) {
            return path;
        }

        // /dev/null → NUL
        if (path.equals("/dev/null")) {
            return "NUL";
        }

        // Drive letter mapping: /c/... → C:\...
        if (path.matches("^/[a-zA-Z](/.*)?$")) {
            char driveLetter = Character.toUpperCase(path.charAt(1));
            String remainder = path.length() > 2 ? path.substring(2) : "";
            String windowsPath = driveLetter + ":" + (remainder.isEmpty() ? "/" : remainder);
            return normalizeToPlatform(windowsPath);
        }

        // /home/<username>/... → %USERPROFILE%/... (Git Bash maps /home/<user> to Windows home)
        if (path.startsWith("/home/")) {
            String home = PlatformUtils.getHomeDirectory();
            if (home != null && !home.isEmpty()) {
                String afterHome = path.substring("/home/".length());
                int slashIdx = afterHome.indexOf('/');
                if (slashIdx < 0) {
                    return normalizeToPlatform(home);
                } else {
                    return normalizeToPlatform(home + afterHome.substring(slashIdx));
                }
            }
        }

        // /tmp → system temp directory
        if (path.equals("/tmp") || path.startsWith("/tmp/")) {
            String tempDir = PlatformUtils.getTempDirectory();
            if (!tempDir.isEmpty()) {
                String remainder = path.length() > "/tmp".length() ? path.substring("/tmp".length()) : "";
                return normalizeToPlatform(tempDir + remainder);
            }
        }

        return path;
    }
}
