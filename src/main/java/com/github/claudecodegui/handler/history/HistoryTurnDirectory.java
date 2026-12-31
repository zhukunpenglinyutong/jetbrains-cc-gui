package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.codex.CodexHistoryReader;
import com.github.claudecodegui.provider.codex.CodexNativeHistoryReader;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.HistoryPrompt;
import com.github.claudecodegui.session.MessageParser;
import com.github.claudecodegui.util.JsUtils;
import com.github.claudecodegui.util.MessageJsonConverter;
import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;

import static com.github.claudecodegui.handler.history.HistoryMessageInjector.getStringProperty;
import static com.github.claudecodegui.handler.history.HistoryMessageInjector.isHumanUserMessage;

/** Read-only seeks. Neither the live session nor its contiguous paging cursor moves. */
final class HistoryTurnDirectory {
    private static final Logger LOG = Logger.getInstance(HistoryTurnDirectory.class);
    private static final Gson GSON = new Gson();
    private static final int PAGE_SIZE = HistoryMessageInjector.HISTORY_USER_TURN_LIMIT;
    private final HandlerContext context;
    private final CodexHistoryPageIndex pages;
    private final AtomicLong generation;
    private volatile CodexSource codex;
    private volatile String latestIndexRequest;
    private volatile String latestTurnRequest;

    private record CodexSource(String sessionId, List<HistoryPrompt> prompts, JsonElement firstCursor) { }
    record NativeIndex(List<HistoryPrompt> prompts, Map<String, JsonElement> cursors,
                       Map<JsonElement, Integer> pageSizes) { }
    private volatile NativeIndex nativeIndex;

    HistoryTurnDirectory(HandlerContext context, CodexHistoryPageIndex pages, AtomicLong generation) {
        this.context = context;
        this.pages = pages;
        this.generation = generation;
    }

    void clear() {
        codex = null;
        nativeIndex = null;
        latestIndexRequest = null;
        latestTurnRequest = null;
    }

    void bindCodex(String sessionId, HistoryMessageInjector.CodexHistoryPage page) {
        clear();
        codex = new CodexSource(sessionId, page.directory, page.partial ? page.cursor : null);
    }

    static HistoryPrompt codexPrompt(JsonObject message, int turn) {
        String id = getStringProperty(message.getAsJsonObject("raw"), "uuid");
        return new HistoryPrompt(turn, id, Objects.toString(getStringProperty(message, "content"), ""));
    }

    CompletableFuture<Void> read(String content, boolean turn) {
        JsonObject request = GSON.fromJson(content, JsonObject.class);
        String requestId = getStringProperty(request, "requestId");
        String provider = getStringProperty(request, "provider");
        String sessionId = getStringProperty(request, "sessionId");
        ClaudeSession session = context.getSession();
        if (requestId == null || !requestId.matches("[a-zA-Z0-9_-]{1,100}") || session == null
                || sessionId == null || !sessionId.equals(session.getSessionId())) {
            return CompletableFuture.completedFuture(null);
        }
        if (!("claude".equals(provider) || "codex".equals(provider)) || !provider.equals(session.getProvider())) {
            send(requestId, "null");
            return CompletableFuture.completedFuture(null);
        }
        long owner = generation.get();
        var binding = session.getState().getExecutionState();
        String cwd = session.getCwd();
        if (turn) {
            latestTurnRequest = requestId;
        } else {
            latestIndexRequest = requestId;
        }
        BooleanSupplier active = () -> owner == generation.get() && session == context.getSession()
                && binding == session.getState().getExecutionState() && provider.equals(session.getProvider())
                && sessionId.equals(session.getSessionId()) && Objects.equals(cwd, session.getCwd())
                && requestId.equals(turn ? latestTurnRequest : latestIndexRequest);
        // A dropped read still answers the conversation that asked, so its trigger stops waiting.
        Runnable decline = () -> {
            if (session == context.getSession() && sessionId.equals(session.getSessionId())) {
                send(requestId, "null");
            }
        };
        return CompletableFuture.runAsync(() -> {
            try {
                if (!active.getAsBoolean()) {
                    decline.run();
                    return;
                }
                String payload = "claude".equals(provider)
                        ? readClaude(session, sessionId, cwd, turn ? request : null, active)
                        : readCodex(session, sessionId, turn ? request : null, active);
                if (active.getAsBoolean()) {
                    send(requestId, payload);
                } else {
                    decline.run();
                }
            } catch (Exception e) {
                if (active.getAsBoolean()) {
                    LOG.warn("Could not read conversation directory", e);
                }
                decline.run();
            }
        });
    }

    private void send(String requestId, String payload) {
        List<String> chunks = HistoryPayloadSplitter.splitHistoryPayload(payload);
        for (int i = 0; i < chunks.size(); i++) {
            context.callJavaScript("receiveHistoryDirectory", requestId, String.valueOf(i),
                    String.valueOf(chunks.size()), JsUtils.escapeJs(chunks.get(i)));
        }
    }

    private static HistoryPrompt target(List<HistoryPrompt> prompts, JsonObject request) {
        int turn = request.get("turn").getAsInt();
        String id = getStringProperty(request, "id");
        return prompts.stream().filter(p -> p.turn() == turn && p.id() != null && p.id().equals(id))
                .findFirst().orElseThrow(() -> new IllegalStateException("History prompt changed"));
    }

    private String readClaude(ClaudeSession session, String sessionId, String cwd, JsonObject request, BooleanSupplier active) {
        List<HistoryPrompt> prompts = session.getOrchestrator().earlierClaudePrompts(sessionId, cwd);
        if (request == null) {
            return GSON.toJson(prompts);
        }
        HistoryPrompt prompt = target(prompts, request);
        // shortcut: a seek reads every round trip of the prompt, even hundreds; page the preview if that is slow.
        JsonObject page = context.getClaudeSDKBridge().getSessionMessagesPage(sessionId, cwd,
                prompt.turn() + prompt.span(), prompt.span(), () -> !active.getAsBoolean());
        if (page == null || page.get("fromTurn").getAsInt() != prompt.turn() || page.get("cursorReset").getAsBoolean()) {
            throw new IllegalStateException("Claude history changed");
        }
        MessageParser parser = new MessageParser();
        List<ClaudeSession.Message> messages = new ArrayList<>();
        for (JsonElement row : page.getAsJsonArray("messages")) {
            ClaudeSession.Message parsed = parser.parseServerMessage(row.getAsJsonObject());
            if (parsed != null) {
                messages.add(parsed);
            }
        }
        if (messages.stream().noneMatch(m -> m.type == ClaudeSession.Message.Type.USER
                && prompt.id().equals(getStringProperty(m.raw, "uuid")))) {
            throw new IllegalStateException("Claude prompt changed");
        }
        return MessageJsonConverter.convertMessagesToJson(messages);
    }

    private String readCodex(ClaudeSession session, String sessionId, JsonObject request, BooleanSupplier active) throws Exception {
        CodexSource source = codex;
        if (source == null || !sessionId.equals(source.sessionId())) {
            throw new IllegalStateException("Stale Codex directory");
        }
        if (source.firstCursor() == null) {
            if (request == null) {
                return GSON.toJson(source.prompts());
            }
            HistoryPrompt prompt = target(source.prompts(), request);
            var page = pages.read(new CodexHistoryReader(), sessionId, prompt.turn() + 1, 1, active);
            if (page.cursorReset || page.messages.isEmpty() || !prompt.equals(codexPrompt(page.messages.get(0), prompt.turn()))) {
                throw new IllegalStateException("Codex prompt changed");
            }
            return GSON.toJson(page.messages);
        }

        // The native provider owns opaque cursors. Use a separate reader so
        // looking up a question cannot advance the normal paging operation.
        CodexNativeHistoryReader reader = new CodexNativeHistoryReader(context.getCodexSDKBridge(),
                session.getChannelId(), context.resolveEffectiveWorkingDirectory(), sessionId);
        NativeIndex index = nativeIndex;
        if (index == null) {
            index = scanNative(reader, source.firstCursor(), active);
            synchronized (generation) {
                if (source == codex && active.getAsBoolean()) {
                    nativeIndex = index;
                }
            }
        }
        if (request == null) {
            return GSON.toJson(index.prompts());
        }
        HistoryPrompt prompt = target(index.prompts(), request);
        return GSON.toJson(readNativeTurn(reader, index, prompt.id(), active));
    }

    // Detail pages may be smaller than prompt pages after the daemon applies its byte limit.
    // Count native turns, not projected rows, and never seek into another indexed range.
    static List<JsonObject> readNativeTurn(CodexNativeHistoryReader reader, NativeIndex index,
                                           String id, BooleanSupplier active) throws Exception {
        JsonElement cursor = index.cursors().get(id);
        if (cursor == null) throw new IllegalStateException("Native prompt changed");
        Integer pageSize = index.pageSizes().get(cursor);
        if (pageSize == null || pageSize <= 0) throw new IllegalStateException("Invalid native cursor");
        int remaining = pageSize;
        Set<JsonElement> seen = new HashSet<>();
        while (remaining > 0) {
            if (cursor == null || cursor.isJsonNull() || !seen.add(cursor)) {
                throw new IllegalStateException("Invalid native cursor");
            }
            var page = reader.readPage(cursor, Math.min(PAGE_SIZE, remaining), () -> !active.getAsBoolean());
            if (page.messages().stream().anyMatch(row -> isHumanUserMessage(row)
                    && id.equals(getStringProperty(row.getAsJsonObject("raw"), "uuid")))) {
                return selectNativeTurn(page.messages(), id);
            }
            if (!page.partial() || page.turnCount() <= 0) break;
            remaining -= page.turnCount();
            cursor = page.cursor();
            if (cursor != null && index.pageSizes().containsKey(cursor)) break;
        }
        throw new IllegalStateException("Native prompt changed");
    }

    static NativeIndex scanNative(CodexNativeHistoryReader reader, JsonElement cursor, BooleanSupplier active) throws Exception {
        Set<JsonElement> seen = new HashSet<>();
        Map<String, JsonElement> cursors = new HashMap<>();
        Map<JsonElement, Integer> pageSizes = new HashMap<>();
        ArrayDeque<HistoryPrompt> prompts = new ArrayDeque<>();
        while (true) {
            if (cursor == null || cursor.isJsonNull() || !seen.add(cursor)) {
                throw new IllegalStateException("Invalid native cursor");
            }
            var page = reader.readPrompts(cursor, PAGE_SIZE, () -> !active.getAsBoolean());
            pageSizes.put(cursor, page.turnCount() < 0 ? PAGE_SIZE : page.turnCount());
            for (int i = page.messages().size() - 1; i >= 0; i--) {
                JsonObject row = page.messages().get(i);
                if (!isHumanUserMessage(row)) {
                    continue;
                }
                HistoryPrompt prompt = codexPrompt(row, prompts.size());
                if (prompt.id() != null && cursors.putIfAbsent(prompt.id(), cursor) == null) {
                    prompts.addFirst(prompt);
                }
            }
            if (!page.partial()) {
                return new NativeIndex(List.copyOf(prompts), Map.copyOf(cursors), Map.copyOf(pageSizes));
            }
            cursor = page.cursor();
        }
    }

    static List<JsonObject> selectNativeTurn(List<JsonObject> messages, String id) {
        int start = -1;
        for (int i = 0; i < messages.size(); i++) {
            JsonObject row = messages.get(i);
            if (!isHumanUserMessage(row)) {
                continue;
            }
            if (start >= 0) {
                return messages.subList(start, i);
            }
            if (id.equals(getStringProperty(row.getAsJsonObject("raw"), "uuid"))) {
                start = i;
            }
        }
        if (start < 0) {
            throw new IllegalStateException("Native prompt changed");
        }
        return messages.subList(start, messages.size());
    }
}
