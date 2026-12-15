package com.github.claudecodegui.provider.devin;

import com.github.claudecodegui.provider.common.MarkerCliBridge;
import com.google.gson.JsonObject;

import java.util.List;
import java.util.function.BooleanSupplier;

/**
 * Devin CLI bridge.
 *
 * <p>No npm SDK — each turn runs channel-manager {@code devin send}, which drives
 * a short-lived {@code devin acp} (Agent Client Protocol over stdio) child and
 * maps its session updates onto the shared marker protocol. Session continuity
 * comes from ACP {@code session/load}.
 */
public class DevinCliBridge extends MarkerCliBridge {

    public DevinCliBridge() {
        super(DevinCliBridge.class);
    }

    @Override
    protected String getProviderName() {
        return "devin";
    }

    @Override
    protected String getStdinEnvKey() {
        return "DEVIN_USE_STDIN";
    }

    @Override
    public List<JsonObject> getSessionMessages(String sessionId, String cwd) {
        return new DevinHistoryReader().getSessionMessages(sessionId, cwd);
    }

    @Override
    public List<JsonObject> getSessionMessages(String sessionId, String cwd,
                                               BooleanSupplier cancellation) {
        return new DevinHistoryReader().getSessionMessages(sessionId, cwd, cancellation);
    }
}
