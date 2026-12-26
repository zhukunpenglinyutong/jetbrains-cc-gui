package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexNativeHistoryReader;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.HistoryPrompt;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;

import static org.junit.Assert.*;

public class HistoryTurnDirectoryTest {
    @Test
    public void claudeSeekVerifiesIdentityAndLeavesTheLiveWindowIntact() {
        List<String> calls = new ArrayList<>();
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            @Override
            public JsonObject getSessionMessagesPage(String id, String cwd, Integer before, int limit) {
                return JsonParser.parseString("""
                        {"success":true,"fromTurn":40,"toTurn":70,"totalTurns":70,"hasMore":true,
                         "directory":[{"turn":3,"span":2,"id":"early","content":"same"}],
                         "messages":[{"type":"user","uuid":"live","message":{"content":"same"}}]}
                        """).getAsJsonObject();
            }

            @Override
            public JsonObject getSessionMessagesPage(String id, String cwd, Integer before, int limit, BooleanSupplier cancelled) {
                calls.add(cwd + "|" + before + "|" + limit);
                return JsonParser.parseString("""
                        {"success":true,"fromTurn":3,"cursorReset":false,"messages":[
                         {"type":"user","uuid":"early","message":{"content":"same"}},
                         {"type":"assistant","uuid":"answer","message":{"content":"selected answer"}}]}
                        """).getAsJsonObject();
            }
        };
        List<String> deliveries = new ArrayList<>();
        HandlerContext context = new HandlerContext(null, bridge, null, null, new HandlerContext.JsCallback() {
            @Override public void callJavaScript(String name, String... args) {
                assertEquals("receiveHistoryDirectory", name);
                deliveries.add(args[0] + "|" + args[3]);
            }
            @Override public String escapeJs(String value) { return value; }
        });
        ClaudeSession session = new ClaudeSession(null, bridge, null, null);
        context.setSession(session);
        session.setProvider("claude");
        session.setSessionInfo("fixture", "/custom");
        session.getOrchestrator().loadFromServer().join();
        var directory = new HistoryTurnDirectory(context, new CodexHistoryPageIndex(), new AtomicLong());
        directory.read("""
                {"provider":"claude","sessionId":"fixture","requestId":"index"}
                """, false).join();
        assertTrue(deliveries.get(0).contains("early"));
        assertFalse(deliveries.get(0).contains("live"));
        directory.read("""
                {"provider":"claude","sessionId":"fixture","requestId":"seek","turn":3,"id":"early"}
                """, true).join();
        // The prompt's two tool round trips are read as one turn.
        assertEquals(List.of("/custom|5|2"), calls);
        assertTrue(deliveries.get(1).contains("selected answer"));
        assertEquals(1, session.getState().getMessages().size());
        assertEquals("live", session.getState().getMessages().get(0).raw.get("uuid").getAsString());
        directory.read("""
                {"provider":"claude","sessionId":"other","requestId":"stale","turn":3,"id":"early"}
                """, true).join();
        assertEquals(2, deliveries.size());
        assertEquals(1, calls.size());
    }

    @Test
    public void aDroppedReadAnswersTheSameConversationWithNull() {
        AtomicLong generation = new AtomicLong();
        ClaudeSDKBridge bridge = new ClaudeSDKBridge() {
            @Override
            public JsonObject getSessionMessagesPage(String id, String cwd, Integer before, int limit) {
                return JsonParser.parseString("""
                        {"success":true,"fromTurn":1,"toTurn":2,"totalTurns":2,"hasMore":true,
                         "directory":[{"turn":0,"id":"early","content":"same"}],
                         "messages":[{"type":"user","uuid":"live","message":{"content":"live"}}]}
                        """).getAsJsonObject();
            }

            @Override
            public JsonObject getSessionMessagesPage(String id, String cwd, Integer before, int limit, BooleanSupplier cancelled) {
                // A session transition fences the read while it is in flight.
                generation.incrementAndGet();
                return JsonParser.parseString("""
                        {"success":true,"fromTurn":0,"cursorReset":false,"messages":[
                         {"type":"user","uuid":"early","message":{"content":"same"}}]}
                        """).getAsJsonObject();
            }
        };
        List<String> deliveries = new ArrayList<>();
        HandlerContext context = new HandlerContext(null, bridge, null, null, new HandlerContext.JsCallback() {
            @Override public void callJavaScript(String name, String... args) {
                deliveries.add(args[0] + "|" + args[3]);
            }
            @Override public String escapeJs(String value) { return value; }
        });
        ClaudeSession session = new ClaudeSession(null, bridge, null, null);
        context.setSession(session);
        session.setProvider("claude");
        session.setSessionInfo("fixture", "/custom");
        session.getOrchestrator().loadFromServer().join();
        var directory = new HistoryTurnDirectory(context, new CodexHistoryPageIndex(), generation);
        directory.read("""
                {"provider":"claude","sessionId":"fixture","requestId":"fenced","turn":0,"id":"early"}
                """, true).join();
        directory.read("""
                {"provider":"codex","sessionId":"fixture","requestId":"provider"}
                """, false).join();
        directory.read("""
                {"provider":"claude","sessionId":"other","requestId":"elsewhere"}
                """, false).join();
        assertEquals(List.of("fenced|null", "provider|null"), deliveries);
    }

    @Test
    public void nativeScanPreservesOpaqueCursorsAndSkipsOverlapsWithoutCollapsingRepeatedText() throws Exception {
        CodexSDKBridge bridge = new CodexSDKBridge() {
            @Override
            public CompletableFuture<JsonObject> readCodexNative(String method, String channelId, String cwd,
                                                                  String threadId, JsonObject params) {
                assertTrue(params.get("promptsOnly").getAsBoolean());
                boolean first = params.get("cursor").getAsString().equals("page-one");
                JsonObject page = JsonParser.parseString("""
                        {"thread":{"id":"thread"},"readMode":"paged","messages":[
                         {"type":"user","raw":{"uuid":"%s","message":{"content":[{"type":"text","text":"same"}]}}},
                         {"type":"user","raw":{"uuid":"%s","message":{"content":[{"type":"text","text":"same"}]}}}]}
                        """.formatted(first ? "b" : "a", first ? "c" : "b")).getAsJsonObject();
                page.addProperty("partial", first);
                if (first) page.addProperty("cursor", "page-two");
                return CompletableFuture.completedFuture(page);
            }
        };
        var reader = new CodexNativeHistoryReader(bridge, "channel", "/workspace", "thread");
        var index = HistoryTurnDirectory.scanNative(reader, new JsonPrimitive("page-one"), () -> true);
        assertEquals(List.of("a", "b", "c"), index.prompts().stream().map(HistoryPrompt::id).toList());
        assertEquals("page-one", index.cursors().get("b").getAsString());
        assertEquals("page-two", index.cursors().get("a").getAsString());
        var rows = reader.readPrompts(new JsonPrimitive("page-one"), 30, () -> false).messages();
        JsonObject answer = JsonParser.parseString("{\"type\":\"assistant\",\"content\":\"answer\"}").getAsJsonObject();
        assertEquals(List.of(rows.get(0), answer),
                HistoryTurnDirectory.selectNativeTurn(List.of(rows.get(0), answer, rows.get(1)), "b"));
        assertThrows(IllegalStateException.class, () -> HistoryTurnDirectory.selectNativeTurn(rows, "a"));
        JsonObject correction = JsonParser.parseString("""
                {"type":"user","content":"correction","raw":{"uuid":"fix","steered":true,"steerId":"attempt"}}
                """).getAsJsonObject();
        JsonObject deferred = correction.deepCopy();
        deferred.addProperty("steerDeferred", true);
        deferred.getAsJsonObject("raw").addProperty("uuid", "next");
        var messages = List.of(rows.get(0), correction, answer, deferred);
        assertEquals(messages.subList(0, 3), HistoryTurnDirectory.selectNativeTurn(messages, "b"));
        assertEquals(List.of(deferred), HistoryTurnDirectory.selectNativeTurn(messages, "next"));
    }
}
