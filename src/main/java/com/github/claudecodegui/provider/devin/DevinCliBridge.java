package com.github.claudecodegui.provider.devin;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.provider.common.MarkerCliBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonObject;

import java.util.List;
import java.util.concurrent.CompletableFuture;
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

    // WSLENV only forwards the stdin flag. JSON paths must be translated
    // separately, without changing the Windows ProcessBuilder directory.
    static void prepareStdin(JsonObject payload, boolean wsl) {
        if (wsl && payload.has("cwd")) {
            payload.addProperty("cwd", NodeDetector.convertToWslPath(payload.get("cwd").getAsString()));
        }
    }

    @Override
    protected CompletableFuture<SDKResult> sendCliPayload(
            String channelId, String cwd, JsonObject stdinPayload,
            List<ClaudeSession.Attachment> attachments, MessageCallback callback
    ) {
        prepareStdin(stdinPayload, NodeDetector.isWslPath(nodeDetector.findNodeExecutable()));
        return super.sendCliPayload(channelId, cwd, stdinPayload, attachments, callback);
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
