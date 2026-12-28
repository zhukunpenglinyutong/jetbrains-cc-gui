package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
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
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

public class SessionHandlerNodePreflightTest {
    @Test
    public void missingNodeRejectsOnlyTheSubmittedMessage() throws Exception {
        verifyRejection("send_message", null, "draft-1");
    }

    @Test
    public void obsoleteNodeRejectsAnAttachedMessageById() throws Exception {
        verifyRejection("send_message_with_attachments", "v10.2.1", "draft-2");
    }

    @Test
    public void legacyRequestKeepsTheSingleArgumentError() throws Exception {
        verifyRejection("send_message", null, null);
    }

    @Test
    public void delayedStopCannotReleaseTheQueueDuringRejectionDelivery() throws Exception {
        BlockingQueue<Runnable> edt = new LinkedBlockingQueue<>();
        BlockingQueue<String> replies = new LinkedBlockingQueue<>();
        CountDownLatch encoding = new CountDownLatch(1);
        CountDownLatch delivered = new CountDownLatch(1);
        CompletableFuture<Void> publish = new CompletableFuture<>();
        var bridge = new ClaudeSDKBridge() {
            @Override public String getCachedNodeVersion() { return null; }
            @Override public String getCachedNodePath() { return null; }
        };
        var context = new HandlerContext(null, bridge, null, null, new HandlerContext.JsCallback() {
            @Override public void callJavaScript(String name, String... args) {
                if ("addErrorMessage".equals(name)) {
                    replies.add(name + ":" + args[1]);
                    delivered.countDown();
                } else {
                    replies.add(name);
                }
            }

            @Override public String escapeJs(String value) {
                if (value.contains("Node.js")) {
                    encoding.countDown();
                    publish.orTimeout(5, TimeUnit.SECONDS).join();
                }
                return value;
            }
        });
        context.setSession(new ClaudeSession(null, null, null, null) {
            @Override public CompletableFuture<Void> interrupt() { return CompletableFuture.completedFuture(null); }
        });
        Application previous = ApplicationManager.getApplication();
        ApplicationManager.setApplication(applicationWithScheduler(edt::add));
        try {
            SessionHandler handler = new SessionHandler(context);
            assertTrue(handler.handle("interrupt_session", ""));
            Runnable stopReply = edt.poll(5, TimeUnit.SECONDS);
            assertNotNull(stopReply);
            assertTrue(handler.handle("send_message", "{\"text\":\"one\",\"clientMessageId\":\"fresh-id\"}"));
            assertTrue(encoding.await(5, TimeUnit.SECONDS));
            // The EDT must return without waiting for, or overtaking, the worker.
            stopReply.run();
            publish.complete(null);
            assertTrue(delivered.await(5, TimeUnit.SECONDS));
            assertEquals(List.of("addErrorMessage:fresh-id"), List.copyOf(replies));
        } finally {
            publish.complete(null);
            ApplicationManager.setApplication(previous);
        }
    }

    private static Application applicationWithScheduler(Consumer<Runnable> scheduler) {
        return (Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeLater".equals(method.getName())) scheduler.accept((Runnable) args[0]);
                    return method.getReturnType() == boolean.class ? false : null;
                });
    }

    private static void verifyRejection(String action, String version, String id) throws Exception {
        BlockingQueue<List<String>> replies = new LinkedBlockingQueue<>();
        AtomicReference<SessionHandler> handler = new AtomicReference<>();
        var bridge = new ClaudeSDKBridge() {
            @Override public String getCachedNodeVersion() { return version; }
            @Override public String getCachedNodePath() { return null; }
        };
        var context = new HandlerContext(null, bridge, null, null, new HandlerContext.JsCallback() {
            @Override public void callJavaScript(String name, String... args) {
                if ("addErrorMessage".equals(name)) {
                    replies.add(List.of(args));
                    // Even an immediate loading check must not undo the rejection.
                    handler.get().handle("sync_loading_state", "");
                } else if ("showLoading".equals(name)) replies.add(List.of(args));
            }
            @Override public String escapeJs(String value) { return value; }
        });
        context.setSession(new ClaudeSession(null, null, null, null));
        Object owner = context.getSession().getState().getTurnOwner();
        Application previous = ApplicationManager.getApplication();
        ApplicationManager.setApplication(applicationWithScheduler(Runnable::run));
        try {
            String payload = "{\"text\":\"question\",\"attachments\":[{\"data\":\"YQ==\"}]"
                    + (id == null ? "" : ",\"clientMessageId\":\"" + id + "\"") + "}";
            handler.set(new SessionHandler(context));
            assertTrue(handler.get().handle(action, payload));
            List<String> reply = replies.poll(5, TimeUnit.SECONDS);
            assertNotNull(reply);
            assertTrue(reply.get(0).contains("Node.js"));
            assertEquals(id == null ? 1 : 2, reply.size());
            if (id != null) assertEquals(id, reply.get(1));
            assertEquals(List.of("false"), replies.poll(5, TimeUnit.SECONDS));
            assertSame(owner, context.getSession().getState().getTurnOwner());
        } finally {
            ApplicationManager.setApplication(previous);
        }
    }
}
