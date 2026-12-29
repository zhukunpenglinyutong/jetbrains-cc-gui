package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.handler.CliStatusHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.session.CallbackHandler;
import com.github.claudecodegui.session.CodexMessageHandler;
import com.github.claudecodegui.session.SessionState;
import com.google.gson.JsonParser;
import com.intellij.ide.util.AppPropertyService;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.mock.MockApplication;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.util.Disposer;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.*;

public class CodexCliNoticeHistoryTest {
    private static final String NOTICE = """
            {"kind":"nativeWarning","payload":{"method":"cliVersionOutdated","version":"0.153.4",
            "minimumVersion":"0.160.0","message":"Update Codex CLI"}}
            """;

    @Test
    public void onlyVisibleReceiptsSurviveRestartAndRuntimeEventsStillReachSubscribers() {
        AppPropertyService properties = new AppPropertyService();
        List<String> events = new ArrayList<>();
        withProperties(properties, () -> {
            forward(NOTICE, events);
            forward(NOTICE, events);
            var handler = new CliStatusHandler(new HandlerContext(null, null, null, null, null));
            assertTrue(handler.handle("codex_cli_notice_shown", "0.153.4/0.160.0"));
        });
        assertEquals(List.of(NOTICE, NOTICE), events);

        AppPropertyService restored = new AppPropertyService();
        restored.loadState(properties.getState());
        withProperties(restored, () -> {
            forward(NOTICE, events);
            forward(NOTICE.replace("0.160.0", "0.170.0"), events);
            forward(NOTICE.replace("cliVersionOutdated", "warning"), events);
        });
        assertEquals(5, events.size());
        var payload = JsonParser.parseString(events.get(2)).getAsJsonObject().getAsJsonObject("payload");
        assertTrue(payload.get("noticeShown").getAsBoolean());
        assertEquals("Update Codex CLI", payload.get("message").getAsString());
        assertEquals(NOTICE.replace("0.160.0", "0.170.0"), events.get(3));
        assertEquals(NOTICE.replace("cliVersionOutdated", "warning"), events.get(4));
    }

    @Test
    public void boundsTheHistoryAndRejectsUnrelatedContent() {
        withProperties(new AppPropertyService(), () -> {
            for (int version = 1; version <= 65; version++) {
                CodexCliNoticeHistory.record("0." + version + ".0/0.160.0");
            }
            CodexCliNoticeHistory.record("0.65.0/0.160.0");
            CodexCliNoticeHistory.record("0.1.0/0.160.0,invalid");
            assertFalse(CodexCliNoticeHistory.wasShown("0.1.0", "0.160.0"));
            assertTrue(CodexCliNoticeHistory.wasShown("0.2.0", "0.160.0"));
            assertTrue(CodexCliNoticeHistory.wasShown("0.65.0", "0.160.0"));
        });
    }

    private static void forward(String content, List<String> events) {
        new CodexMessageHandler(new SessionState(), new CallbackHandler() {
            @Override
            public void notifyCodexRuntimeEvent(String eventJson) {
                events.add(eventJson);
            }
        }).onMessage("codex_runtime_event", content);
    }

    private static void withProperties(PropertiesComponent properties, Runnable check) {
        var previous = ApplicationManager.getApplication();
        var root = Disposer.newDisposable();
        try {
            var app = new MockApplication(root);
            ApplicationManager.setApplication(app);
            app.registerService(PropertiesComponent.class, properties);
            check.run();
        } finally {
            ApplicationManager.setApplication(previous);
            Disposer.dispose(root);
        }
    }
}
