package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexNativeHistoryReader;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.HistoryPrompt;
import com.google.gson.JsonArray;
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

    @Test
    public void detailSeekFollowsSmallerPagesWithinTheIndexedRange() throws Exception {
        List<String> calls = new ArrayList<>();
        var start = JsonParser.parseString("{\"token\":\"opaque-start\"}");
        var middle = JsonParser.parseString("{\"token\":\"opaque-middle\"}");
        var end = JsonParser.parseString("{\"token\":\"next-range\"}");
        var mode = new java.util.concurrent.atomic.AtomicReference<>("found");
        CodexSDKBridge bridge = new CodexSDKBridge() {
            @Override
            public CompletableFuture<JsonObject> readCodexNative(String method, String channelId, String cwd,
                                                                  String threadId, JsonObject params) {
                var cursor = params.get("cursor");
                boolean prompts = params.has("promptsOnly");
                boolean first = cursor.equals(start);
                if (!prompts) {
                    assertTrue(first || cursor.equals(middle));
                    calls.add(cursor.getAsJsonObject().get("token").getAsString() + "/" + params.get("limit"));
                }
                String uuid = (prompts && first || !prompts && !first && mode.get().equals("found"))
                        ? "selected" : "other";
                var page = JsonParser.parseString("""
                        {"thread":{"id":"thread"},"readMode":"paged","messages":[
                         {"type":"user","raw":{"uuid":"%s","message":{"content":[{"type":"text","text":"same"}]}}}]}
                        """.formatted(uuid)).getAsJsonObject();
                page.addProperty("turnCount", prompts ? 30 : 15);
                page.addProperty("partial", !prompts || first);
                if (prompts && first) page.add("cursor", end);
                if (!prompts) {
                    page.add("cursor", switch (mode.get()) {
                        case "cycle" -> start;
                        case "boundary" -> end;
                        default -> middle;
                    });
                }
                return CompletableFuture.completedFuture(page);
            }
        };
        var reader = new CodexNativeHistoryReader(bridge, "channel", "/workspace", "thread");
        var index = HistoryTurnDirectory.scanNative(reader, start, () -> true);
        var rows = HistoryTurnDirectory.readNativeTurn(reader, index, "selected", () -> true);
        assertEquals("selected", rows.get(0).getAsJsonObject("raw").get("uuid").getAsString());
        assertEquals(List.of("opaque-start/30", "opaque-middle/15"), calls);
        for (String failure : List.of("cycle", "boundary", "missing")) {
            calls.clear();
            mode.set(failure);
            assertThrows(IllegalStateException.class,
                    () -> HistoryTurnDirectory.readNativeTurn(reader, index, "selected", () -> true));
            assertEquals(failure.equals("missing") ? 2 : 1, calls.size());
        }
        calls.clear();
        assertThrows(java.util.concurrent.CancellationException.class,
                () -> HistoryTurnDirectory.readNativeTurn(reader, index, "selected", () -> calls.isEmpty()));
        assertEquals(1, calls.size());
    }

    @Test
    public void sixtyLargeTurnsAdaptDetailPagesAcrossTheNativeIndex() throws Exception {
        List<String> calls = new ArrayList<>();
        String reply = "r".repeat(144 * 1024);
        CodexSDKBridge bridge = new CodexSDKBridge() {
            @Override
            public CompletableFuture<JsonObject> readCodexNative(String method, String channelId, String cwd,
                                                                  String threadId, JsonObject params) {
                boolean prompts = params.has("promptsOnly");
                String cursor = params.get("cursor").isJsonNull() ? "start" : params.get("cursor").getAsString();
                int limit = params.get("limit").getAsInt();
                calls.add((prompts ? "prompts:" : "detail:") + cursor + "/" + limit);
                JsonArray messages = new JsonArray();
                boolean partial;
                String next = null;
                int turnCount;
                if (prompts) {
                    int first = "c-new".equals(cursor) ? 30 : 0;
                    for (int i = first; i < first + 30; i++) {
                        messages.add(userRow(i));
                    }
                    turnCount = 30;
                    partial = "c-new".equals(cursor);
                    next = partial ? "c-old" : null;
                } else {
                    int first;
                    if ("c-new".equals(cursor)) {
                        first = 45;
                        next = "c-mid";
                    } else if ("c-mid".equals(cursor)) {
                        first = 30;
                        next = "c-old";
                    } else {
                        throw new AssertionError("unexpected detail cursor: " + cursor);
                    }
                    for (int i = first; i < first + 15; i++) {
                        messages.add(userRow(i));
                        messages.add(assistantRow(i, reply));
                    }
                    turnCount = 15;
                    partial = true;
                }
                JsonObject page = new JsonObject();
                JsonObject thread = new JsonObject();
                thread.addProperty("id", "thread");
                page.add("thread", thread);
                page.addProperty("readMode", "paged");
                page.add("messages", messages);
                page.addProperty("partial", partial);
                page.addProperty("turnCount", turnCount);
                if (next != null) page.addProperty("cursor", next);
                return CompletableFuture.completedFuture(page);
            }
        };
        var reader = new CodexNativeHistoryReader(bridge, "channel", "/workspace", "thread");
        var index = HistoryTurnDirectory.scanNative(reader, new JsonPrimitive("c-new"), () -> true);
        assertEquals(60, index.prompts().size());
        assertEquals("turn-0", index.prompts().get(0).id());
        assertEquals("turn-59", index.prompts().get(59).id());
        assertEquals("c-new", index.cursors().get("turn-35").getAsString());
        assertEquals("c-old", index.cursors().get("turn-10").getAsString());
        assertEquals(List.of("prompts:c-new/30", "prompts:c-old/30"), calls);
        calls.clear();
        var rows = HistoryTurnDirectory.readNativeTurn(reader, index, "turn-35", () -> true);
        assertEquals(2, rows.size());
        assertEquals("turn-35", rows.get(0).getAsJsonObject("raw").get("uuid").getAsString());
        assertEquals("reply-35", rows.get(1).getAsJsonObject("raw").get("uuid").getAsString());
        assertEquals(reply.length(), rows.get(1).getAsJsonObject("raw").getAsJsonObject("message")
                .getAsJsonArray("content").get(0).getAsJsonObject().get("text").getAsString().length());
        assertEquals(List.of("detail:c-new/30", "detail:c-mid/15"), calls);
    }

    private static JsonObject userRow(int turn) {
        JsonObject row = new JsonObject();
        row.addProperty("type", "user");
        JsonObject raw = new JsonObject();
        raw.addProperty("uuid", "turn-" + turn);
        raw.add("message", message("prompt " + turn));
        row.add("raw", raw);
        return row;
    }

    private static JsonObject assistantRow(int turn, String reply) {
        JsonObject row = new JsonObject();
        row.addProperty("type", "assistant");
        JsonObject raw = new JsonObject();
        raw.addProperty("uuid", "reply-" + turn);
        raw.add("message", message(reply));
        row.add("raw", raw);
        return row;
    }

    private static JsonObject message(String text) {
        JsonObject message = new JsonObject();
        JsonArray content = new JsonArray();
        JsonObject block = new JsonObject();
        block.addProperty("type", "text");
        block.addProperty("text", text);
        content.add(block);
        message.add("content", content);
        return message;
    }
}
