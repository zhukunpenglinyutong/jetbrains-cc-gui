package com.github.claudecodegui.session;

import com.google.gson.JsonObject;

/**
 * Immutable per-turn submission preferences captured at send time so they travel
 * together across asynchronous context collection and provider routing.
 */
public record TurnSendPreferences(
        String permissionMode,
        String reasoningEffort,
        String codexFastMode,
        String dshPreset,
        String ompApprovalMode,
        String clientMessageId,
        JsonObject nativeCodexSettings,
        Boolean claudeUltracode,
        Boolean geminiSandbox
) {

    public static final TurnSendPreferences EMPTY = new TurnSendPreferences(
            null, null, null, null, null, null, null, null, null
    );

    public TurnSendPreferences withResolvedClaudeUltracode(boolean fallbackUltracode) {
        return withResolvedDefaults(clientMessageId, fallbackUltracode);
    }

    public TurnSendPreferences withResolvedDefaults(String resolvedClientMessageId, boolean fallbackUltracode) {
        boolean resolvedUltracode = claudeUltracode != null ? claudeUltracode : fallbackUltracode;
        if (java.util.Objects.equals(clientMessageId, resolvedClientMessageId)
                && claudeUltracode != null && claudeUltracode == resolvedUltracode) {
            return this;
        }
        return new TurnSendPreferences(
                permissionMode,
                reasoningEffort,
                codexFastMode,
                dshPreset,
                ompApprovalMode,
                resolvedClientMessageId,
                nativeCodexSettings,
                resolvedUltracode,
                geminiSandbox
        );
    }
}
