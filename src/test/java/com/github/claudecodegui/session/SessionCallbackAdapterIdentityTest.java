package com.github.claudecodegui.session;

import com.github.claudecodegui.util.JsUtils;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;

public class SessionCallbackAdapterIdentityTest {
    /** JavaScript-only escapes inside JSON would prevent the page from restoring its title. */
    @Test
    public void historyTitleEscapesApostrophesAndBackticksOnlyOnce() {
        Application previous = ApplicationManager.getApplication();
        List<String> pages = new ArrayList<>();
        SessionCallbackAdapter adapter = new SessionCallbackAdapter(null, (name, args) -> pages.add(args[0]), null, () -> true, null);
        try {
            ApplicationManager.setApplication((Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                    new Class<?>[]{Application.class}, (proxy, method, args) -> {
                        if ("invokeLater".equals(method.getName())) {
                            ((Runnable) args[0]).run();
                        }
                        return method.getReturnType() == boolean.class ? false : null;
                    }));
            adapter.onClaudeHistoryPageInfo("s", 1, 2, true, false, "What's `new`?");
            String expected = """
                    {"sessionId":"s","fromTurn":1,"totalTurns":2,"hasMore":true,"cursorReset":false,"sessionTitle":"What's `new`?"}""";
            assertEquals(List.of(JsUtils.escapeJs(expected)), pages);
        } finally {
            ApplicationManager.setApplication(previous);
            adapter.dispose();
        }
    }

    @Test
    public void restoredIdentityCarriesItsRequestWhileNativeIdentityRemainsCompatible() {
        List<List<String>> identities = new ArrayList<>();
        SessionCallbackAdapter adapter = new SessionCallbackAdapter(null, (name, args) -> {
            if (name.equals("setSessionId")) { identities.add(List.of(args)); }
        }, null, () -> true, null);
        try {
            ClaudeSession session = new ClaudeSession(null, null, null, null);
            session.setCallback(adapter);
            session.setSessionInfo("restored", "/fixture", "request-A");
            session.setSessionInfo("restored", "/fixture", "request-B");
            adapter.onSessionIdReceived("restored");
            adapter.onSessionIdReceived("native-new-id");
            assertEquals(List.of(List.of("restored", "request-A"), List.of("restored", "request-B"),
                    List.of("native-new-id")), identities);
            adapter.deactivate();
            session.setSessionInfo("late", "/fixture", "request-C");
            assertEquals(3, identities.size());
        } finally {
            adapter.dispose();
        }
    }
}
