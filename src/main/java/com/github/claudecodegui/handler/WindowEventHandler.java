package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

/**
 * Handles window-level events from the frontend:
 * heartbeat, tab status changes, session lifecycle signals, and DOM commit acknowledgments.
 */
public class WindowEventHandler extends BaseMessageHandler {

    private static final Logger LOG = Logger.getInstance(WindowEventHandler.class);
    private static final String[] SUPPORTED_TYPES = {
        "heartbeat", "activation_frame_stalled", "tab_loading_changed", "tab_status_changed",
        "create_new_session", "frontend_ready", "history_dom_committed",
        "history_render_complete", "surface_damage_applied",
        "refresh_slash_commands", "request_transcript_replay"
    };

    /**
     * Callback interface for window-level operations.
     */
    public interface Callback {
        void onHeartbeat(String content);
        /**
         * The visible page produced no animation frame shortly after its tab became active
         * (or after a recovery reload finished), while its JS thread and timers still run.
         */
        default void onActivationFrameStalled(String content) {
        }
        void onTabLoadingChanged(boolean loading);
        void onTabStatusChanged(String status);
        void onCreateNewSession();
        default void onCreateNewSession(String transitionToken) { onCreateNewSession(); }
        default void onCreateNewSession(String transitionToken, String provider) { onCreateNewSession(transitionToken); }
        void onFrontendReady();
        void onHistoryRenderComplete(long commitEpoch);
        void onSurfaceDamageApplied(String token, String phase, boolean applied);
        void onRefreshSlashCommands();
        /**
         * Replay a full transcript snapshot when an incremental tail cannot be aligned.
         */
        default void onRequestTranscriptReplay() {
        }
    }

    private final Callback callback;

    public WindowEventHandler(HandlerContext context, Callback callback) {
        super(context);
        this.callback = callback;
    }

    @Override
    public boolean handle(String type, String content) {
        switch (type) {
            case "heartbeat":
                callback.onHeartbeat(content);
                return true;
            case "activation_frame_stalled":
                callback.onActivationFrameStalled(content);
                return true;
            case "tab_loading_changed":
                handleTabLoadingChanged(content);
                return true;
            case "tab_status_changed":
                handleTabStatusChanged(content);
                return true;
            case "create_new_session":
                callback.onCreateNewSession(parseRequestField(content, "transitionToken"), parseRequestField(content, "provider"));
                return true;
            case "frontend_ready":
                callback.onFrontendReady();
                return true;
            case "history_dom_committed":
                callback.onHistoryRenderComplete(parseHistoryCommitEpoch(content));
                return true;
            case "history_render_complete":
                callback.onHistoryRenderComplete(1L);
                return true;
            case "surface_damage_applied":
                handleSurfaceDamageApplied(content);
                return true;
            case "refresh_slash_commands":
                callback.onRefreshSlashCommands();
                return true;
            case "request_transcript_replay":
                this.callback.onRequestTranscriptReplay();
                return true;
            default:
                return false;
        }
    }

    private static String parseRequestField(String content, String field) {
        try {
            JsonObject request = new Gson().fromJson(content, JsonObject.class);
            return request != null && request.has(field) && request.get(field).isJsonPrimitive()
                    ? request.get(field).getAsString() : null;
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    @Override
    public String[] getSupportedTypes() {
        return SUPPORTED_TYPES;
    }

    private void handleTabLoadingChanged(String content) {
        try {
            JsonObject json = new Gson().fromJson(content, JsonObject.class);
            boolean loading = json.has("loading") && json.get("loading").getAsBoolean();
            callback.onTabLoadingChanged(loading);
        } catch (Exception e) {
            LOG.warn("[TabLoading] Failed to parse loading state: " + e.getMessage());
        }
    }

    private void handleTabStatusChanged(String content) {
        try {
            JsonObject json = new Gson().fromJson(content, JsonObject.class);
            String statusStr = json.has("status") ? json.get("status").getAsString() : "idle";
            callback.onTabStatusChanged(statusStr);
        } catch (Exception e) {
            LOG.warn("[TabStatus] Failed to parse tab status: " + e.getMessage());
        }
    }

    private void handleSurfaceDamageApplied(String content) {
        try {
            JsonObject json = new Gson().fromJson(content, JsonObject.class);
            String token = json.has("token") ? json.get("token").getAsString() : "";
            String phase = json.has("phase") ? json.get("phase").getAsString() : "";
            boolean applied = json.has("applied") && json.get("applied").getAsBoolean();
            callback.onSurfaceDamageApplied(token, phase, applied);
        } catch (Exception e) {
            LOG.warn("[WebviewSurface] Failed to parse damage acknowledgment: "
                    + e.getMessage());
        }
    }

    private long parseHistoryCommitEpoch(String content) {
        try {
            return Math.max(1L, Long.parseLong(content == null ? "" : content.trim()));
        } catch (NumberFormatException e) {
            LOG.warn("[WebviewSurface] Invalid history commit epoch: " + content);
            return 1L;
        }
    }
}
