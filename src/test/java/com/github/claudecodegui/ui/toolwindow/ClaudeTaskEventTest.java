package com.github.claudecodegui.ui.toolwindow;

import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

public class ClaudeTaskEventTest {
    private static ClaudeSession open(String id) {
        ClaudeSession session = new ClaudeSession(null, null, null, null);
        session.getState().setSessionId(id);
        return session;
    }

    private static JsonObject event() {
        JsonObject data = new JsonObject();
        data.addProperty("sessionId", "shared");
        JsonObject task = new JsonObject();
        task.addProperty("type", "task_notification");
        data.add("taskEvent", task);
        return data;
    }

    @Test
    public void taskCompletionBelongsToOnlyOneRuntimeEvenWhenTheIdsMatch() {
        ClaudeSession original = open("shared");
        JsonObject data = event();
        data.addProperty("runtimeSessionEpoch", original.getRuntimeSessionEpoch());
        assertEquals(data.get("taskEvent").toString(), ClaudeChatWindow.taskEventPayload(original, data));
        assertNull(ClaudeChatWindow.taskEventPayload(open("shared"), data));
        assertNull(ClaudeChatWindow.taskEventPayload(null, data));
        original.setProvider("codex");
        assertNull(ClaudeChatWindow.taskEventPayload(original, data));
    }

    @Test
    public void legacyEventsWithoutAnEpochStillRequireTheClaudeProviderAndSession() {
        JsonObject data = event();
        ClaudeSession original = open("shared");
        assertEquals(data.get("taskEvent").toString(), ClaudeChatWindow.taskEventPayload(original, data));
        assertNull(ClaudeChatWindow.taskEventPayload(open("another"), data));
        original.setProvider("codex");
        assertNull(ClaudeChatWindow.taskEventPayload(original, data));
    }

    /** A reopened agy conversation cannot receive task state from its former process. */
    @Test
    public void geminiSnapshotsRequireProviderSessionAndEpoch() {
        ClaudeSession session = open("shared");
        JsonObject data = event();
        data.getAsJsonObject("taskEvent").addProperty("subtype", "gemini_background_tasks_changed");
        data.addProperty("runtimeSessionEpoch", session.getRuntimeSessionEpoch());
        assertNull(ClaudeChatWindow.taskEventPayload(session, data));
        session.setProvider("gemini");
        data.addProperty("runtimeSessionEpoch", session.getRuntimeSessionEpoch());
        assertEquals(data.get("taskEvent").toString(), ClaudeChatWindow.taskEventPayload(session, data));
        data.addProperty("sessionId", "another");
        assertNull(ClaudeChatWindow.taskEventPayload(session, data));
        data.addProperty("sessionId", "shared");
        data.addProperty("runtimeSessionEpoch", "retired");
        assertNull(ClaudeChatWindow.taskEventPayload(session, data));
        data.remove("runtimeSessionEpoch");
        assertNull(ClaudeChatWindow.taskEventPayload(session, data));
    }

    @Test
    public void invalidEpochOrMissingTaskCannotBeForwarded() {
        ClaudeSession original = open("shared");
        JsonObject data = event();
        data.add("runtimeSessionEpoch", new JsonObject());
        assertNull(ClaudeChatWindow.taskEventPayload(original, data));
        data.remove("runtimeSessionEpoch");
        data.remove("taskEvent");
        assertNull(ClaudeChatWindow.taskEventPayload(original, data));
        data.add("taskEvent", null);
        assertNull(ClaudeChatWindow.taskEventPayload(original, data));
    }
}
