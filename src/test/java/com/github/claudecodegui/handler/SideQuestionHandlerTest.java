package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

import static org.junit.Assert.*;

public class SideQuestionHandlerTest {
    private static final String REQUEST = """
            {"requestId":"r","sessionId":"A","runtimeSessionEpoch":"epoch-A","supplierId":"p1",
             "question":"Explain","cwd":"/untrusted","history":[{"question":"Earlier","response":"Private"}]}
            """;
    private final BlockingQueue<String> replies = new LinkedBlockingQueue<>();
    private final RecordingBridge bridge = new RecordingBridge();
    private final HandlerContext context = new HandlerContext(null, bridge, null, null, new HandlerContext.JsCallback() {
        @Override public void callJavaScript(String name, String... args) { fail("Use the originating page"); }
        @Override public String escapeJs(String str) { return str; }
        @Override public HandlerContext.JsSender captureJavaScriptExecutor() { return replies::offer; }
    });
    private final SideQuestionHandler handler = new SideQuestionHandler(context);

    private static ClaudeSession session(String id) {
        ClaudeSession session = new ClaudeSession(null, null, null, null);
        session.getState().setProvider("claude");
        session.getState().setSessionId(id);
        session.getState().setRuntimeSessionEpoch("epoch-" + id);
        session.getState().setSupplierId("claude", "p1");
        session.getState().setCwd("/project");
        return session;
    }

    @Test
    public void sideQuestionCanDisableInheritedSessionEffort() throws Exception {
        ClaudeSession active = session("A");
        active.getState().setReasoningEffort("high");
        context.setSession(active);
        String payload = """
                {"requestId":"r","sessionId":"A","runtimeSessionEpoch":"epoch-A","supplierId":"p1",
                 "question":"Explain","model":"auto/glm","reasoningEffort":"disabled"}
                """;
        handler.handle("ask_side_question", payload);
        bridge.called.get(5, TimeUnit.SECONDS);
        bridge.answer.complete(new JsonObject());
        assertNull(bridge.params.reasoningEffort());
        assertEquals("high", active.getState().getReasoningEffort());
    }

    @Test
    public void rejectsMissingOrStaleBindingsBeforePassingHistoryToTheBridge() throws Exception {
        context.setSession(session("A"));
        for (String request : new String[] {REQUEST.replace("epoch-A", ""), REQUEST.replace("epoch-A", "old"),
                REQUEST.replace("\"A\"", "\"B\""), REQUEST.replace("p1", "p2")}) {
            handler.handle("ask_side_question", request);
            assertTrue(replies.poll(5, TimeUnit.SECONDS).contains("side_question_stale"));
        }
        context.setSession(session("B"));
        handler.handle("ask_side_question", REQUEST);
        assertTrue(replies.poll(5, TimeUnit.SECONDS).contains("side_question_stale"));
        assertFalse(bridge.called.isDone());
    }

    @Test
    public void dispatchesOffThreadWithBackendCwdAndRejectsALateReplyAfterSwitch() throws Exception {
        context.setSession(session("A"));
        handler.handle("ask_side_question", REQUEST);
        assertNotSame(Thread.currentThread(), bridge.called.get(5, TimeUnit.SECONDS));
        assertEquals("/project", bridge.params.cwd());
        assertEquals("epoch-A", bridge.params.runtimeSessionEpoch());
        assertEquals("p1", bridge.params.supplierId());
        assertTrue(bridge.current.getAsBoolean());
        context.setSession(session("B"));
        assertFalse(bridge.current.getAsBoolean());
        JsonObject reply = new JsonObject();
        reply.addProperty("success", true);
        reply.addProperty("response", "Private");
        bridge.answer.complete(reply);
        String delivered = replies.poll(5, TimeUnit.SECONDS);
        assertTrue(delivered.contains("side_question_stale"));
        assertFalse(delivered.contains("Private"));
    }

    @Test
    public void firstLiveTurnCanAssignAnIdWhileTheSideAnswerIsInFlight() throws Exception {
        ClaudeSession active = session("A");
        active.getState().setSessionId(null);
        active.getState().getExecutionState().beginTurn();
        context.setSession(active);
        handler.handle("ask_side_question", REQUEST.replace("\"A\"", "null"));
        bridge.called.get(5, TimeUnit.SECONDS);
        active.getState().setSessionId("first-id");
        assertFalse(bridge.current.getAsBoolean());
        JsonObject reply = new JsonObject();
        reply.addProperty("success", true);
        reply.addProperty("response", "same transcript");
        bridge.answer.complete(reply);
        assertTrue(replies.poll(5, TimeUnit.SECONDS).contains("same transcript"));
    }

    @Test
    public void closingThePanelCancelsOnlyItsOwnRequest() throws Exception {
        context.setSession(session("A"));
        handler.handle("ask_side_question", REQUEST);
        bridge.called.get(5, TimeUnit.SECONDS);
        handler.handle("cancel_side_question", "{\"requestId\":\"other\"}");
        assertFalse(bridge.cancelled.isDone());
        handler.handle("cancel_side_question", "{\"requestId\":\"r\"}");
        assertTrue(bridge.cancelled.isDone());
        assertFalse(bridge.current.getAsBoolean());
        bridge.answer.complete(new JsonObject());
        assertTrue(replies.isEmpty());
    }

    private static final class RecordingBridge extends ClaudeSDKBridge {
        final CompletableFuture<Thread> called = new CompletableFuture<>();
        final CompletableFuture<JsonObject> answer = new CompletableFuture<>();
        SideQuestion params;
        BooleanSupplier current;
        CompletableFuture<Void> cancelled;

        @Override
        public CompletableFuture<JsonObject> askSideQuestion(SideQuestion params, BooleanSupplier current,
                                                             CompletableFuture<Void> cancelled) {
            this.params = params;
            this.current = current;
            this.cancelled = cancelled;
            called.complete(Thread.currentThread());
            return answer;
        }
    }
}
