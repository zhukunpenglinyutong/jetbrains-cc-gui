package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionExecutionState;
import org.junit.Before;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

public class PermissionModeHandlerTest {
    private final List<String> scripts = new ArrayList<>();
    private final ClaudeSession session = new ClaudeSession(null, null, null, null);
    private final HandlerContext context = new HandlerContext(null, null, null, null, new HandlerContext.JsCallback() {
        @Override
        public void callJavaScript(String name, String... args) {
            scripts.add(name + ":" + String.join(",", args));
        }

        @Override
        public String escapeJs(String value) { return value; }

        @Override
        public HandlerContext.JsSender captureJavaScriptExecutor() { return scripts::add; }
    });
    private final PermissionModeHandler handler = new PermissionModeHandler(context);

    @Before
    public void selectGemini() {
        context.setSession(session);
        context.setCurrentProvider("gemini");
        session.setProvider("gemini");
        session.setPermissionMode("plan");
    }

    @Test
    public void deferredModeReadUsesLatestModeAndCannotFollowASessionOrProviderSwitch() {
        Runnable latest = handler.captureModeReply();
        session.setPermissionMode("default");
        latest.run();
        assertEquals(List.of("window.onModeReceived:default,gemini"), scripts);

        Runnable beforeSwitch = handler.captureModeReply();
        session.setProvider("claude");
        beforeSwitch.run();
        Runnable beforeReplacement = handler.captureModeReply();
        context.setSession(null);
        beforeReplacement.run();
        assertEquals(1, scripts.size());
    }

    @Test
    public void onlyLatestSelectionOnTheSameLiveTurnReceivesWarning() {
        session.getState().beginTurn();
        Consumer<String> previous = handler.captureGeminiWarning(session, "plan");
        Consumer<String> latest = handler.captureGeminiWarning(session, "plan");
        previous.accept("obsolete");
        latest.accept("current");
        assertEquals(List.of("window.addToast?.(\"current\", 'warning');"), scripts);
    }

    @Test
    public void idleFinishedAndReplacedTurnsDoNotReceiveWarnings() {
        Consumer<String> idle = handler.captureGeminiWarning(session, "plan");
        session.getState().beginTurn();
        idle.accept("idle");
        Consumer<String> first = handler.captureGeminiWarning(session, "plan");
        var execution = session.getState().currentExecutionOwnership();
        execution.state().finish(execution.turn(), SessionExecutionState.Outcome.SUCCEEDED);
        first.accept("finished");
        session.getState().beginTurn();
        first.accept("replaced");
        assertTrue(scripts.isEmpty());
    }

    @Test
    public void changedProviderOrSessionDoesNotReceiveWarning() {
        session.getState().beginTurn();
        Consumer<String> pending = handler.captureGeminiWarning(session, "plan");
        context.setCurrentProvider("claude");
        pending.accept("wrong provider");
        context.setCurrentProvider("gemini");
        context.setSession(null);
        pending.accept("wrong session");
        assertTrue(scripts.isEmpty());
    }
}
