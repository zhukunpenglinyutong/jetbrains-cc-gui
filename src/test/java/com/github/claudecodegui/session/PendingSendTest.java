package com.github.claudecodegui.session;

import com.github.claudecodegui.handler.SessionHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.notifications.ClaudeNotifier;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.util.IgnoreRuleMatcher;
import com.github.claudecodegui.util.MessageJsonConverter;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.RangeMarker;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BiFunction;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/** Exercise the actual asynchronous send chain without contacting a provider. */
public class PendingSendTest {
    private final Application previous = ApplicationManager.getApplication();
    private final AtomicInteger sends = new AtomicInteger();
    private CompletableFuture<JsonObject> context = new CompletableFuture<>();
    private final IgnoreRuleMatcher matcher = new IgnoreRuleMatcher("/project");
    private boolean captureTarget = true;
    private ClaudeSession session;
    private JsonObject received;

    @Before
    public void setUp() {
        ApplicationManager.setApplication((Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> method.getReturnType() == boolean.class ? false : null));
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            @Override
            public void interruptChannel(String channel, String id, String epoch) {
                fail("An undispatched turn must not interrupt an existing provider runtime");
            }

            @Override
            public CompletableFuture<SDKResult> sendMessage(String channel, String message, String id, String epoch,
                    String cwd, List<ClaudeSession.Attachment> attachments, String mode, String model, JsonObject files,
                    String agent, Boolean streaming, Boolean disableThinking, String effort, boolean ultracode,
                    MessageCallback callback) {
                sends.incrementAndGet();
                received = files;
                return CompletableFuture.completedFuture(SDKResult.success("done"));
            }
        };
        session = new ClaudeSession(null, bridge, null, null) {
            @Override
            EditorContextCollector createContextCollector(QuickFixTarget target) {
                return new EditorContextCollector(null, target) {
                    @Override
                    public CompletableFuture<JsonObject> collectContext() {
                        if (target != null && captureTarget) {
                            JsonObject inProgress = collectActiveFile(target.editor(), target.path(), matcher);
                            inProgress.addProperty("unfinished", true);
                        }
                        return context;
                    }
                };
            }
        };
        session.getState().setChannelId("test");
    }

    @After
    public void tearDown() {
        ApplicationManager.setApplication(previous);
        session.getState().setBusy(false);
        session.getState().getExecutionState().rebind();
    }

    /** The first Claude snapshot must identify the send even when the displayed text changes. */
    @Test
    public void claudeEchoesClientMessageIdBeforeContextCollectionFinishes() throws Exception {
        var send = this.session.send("  continue  ", "", null, null, null, null, null, "client-2");
        String snapshot = MessageJsonConverter.convertMessagesToJson(this.session.getState().getMessages());
        JsonObject prompt = JsonParser.parseString(snapshot).getAsJsonArray().get(0).getAsJsonObject();
        assertEquals("continue", prompt.get("content").getAsString());
        assertEquals("client-2", prompt.getAsJsonObject("raw").get("clientMessageId").getAsString());
        this.context.complete(new JsonObject());
        send.get(2, TimeUnit.SECONDS);
    }

    /** A provider-assigned ID preserves the pending prompt, but a history switch retires both title sources. */
    @Test
    public void completionTitleFollowsTheFirstSessionId() throws Exception {
        String prefix = "a".repeat(44) + "📌";
        var send = this.session.send(prefix + "details", null, "");
        this.session.getState().setSessionId("assigned");
        assertEquals(prefix + "...", ClaudeNotifier.buildTitleFromSession(this.session));
        this.session.getState().syncCompletionTitle("assigned", "Active title");
        assertEquals("Active title", ClaudeNotifier.buildTitleFromSession(this.session));
        this.session.getState().setRestoredSessionId("other");
        this.context.complete(new JsonObject());
        send.get(2, TimeUnit.SECONDS);
        assertEquals(0, this.sends.get());
        assertNull(ClaudeNotifier.buildTitleFromSession(this.session));
    }

    /** A command sent after reopening history must not label every subsequent completion. */
    @Test
    public void completionUsesTheDisplayedTitleOrTheCurrentPromptAfterCompact() {
        SessionSendService sender = new SessionSendService(null, this.session.getState(), new SessionCallbackFacade(null),
                new MessageParser(), new MessageMerger(), new com.google.gson.Gson(), null, null, null, null);
        this.session.getState().setRestoredSessionId("restored");
        sender.updateSessionStateForSend(new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "/compact"), "/compact");
        assertEquals("/compact", ClaudeNotifier.buildTitleFromSession(this.session));
        sender.updateSessionStateForSend(new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "Check the menus"), "Check the menus");
        assertEquals("/compact", this.session.getSummary());
        assertEquals("Check the menus", ClaudeNotifier.buildTitleFromSession(this.session));

        HandlerContext host = new HandlerContext(null, null, null, null, null);
        host.setSession(this.session);
        SessionHandler handler = new SessionHandler(host);
        assertTrue(handler.handle("sync_completion_title", """
                {"sessionId":"restored","title":"Review local changes"}
                """));
        sender.updateSessionStateForSend(new ClaudeSession.Message(ClaudeSession.Message.Type.USER, "Verify the API"), "Verify the API");
        assertEquals("Review local changes", ClaudeNotifier.buildTitleFromSession(this.session));

        for (String invalid : List.of("not json", "{\"sessionId\":\"restored\"}",
                "{\"sessionId\":\"restored\",\"title\":{}}", "{\"sessionId\":\"restored\",\"title\":false}")) {
            assertTrue(handler.handle("sync_completion_title", invalid));
            assertEquals("Review local changes", ClaudeNotifier.buildTitleFromSession(this.session));
        }
        assertTrue(handler.handle("sync_completion_title", """
                {"sessionId":"restored","title":"   "}
                """));
        assertEquals("Verify the API", ClaudeNotifier.buildTitleFromSession(this.session));

        this.session.getState().setRestoredSessionId("other");
        handler.handle("sync_completion_title", """
                {"sessionId":"restored","title":"Delayed rename"}
                """);
        assertNull(ClaudeNotifier.buildTitleFromSession(this.session));
        this.session.setProvider("codex");
        assertEquals("/compact", ClaudeNotifier.buildTitleFromSession(this.session));
    }

    @Test
    public void stopCancelsReadAndRejectsLateSuccess() throws Exception {
        var send = session.send("stop", null, "");
        session.interrupt().get(2, TimeUnit.SECONDS);
        assertTrue(context.isCancelled());
        assertFalse(context.complete(new JsonObject()));
        send.get(2, TimeUnit.SECONDS);
        assertEquals(0, sends.get());
        assertFalse(session.isBusy());
        assertFalse(session.isLoading());
        assertEquals(SessionExecutionState.Outcome.CANCELLED, session.getState().getExecutionSnapshot().outcome());
    }

    @Test
    public void stopWinsEvenWhenReadCannotBeCancelled() throws Exception {
        context = new CompletableFuture<>() {
            @Override
            public boolean cancel(boolean mayInterruptIfRunning) {
                return false;
            }
        };
        var send = session.send("stop", null, "");
        session.interrupt().get(2, TimeUnit.SECONDS);
        assertTrue(context.completeExceptionally(new TimeoutException()));
        send.get(2, TimeUnit.SECONDS);
        assertEquals(0, sends.get());
    }

    @Test
    public void timeoutDispatchesOrdinaryChatOnlyOnce() throws Exception {
        var send = session.send("ordinary", null, "");
        context.completeExceptionally(new TimeoutException());
        send.get(3, TimeUnit.SECONDS);
        assertFalse(context.complete(new JsonObject()));
        assertEquals(1, sends.get());
        assertEquals(0, received.size());
    }

    @Test
    public void supersededTurnCannotDispatch() throws Exception {
        var send = session.send("old", null, "");
        session.getState().beginTurn();
        context.complete(new JsonObject());
        send.get(2, TimeUnit.SECONDS);
        assertEquals(0, sends.get());
        assertTrue(session.isBusy());
    }

    @Test
    public void quickFixTimeoutPreservesOnlyApprovedSnapshotAndDoesNotAffectNextSend() throws Exception {
        var send = session.sendQuickFix("fix this", target());
        context.completeExceptionally(new TimeoutException());
        send.get(3, TimeUnit.SECONDS);
        assertEquals(1, sends.get());
        assertTrue(received.get("isQuickFix").getAsBoolean());
        assertEquals("/project/Main.java", received.get("active").getAsString());
        assertEquals("code", received.getAsJsonObject("selection").get("selectedText").getAsString());
        assertFalse(received.has("unfinished"));

        context = CompletableFuture.completedFuture(new JsonObject());
        session.send("next", null, "").get(3, TimeUnit.SECONDS);
        assertEquals(2, sends.get());
        assertEquals(0, received.size());
    }

    @Test
    public void quickFixTimeoutBeforeCaptureNeverSendsPlainPrompt() throws Exception {
        captureTarget = false;
        var send = session.sendQuickFix("fix this", target());
        context.completeExceptionally(new TimeoutException());
        send.get(2, TimeUnit.SECONDS);
        assertRejected();
    }

    @Test
    public void ignoredFileCannotBecomeQuickFixFallback() throws Exception {
        matcher.loadRulesFromContent("Main.java");
        var send = session.sendQuickFix("fix this", target());
        context.complete(new JsonObject());
        send.get(2, TimeUnit.SECONDS);
        assertRejected();
    }

    @Test
    public void changedPathOrTextCannotBecomeQuickFixFallback() {
        QuickFixTarget target = target();
        var collector = new EditorContextCollector(null, target);
        collector.collectActiveFile(target.editor(), target.path(), matcher);
        assertNotNull(collector.contextForDispatch(new JsonObject()));
        assertEquals(0, collector.collectActiveFile(target.editor(), "/project/Renamed.java", matcher).size());
        assertNull(collector.contextForDispatch(new JsonObject()));

        var editedText = target("old");
        collector = new EditorContextCollector(null, editedText);
        assertEquals(0, collector.collectActiveFile(editedText.editor(), editedText.path(), matcher).size());
        assertNull(collector.contextForDispatch(new JsonObject()));
    }

    @Test
    public void restartedReadKeepsTheQuickFixSnapshotUntilItsReplacementIsReady() {
        QuickFixTarget target = target();
        var collector = new EditorContextCollector(null, target);
        collector.collectActiveFile(target.editor(), target.path(), matcher);
        List<JsonObject> duringRestart = new ArrayList<>();
        IgnoreRuleMatcher observing = new IgnoreRuleMatcher("/project") {
            @Override
            public boolean isFileIgnored(String absoluteFilePath) {
                // A send timeout can read the fallback while a restarted read action rebuilds it.
                duringRestart.add(collector.contextForDispatch(new JsonObject()));
                return false;
            }
        };
        collector.collectActiveFile(target.editor(), target.path(), observing);
        assertEquals(1, duringRestart.size());
        assertNotNull(duringRestart.get(0));
        assertNotNull(collector.contextForDispatch(new JsonObject()));
    }

    @Test
    public void disabledEditorContextCannotBecomeQuickFixFallback() {
        QuickFixTarget target = target();
        var collector = new EditorContextCollector(null, target);
        collector.setAutoOpenFileEnabled(false);
        assertEquals(0, collector.collectActiveFile(target.editor(), target.path(), matcher).size());
        assertNull(collector.contextForDispatch(collector.collectContext().join()));
    }

    private void assertRejected() {
        assertEquals(0, sends.get());
        assertFalse(session.isLoading());
        assertFalse(session.isBusy());
        assertNotNull(session.getError());
        assertEquals(SessionExecutionState.Outcome.FAILED, session.getState().getExecutionSnapshot().outcome());
    }

    private static QuickFixTarget target() {
        return target("code");
    }

    /** A selection whose document range currently holds "code". */
    private static QuickFixTarget target(String capturedText) {
        Document document = stub(Document.class, (name, args) -> switch (name) {
            case "getCharsSequence" -> "code";
            case "getLineNumber" -> 0;
            default -> throw new AssertionError(name);
        });
        RangeMarker range = stub(RangeMarker.class, (name, args) -> switch (name) {
            case "isValid" -> true;
            case "getDocument" -> document;
            case "getStartOffset" -> 0;
            case "getEndOffset" -> 4;
            default -> throw new AssertionError(name);
        });
        Editor editor = stub(Editor.class, (name, args) -> switch (name) {
            case "isDisposed" -> false;
            case "getDocument" -> document;
            default -> throw new AssertionError(name);
        });
        return new QuickFixTarget(editor, "/project/Main.java", range, capturedText, true);
    }

    private static <T> T stub(Class<T> type, BiFunction<String, Object[], Object> handler) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type},
                (proxy, method, args) -> handler.apply(method.getName(), args)));
    }
}
