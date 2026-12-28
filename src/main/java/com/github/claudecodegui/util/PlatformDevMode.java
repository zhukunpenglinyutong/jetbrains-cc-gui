package com.github.claudecodegui.util;

import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;

import java.io.File;
import java.lang.management.ManagementFactory;
import java.util.List;

/** Checks development indicators in priority order, stopping at the first match. */
final class PlatformDevMode {
    private PlatformDevMode() {
    }

    static boolean detect(Class<?> pluginClass, Logger log) {
        try {
            var app = ApplicationManager.getApplication();
            if (app != null && app.isInternal()) {
                log.info("Dev mode detected: IDE Internal Mode enabled");
                return true;
            }

            if (isDebuggerAttached(log)) {
                log.info("Dev mode detected: debugger attached");
                return true;
            }

            String systemPath = System.getProperty("idea.system.path");
            if (systemPath != null && systemPath.contains("sandbox")) {
                log.info("Dev mode detected: sandbox system path");
                return true;
            }

            String pluginsPath = System.getProperty("idea.plugins.path");
            if (pluginsPath != null && pluginsPath.contains("build")) {
                log.info("Dev mode detected: build plugins path");
                return true;
            }

            File pluginDir = PluginMetadata.getPluginDirectory(pluginClass);
            if (pluginDir != null && pluginDir.getAbsolutePath().contains("build")) {
                log.info("Dev mode detected: plugin path contains build");
                return true;
            }
        } catch (Exception e) {
            log.warn("Failed to detect plugin dev mode: " + e.getMessage());
        }

        log.info("Dev mode not detected, running in production mode");
        return false;
    }

    private static boolean isDebuggerAttached(Logger log) {
        try {
            return hasDebuggerArgument(ManagementFactory.getRuntimeMXBean().getInputArguments());
        } catch (Exception e) {
            log.warn("Failed to check debugger attachment: " + e.getMessage());
            return false;
        }
    }

    static boolean hasDebuggerArgument(List<String> arguments) {
        return arguments.stream().anyMatch(arg -> arg.contains("-agentlib:jdwp")
                || arg.contains("-Xdebug") || arg.contains("-Xrunjdwp"));
    }
}
