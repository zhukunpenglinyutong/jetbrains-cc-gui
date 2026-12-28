package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.TurnSendPreferences;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

public class SessionHandlerPreflightOwnershipTest {
    private final CountDownLatch checking = new CountDownLatch(1);
    private final CompletableFuture<String> version = new CompletableFuture<>();
    private final BlockingQueue<String> events = new LinkedBlockingQueue<>();
    private final HandlerContext context = new HandlerContext(null, new ClaudeSDKBridge() {
        @Override public String getCachedNodeVersion() {
            checking.countDown();
            return version.orTimeout(10, TimeUnit.SECONDS).join();
        }
    }, null, null, new HandlerContext.JsCallback() {
        @Override public void callJavaScript(String name, String... args) {
            if ("onSendPreflightResult".equals(name)) {
                events.add(String.join(":", args));
            }
        }
        @Override public String escapeJs(String value) { return value; }
    });

    private final class ProbeSession extends ClaudeSession {
        ProbeSession(String id) {
            super(null, null, null, null);
            getState().setProvider("codex");
            getState().setRestoredSessionId(id);
            getState().setCwd("/tmp/" + id);
        }

        @Override public CompletableFuture<Void> sendWithPreferences(String text, List<Attachment> attachments,
                String agent, List<String> files, TurnSendPreferences preferences) {
            events.add(getSessionId() + ":" + text + ":" + (attachments == null ? 0 : attachments.size()));
            getState().beginTurn();
            return CompletableFuture.completedFuture(null);
        }
    }

    private SessionHandler submit(boolean attached) throws Exception {
        context.setSession(new ProbeSession("A"));
        SessionHandler handler = new SessionHandler(context);
        assertTrue(handler.handle(attached ? "send_message_with_attachments" : "send_message", """
                {"text":"draft","clientMessageId":"first",
                 "attachments":[{"fileName":"a.png","mediaType":"image/png","data":"YQ=="}]}
                """));
        assertTrue(checking.await(5, TimeUnit.SECONDS));
        return handler;
    }

    private void resolve(String... expected) throws Exception {
        version.complete("v22.12.0");
        for (String event : expected) {
            assertEquals(event, events.poll(5, TimeUnit.SECONDS));
        }
    }

    @Test
    public void neverRoutesAttachmentsToAReplacementSession() throws Exception {
        submit(true);
        long token = context.beginSessionTransition();
        context.setSession(new ProbeSession("B"));
        context.finishSessionTransition(token);
        resolve("first:cancelled");
        assertEquals("/tmp/B", context.getSession().getCwd());
    }

    @Test
    public void aThreadSwitchRetiresTheOldSendEvenIfTheSameFacadeAndIdReturn() throws Exception {
        submit(false);
        var state = context.getSession().getState();
        state.setRestoredSessionId("B");
        state.setRestoredSessionId("A");
        resolve("first:cancelled");
    }

    @Test
    public void rechecksOwnershipAfterResolvingTheWorkingDirectory() throws Exception {
        context.setSession(new ProbeSession("A"));
        var preflight = new SessionSendPreflight(context);
        version.complete("v22.12.0");
        preflight.run(preflight.capture(), "first", () -> {
            context.getSession().getState().rotateRuntimeSessionEpoch();
            return "/tmp/A";
        }, cwd -> events.add("unexpected send")).get(5, TimeUnit.SECONDS);
        assertEquals(List.of("first:cancelled"), List.copyOf(events));
    }

    @Test
    public void aRefusedTransitionKeepsTheOriginalBinding() throws Exception {
        submit(true);
        context.finishSessionTransition(context.beginSessionTransition());
        resolve("A:draft:1", "first:accepted");
    }

    @Test
    public void stoppingDuringDetectionOnlyCancelsTheEarlierSubmission() throws Exception {
        Application previous = ApplicationManager.getApplication();
        ApplicationManager.setApplication((Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeLater".equals(method.getName())) {
                        ((Runnable) args[0]).run();
                    }
                    return method.getReturnType() == boolean.class ? false : null;
                }));
        try {
            SessionHandler handler = submit(true);
            assertTrue(handler.handle("interrupt_session", ""));
            resolve("first:cancelled");
            assertTrue(handler.handle("send_message", "{\"text\":\"next\",\"clientMessageId\":\"second\"}"));
            resolve("A:next:0", "second:accepted");
        } finally {
            version.complete(null);
            ApplicationManager.setApplication(previous);
        }
    }
}
