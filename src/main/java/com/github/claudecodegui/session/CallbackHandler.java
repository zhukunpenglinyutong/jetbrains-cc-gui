package com.github.claudecodegui.session;

import com.github.claudecodegui.permission.PermissionRequest;
import com.google.gson.JsonObject;

import java.util.List;

/**
 * Callback handler.
 * Dispatches various session callback notifications.
 */
public class CallbackHandler {
    private ClaudeSession.SessionCallback callback;

    public void setCallback(ClaudeSession.SessionCallback callback) {
        this.callback = callback;
    }

    /**
     * Notify of a message update.
     */
    public void notifyMessageUpdate(List<ClaudeSession.Message> messages) {
        if (callback != null) {
            callback.onMessageUpdate(messages);
        }
    }

    /**
     * Notify of a state change.
     */
    public void notifyStateChange(boolean busy, boolean loading, String error) {
        if (callback != null) {
            callback.onStateChange(busy, loading, error);
        }
    }

    /**
     * Notify status message (e.g., reconnecting notices).
     */
    public void notifyStatusMessage(String message) {
        if (callback != null) {
            callback.onStatusMessage(message);
        }
    }

    /**
     * Notify that a session ID was received.
     */
    public void notifySessionIdReceived(String sessionId) {
        if (callback != null) {
            callback.onSessionIdReceived(sessionId);
        }
    }

    public void notifySessionIdReceived(String sessionId, String transitionToken) {
        if (callback != null) {
            callback.onSessionIdReceived(sessionId, transitionToken);
        }
    }

    /**
     * Notify of a permission request.
     */
    public void notifyPermissionRequested(PermissionRequest request) {
        if (callback != null) {
            callback.onPermissionRequested(request);
        }
    }

    /**
     * Notify of a thinking status change.
     */
    public void notifyThinkingStatusChanged(boolean isThinking) {
        if (callback != null) {
            callback.onThinkingStatusChanged(isThinking);
        }
    }

    /**
     * Notify that slash commands were received.
     */
    public void notifySlashCommandsReceived(List<String> slashCommands) {
        if (callback != null) {
            callback.onSlashCommandsReceived(slashCommands);
        }
    }

    /**
     * Notify of a Node.js log (forwarded to frontend console).
     */
    public void notifyNodeLog(String log) {
        if (callback != null) {
            callback.onNodeLog(log);
        }
    }

    public void notifySummaryReceived(String summary) {
        if (callback != null) {
            callback.onSummaryReceived(summary);
        }
    }
    // ===== Streaming notification methods =====

    /**
     * Notify that streaming has started.
     */
    public void notifyStreamStart() {
        if (callback != null) {
            callback.onStreamStart();
        }
    }

    /**
     * Notify that streaming has ended.
     */
    public void notifyStreamEnd() {
        if (callback != null) {
            callback.onStreamEnd();
        }
    }

    /**
     * Notify of a content delta (handled by the existing onContentDelta callback).
     */
    public void notifyContentDelta(String delta) {
        if (callback != null) {
            callback.onContentDelta(delta);
        }
    }

    /**
     * Notify of a thinking delta.
     */
    public void notifyThinkingDelta(String delta) {
        if (callback != null) {
            callback.onThinkingDelta(delta);
        }
    }

    /**
     * Notify that a block reset signal was received.
     * The frontend records the boundary while retaining cumulative streaming content.
     */
    public void notifyBlockReset() {
        if (callback != null) {
            callback.onBlockReset();
        }
    }

    /**
     * Notify that compaction split the live assistant stream.
     */
    public void notifyCompactionBoundary() {
        if (this.callback != null) {
            this.callback.onCompactionBoundary();
        }
    }

    /**
     * Notify of a usage update.
     */
    public void notifyUsageUpdate(int usedTokens, int maxTokens) {
        if (callback != null) {
            callback.onUsageUpdate(usedTokens, maxTokens);
        }
    }

    /**
     * Notify that a specific message received its provider UUID.
     */
    public void notifyUserMessageUuidPatched(String content, String uuid) {
        this.notifyUserMessageUuidPatched(content, uuid, null);
    }

    /** Forward the submission ID so identical prompts remain distinguishable. */
    public void notifyUserMessageUuidPatched(String content, String uuid, String clientMessageId) {
        if (this.callback != null) {
            this.callback.onUserMessageUuidPatched(content, uuid, clientMessageId);
        }
    }

    /**
     * Notify of a Claude Code task_* SDK system event (task_started /
     * task_progress / task_notification).
     */
    public void notifyTaskEvent(String eventJson) {
        if (callback != null) {
            callback.onTaskEvent(eventJson);
        }
    }

    /**
     * Notify the active session callback about a structured Codex runtime event.
     *
     * @param eventJson serialized Codex daemon event envelope
     */
    public void notifyCodexRuntimeEvent(String eventJson) {
        if (callback != null) {
            callback.onCodexRuntimeEvent(eventJson);
        }
    }

    /**
     * Notify of Claude history page metadata (for pagination).
     */
    public void notifyClaudeHistoryPageInfo(String sessionId, int fromTurn, int totalTurns, boolean hasMore, boolean cursorReset, String sessionTitle) {
        if (callback != null) {
            callback.onClaudeHistoryPageInfo(sessionId, fromTurn, totalTurns, hasMore, cursorReset, sessionTitle);
        }
    }

    /**
     * Notify that an earlier Claude history page failed to load.
     */
    public void notifyClaudeHistoryPageError(String sessionId, String message) {
        if (callback != null) {
            callback.onClaudeHistoryPageError(sessionId, message);
        }
    }

    /**
     * Notify of an authoritative steer receipt.
     *
     * @param receipt {steerId, sessionId, status, steerUuid?, rowUuid?, atResult?, reason?}
     */
    public void notifySteerReceipt(JsonObject receipt) {
        if (callback != null) {
            callback.onSteerReceipt(receipt);
        }
    }

    /**
     * Notify of the live runtime's steer capability.
     *
     * @param capabilities {sessionId, steer}
     */
    public void notifySteerCapabilities(JsonObject capabilities) {
        if (callback != null) {
            callback.onSteerCapabilities(capabilities);
        }
    }
}
