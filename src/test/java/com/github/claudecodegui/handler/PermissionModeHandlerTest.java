package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionExecutionState;
import com.github.claudecodegui.session.SessionSendService;
import com.github.claudecodegui.settings.TabStateService;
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
        public void callJavaScript(String name, String... args) { }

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
    public void devinSmartSurvivesTabReloadAndSendWithoutAnExplicitMode() {
        session.setProvider("devin");
        context.setCurrentProvider("devin");
        TabStateService tabs = new TabStateService();
        context.setSessionPreferencesChanged(() -> {
            var snapshot = new TabStateService.TabSessionState();
            snapshot.provider = session.getProvider();
            snapshot.permissionMode = session.getPermissionMode();
            tabs.saveTabSessionState(0, snapshot);
        });
        handler.handleSetMode("auto");
        TabStateService reloaded = new TabStateService();
        reloaded.loadState(tabs.getState());
        var saved = reloaded.getTabSessionState(0);
        ClaudeSession restored = new ClaudeSession(null, null, null, null);
        restored.setProvider(saved.provider);
        restored.setPermissionMode(saved.permissionMode);
        assertEquals("auto", SessionSendService.resolveEffectivePermissionMode(
                restored.getProvider(), null, restored.getPermissionMode()));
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
