package com.github.claudecodegui.cli;

/**
 * Supported headless CLI tools shown in Settings → Provider Management → CLI.
 */
public enum CliToolId {
    CODEX("codex", "Codex CLI", "codex", null),
    GROK("grok", "Grok CLI", "grok", null),
    KIMI("kimi", "Kimi CLI", "kimi", null),
    // npm / official installers expose `opencode`; the desktop app bundles `opencode-cli`.
    OPENCODE("opencode", "OpenCode", "opencode", "opencode-cli"),
    PI("pi", "PI CLI", "pi", null),
    OMP("omp", "OMP CLI", "omp", null),
    DSH("dsh", "DeepSeek Harness", "dsh", null),
    GEMINI("gemini", "Antigravity CLI", "agy", null),
    // Official installer exposes `minimax`; npm global installs expose `mcode`.
    MINIMAX("minimax", "MiniMax Code", "minimax", "mcode"),
    // ZCode has no PATH binary — the app-server entry (zcode.cjs) lives inside
    // the desktop app bundle; CliStatusDetector resolves it from well-known
    // install locations (the binary name is only a display/fallback label).
    ZCODE("zcode", "ZCode", "zcode", null),
    // Official installer links ~/.local/bin/devin; Devin Desktop bundles its own copy.
    DEVIN("devin", "Devin CLI", "devin", null);

    private final String id;
    private final String displayName;
    private final String binaryName;
    private final String altBinaryName;

    CliToolId(String id, String displayName, String binaryName, String altBinaryName) {
        this.id = id;
        this.displayName = displayName;
        this.binaryName = binaryName;
        this.altBinaryName = altBinaryName;
    }

    public String getId() {
        return id;
    }

    public String getDisplayName() {
        return displayName;
    }

    public String getBinaryName() {
        return binaryName;
    }

    /**
     * Secondary command name to probe when the primary one is not found
     * (e.g. MiniMax Code: `minimax` from the official installer, `mcode` from npm).
     */
    public String getAltBinaryName() {
        return altBinaryName;
    }

    public static CliToolId fromId(String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        String normalized = raw.trim().toLowerCase();
        for (CliToolId tool : values()) {
            if (tool.id.equals(normalized)) {
                return tool;
            }
        }
        return null;
    }
}
