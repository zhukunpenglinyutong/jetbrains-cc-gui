package com.github.claudecodegui.session;

import com.github.claudecodegui.session.ClaudeSession.Message;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

public class FirstPromptTitleTest {
    @Test
    public void singleLineLimitDoesNotSplitUnicodeCharactersOrAppendAnEllipsis() {
        assertEquals("short", FirstPromptTitle.fromText("  short  "));
        assertEquals("one two", FirstPromptTitle.fromText(" \n one\t \r\ntwo  "));
        assertEquals("1234567890", FirstPromptTitle.fromText("1234567890"));
        assertEquals("1234567890", FirstPromptTitle.fromText("12345678901"));
        String tenChineseCharacters = "\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341";
        assertEquals(tenChineseCharacters, FirstPromptTitle.fromText(tenChineseCharacters + "\u4e00"));
        String developer = "\uD83D\uDC69\u200D\uD83D\uDCBB";
        assertEquals("123456789" + developer, FirstPromptTitle.fromText("123456789" + developer + "!"));
        assertEquals("123456789e\u0301", FirstPromptTitle.fromText("123456789e\u0301!"));
    }

    @Test
    public void firstTextSurvivesIdentityDiscoveryAndHistoryRefresh() {
        SessionState state = new SessionState();
        state.rememberFirstPrompt(" \n  ");
        assertNull(state.getFirstPromptTitle());
        state.rememberFirstPrompt("first question");
        state.setSessionId("provider-assigned-id");
        state.rememberFirstPrompt("another question");
        state.replaceMessages(List.of(new Message(Message.Type.USER, "different visible page")));
        state.updateHistoryTitle(List.of(new HistoryPrompt(0, "id", "rewritten")), true);
        assertEquals("first ques", state.getFirstPromptTitle());
    }

    @Test
    public void historyRebindWaitsForTheActualFirstUserTurn() {
        SessionState state = new SessionState();
        state.rememberFirstPrompt("old thread");
        state.setRestoredSessionId("new-thread");
        state.replaceMessages(List.of(new Message(Message.Type.USER, "middle of history")));
        state.updateHistoryTitle(List.of(), true);
        state.rememberFirstPrompt("follow-up");
        assertNull(state.getFirstPromptTitle());

        JsonObject meta = new JsonObject();
        meta.addProperty("isMeta", true);
        state.prependMessages(List.of(
                new Message(Message.Type.ASSISTANT, "welcome"),
                new Message(Message.Type.USER, "internal", meta),
                new Message(Message.Type.USER, "[tool_result]"),
                new Message(Message.Type.USER, ""),
                new Message(Message.Type.USER, "new thread")));
        state.updateHistoryTitle(List.of(), false);
        assertEquals("new thread", state.getFirstPromptTitle());
        state.clearMessages();
        assertNull(state.getFirstPromptTitle());
    }
}
