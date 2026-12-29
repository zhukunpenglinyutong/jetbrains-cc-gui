package com.github.claudecodegui.provider.codex;

import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.diagnostic.Logger;

import java.util.Arrays;
import java.util.List;
import java.util.regex.Pattern;

/** IDE-wide receipts survive JCEF replacing a page or discarding browser storage on restart. */
public final class CodexCliNoticeHistory {
    private static final Logger LOG = Logger.getInstance(CodexCliNoticeHistory.class);
    private static final String PROPERTY = "ccgui.codex.cliNotices.v1";
    private static final int LIMIT = 64;
    private static final String VERSION = "\\d{1,9}\\.\\d{1,9}\\.\\d{1,9}";
    private static final Pattern PAIR = Pattern.compile(VERSION + "/" + VERSION);

    private CodexCliNoticeHistory() {}

    private static List<String> read(PropertiesComponent properties) {
        return Arrays.stream(properties.getValue(PROPERTY, "").split(","))
                .filter(key -> PAIR.matcher(key).matches())
                .distinct().limit(LIMIT).toList();
    }

    public static boolean wasShown(String version, String minimumVersion) {
        try {
            return read(PropertiesComponent.getInstance()).contains(version + "/" + minimumVersion);
        } catch (RuntimeException e) {
            LOG.debug("Codex CLI notice history unavailable", e);
            return false;
        }
    }

    /** Accept version pairs only, never arbitrary text from the webview. */
    public static synchronized void record(String pair) {
        if (pair == null || !PAIR.matcher(pair).matches()) {
            return;
        }
        try {
            PropertiesComponent properties = PropertiesComponent.getInstance();
            List<String> recent = read(properties);
            if (recent.contains(pair)) {
                return;
            }
            String previous = String.join(",", recent.subList(0, Math.min(recent.size(), LIMIT - 1)));
            properties.setValue(PROPERTY, previous.isEmpty() ? pair : pair + "," + previous);
        } catch (RuntimeException e) {
            LOG.debug("Could not persist Codex CLI notice receipt", e);
        }
    }
}
