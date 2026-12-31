package com.github.claudecodegui.ssh;

import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionState;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import java.io.IOException;

/**
 * What the "Runs on" picker shows: the saved SSH connections, the one the session
 * runs on, and whether it can still change.
 */
public final class RemoteTargetState {

    private RemoteTargetState() {
    }

    /**
     * A session's transcript lives on the machine it ran on, so the machine is chosen
     * before the first message and kept for the rest of the session.
     */
    public static boolean isLocked(ClaudeSession session) {
        if (session == null) {
            return false;
        }
        String sessionId = session.getSessionId();
        return (sessionId != null && !sessionId.isEmpty())
                || session.isBusy()
                || !session.getMessages().isEmpty();
    }

    /** {@code {connections, selectedId, locked}} for {@code window.updateRemoteTargets}. */
    public static JsonObject build(ClaudeSession session, SshConnectionService service) throws IOException {
        JsonArray connections = new JsonArray();
        for (JsonObject connection : service.list()) {
            connections.add(connection);
        }
        SessionState state = session != null ? session.getState() : null;
        JsonObject payload = new JsonObject();
        payload.add("connections", connections);
        payload.addProperty("selectedId", state != null ? state.getRemoteTargetId() : "");
        payload.addProperty("locked", isLocked(session));
        return payload;
    }
}
