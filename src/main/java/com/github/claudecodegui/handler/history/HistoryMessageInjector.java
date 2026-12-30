package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.CodexMessageConverter;
import com.github.claudecodegui.handler.UsagePushService;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.provider.ModelProviderHandler;
import com.github.claudecodegui.provider.codex.CodexHistoryReader;
import com.github.claudecodegui.provider.codex.CodexRollout;
import com.github.claudecodegui.provider.codex.CodexNativeHistoryReader;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.HistoryPrompt;
import com.github.claudecodegui.session.MessageParser;
import com.github.claudecodegui.session.SessionExecutionState;
import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.util.JsUtils;
import com.github.claudecodegui.util.WslPathUtil;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;
import java.util.function.BooleanSupplier;

/**
 * Service for loading session messages and injecting them into the frontend.
 * Handles both Claude and Codex session loading.
 */
public class HistoryMessageInjector {

    private static final Logger LOG = Logger.getInstance(HistoryMessageInjector.class);
    static final int HISTORY_USER_TURN_LIMIT = 30;
    private static final String CODEX_RECORD_KIND = "_codexRecordKind";
    private static final String EVENT_USER_RECORD = "event_user";
    private static final String RESPONSE_USER_RECORD = "response_user";
    private static final String DUAL_USER_RECORD = "dual_user";

    private final HandlerContext context;
    private final AtomicLong sessionLoadGeneration = new AtomicLong();
    // Guarded by sessionLoadGeneration. Pagination does not replace the current conversation.
    private long codexTransitionGeneration;
    private final CodexHistoryPageIndex codexPageIndex = new CodexHistoryPageIndex();
    private final HistoryTurnDirectory directory;
    private volatile CodexNativeHistoryReader nativeHistoryReader;
    private volatile JsonElement nativeHistoryCursor;
    // A lost WebView batch leaves the UI on the previous cursor. Keep only its
    // immutable display page, independent of the mutable merged session rows.
    private record NativeDelivery(SessionExecutionState binding, String sessionId, CodexHistoryPage page) { }
    private NativeDelivery lastNativeDelivery;
    /** Session history commits when the current page cursor was issued; a later full reload spends it. */
    private volatile long codexPageCommitBaseline;

    HistoryMessageInjector(HandlerContext context) {
        this.context = context;
        this.directory = new HistoryTurnDirectory(context, codexPageIndex, sessionLoadGeneration);
        if (context != null && context.getProject() != null) {
            com.intellij.openapi.util.Disposer.register(context.getProject(), this::invalidateCodexHistory);
        }
    }

    long invalidateCodexHistory() {
        long generation;
        synchronized (sessionLoadGeneration) {
            finishCodexTransition();
            clearNativeCursor();
            generation = sessionLoadGeneration.incrementAndGet();
        }
        try {
            codexPageIndex.close();
        } catch (IOException exception) {
            LOG.warn("[HistoryHandler] Failed to clear Codex page index", exception);
        }
        return generation;
    }

    /** Fence in-flight loads without discarding the reader the current session still pages with. */
    void fencePendingCodexLoads() {
        synchronized (sessionLoadGeneration) {
            finishCodexTransition();
            sessionLoadGeneration.incrementAndGet();
        }
    }

    private void finishCodexTransition() {
        if (codexTransitionGeneration != 0) {
            context.finishSessionTransition(codexTransitionGeneration);
            codexTransitionGeneration = 0;
        }
    }

    /**
     * A full-thread reload replaced the paged view, so no earlier page is left to fetch.
     * The generation stays put: bumping it would orphan a session switch that is still loading.
     * A page already in flight is refused by {@link #commitEarlierCodexPage}.
     */
    void retireCodexPageCursor(String sessionId) {
        synchronized (sessionLoadGeneration) {
            clearNativeCursor();
        }
        this.context.callJavaScript("codexHistoryFullyLoaded", this.context.escapeJs(sessionId));
    }

    void readDirectory(String content, boolean turn) {
        directory.read(content, turn);
    }

    private void clearNativeCursor() {
        this.directory.clear();
        this.nativeHistoryReader = null;
        this.nativeHistoryCursor = null;
        this.lastNativeDelivery = null;
    }

    void publishIfCurrent(long generation, Runnable publication) {
        synchronized (sessionLoadGeneration) {
            if (generation == sessionLoadGeneration.get()) {
                publication.run();
            }
        }
    }

    /** Codex rebinds the current session in place, so no session swap retires a pending restore for it. */
    private volatile Runnable codexSessionSelectionListener = () -> {
    };

    void setCodexSessionSelectionListener(Runnable listener) {
        this.codexSessionSelectionListener = listener != null ? listener : () -> {
        };
    }

    /**
     * Load a history session.
     */
    void handleLoadSession(String sessionId, String currentProvider, HistoryHandler.SessionLoadCallback sessionLoadCallback) {
        String provider = currentProvider;
        String resolvedSessionId = sessionId;
        String model = null;
        String transitionToken = null;

        try {
            JsonObject payload = new Gson().fromJson(sessionId, JsonObject.class);
            if (payload != null) {
                if (payload.has("transitionToken") && payload.get("transitionToken").isJsonPrimitive()) {
                    transitionToken = payload.get("transitionToken").getAsString();
                }
                if (payload.has("sessionId") && !payload.get("sessionId").isJsonNull()) {
                    resolvedSessionId = payload.get("sessionId").getAsString();
                }
                if (payload.has("provider") && !payload.get("provider").isJsonNull()) {
                    provider = payload.get("provider").getAsString();
                }
                if (payload.has("model") && !payload.get("model").isJsonNull()) {
                    String m = payload.get("model").getAsString();
                    if (m != null && !m.trim().isEmpty()) {
                        model = m.trim();
                    }
                }
            }
        } catch (Exception ignored) {
            // Backward compatible: legacy payload is the raw sessionId string.
        }

        // Refresh the active thread without retiring its running writer.
        ClaudeSession currentSession = context.getSession();
        boolean codexSoftReloadSelection = "codex".equals(provider)
                && transitionToken == null && sessionLoadCallback != null
                && currentSession != null && "codex".equals(currentSession.getProvider())
                && resolvedSessionId != null && resolvedSessionId.equals(currentSession.getSessionId());
        // A soft reload keeps the page reader and lets an earlier-page load already in flight land;
        // fencing it would drop both its result and its error and leave that spinner running.
        if (!codexSoftReloadSelection) {
            this.invalidateCodexHistory();
            if ("codex".equals(provider)) {
                this.codexSessionSelectionListener.run();
            }
        }

        String rawPath = context.resolveEffectiveWorkingDirectory();
        String nodePath = NodeDetector.getInstance().getCachedNodePath();
        String projectPath = NodeDetector.isWslPath(nodePath) ? NodeDetector.convertToWslPath(rawPath) : rawPath;
        if (projectPath == null) {
            LOG.warn("[HistoryHandler] Project base path is null");
            if (transitionToken == null) {
                notifyHistoryLoadComplete();
            } else {
                context.callJavaScript("sessionTransitionFailed", "Project base path is unavailable", context.escapeJs(transitionToken));
            }
            return;
        }
        LOG.info("[HistoryHandler] Loading history session: " + resolvedSessionId
                + " from project: " + projectPath + ", provider: " + provider
                + (model != null ? ", model: " + model : ""));

        if ("codex".equals(provider)) {
            if (codexSoftReloadSelection) {
                LOG.info("[HistoryHandler] Codex same-session resume, soft-reloading transcript: " + resolvedSessionId);
                sessionLoadCallback.onLoadSession(resolvedSessionId, projectPath, provider, model, null);
                return;
            }
            // Codex session: read session info and restore session state
            if (transitionToken == null) {
                loadCodexSession(resolvedSessionId, model);
            } else {
                loadCodexSession(resolvedSessionId, model, transitionToken);
            }
        } else {
            // Claude / CLI providers: use existing callback mechanism
            if (sessionLoadCallback != null) {
                sessionLoadCallback.onLoadSession(resolvedSessionId, projectPath, provider, model, transitionToken);
            } else {
                LOG.warn("[HistoryHandler] WARNING: No session load callback set");
                if (transitionToken == null) {
                    notifyHistoryLoadComplete();
                } else {
                    context.callJavaScript("sessionTransitionFailed", "Session loader is unavailable", context.escapeJs(transitionToken));
                }
            }
        }
    }

    /**
     * Load a Codex session.
     * Reads session messages directly and injects them into the frontend, while restoring session state.
     */
    void loadCodexSession(String sessionId) {
        loadCodexSession(sessionId, null);
    }

    void loadCodexSession(String sessionId, String model) {
        loadCodexSession(sessionId, model, null);
    }

    void loadCodexSession(String sessionId, String model, String requestedTransitionToken) {
        long generation = invalidateCodexHistory();
        String transitionToken = requestedTransitionToken == null || requestedTransitionToken.isBlank()
                ? "backend:" + UUID.randomUUID() : requestedTransitionToken;
        ClaudeSession activeSession = this.context.getSession();
        submitCodexTransition(generation, sessionId, transitionToken, () -> {
            LOG.info("[HistoryHandler] ========== 开始加载 Codex 会话 ==========");
            LOG.info("[HistoryHandler] SessionId: " + sessionId);

            try {
                if (!quiesceForCodexHistory(generation, activeSession, sessionId)
                        .get(30, java.util.concurrent.TimeUnit.SECONDS)) {
                    publishIfCurrent(generation, this::finishCodexTransition);
                    return;
                }
                CodexHistoryReader codexReader = new CodexHistoryReader();
                CodexHistoryPage page = this.readInitialCodexHistory(codexReader, sessionId, generation);
                String threadIdToUse = page.threadId != null ? page.threadId : sessionId;
                CodexPageTransfer transfer = prepareCodexPage(threadIdToUse, page, transitionToken);
                publishIfCurrent(generation, () -> {
                    String cwd = page.cwd;

                    // Acceptance precedes restored identity, just as it does for Claude.
                    // Both carry the request token so queued callbacks from a superseded
                    // load cannot commit a later frontend selection.
                    context.executeJavaScriptQueued("if (window.clearMessages) { window.clearMessages(undefined, "
                            + new Gson().toJson(transitionToken) + "); }");
                    context.getSession().setProvider("codex");
                    context.getSession().setSessionInfo(threadIdToUse, cwd, transitionToken);
                    this.directory.bindCodex(threadIdToUse, page);
                    this.nativeHistoryReader = page.nativeReader;
                    this.nativeHistoryCursor = page.cursor;
                    this.codexPageCommitBaseline = context.getSession().getCommittedHistoryLoadCount();
                    if (model != null && !model.isBlank()) {
                        context.getSession().setModel(model.trim());
                    }
                    restoreCodexFrontendMessagesToSessionState(context.getSession().getState(), page.messages);
                    pushRestoredCodexUsage();
                    LOG.info("[HistoryHandler] 恢复 Codex 会话状态: threadId=" + threadIdToUse + " (from sessionId=" + sessionId + "), cwd=" + cwd);

                    beginCodexPage(transfer);
                    sendCodexPage(transfer, page);

                    finishCodexTransition();
                    notifyHistoryLoadComplete(generation, transitionToken);
                });

                LOG.info("[HistoryHandler] ========== Codex 会话加载完成 ==========");

            } catch (Exception | LinkageError e) {
                publishIfCurrent(generation, this::finishCodexTransition);
                if (generation != sessionLoadGeneration.get()) {
                    LOG.info("[HistoryHandler] Ignoring stale Codex session load failure: " + sessionId);
                    return;
                }
                LOG.warn("[HistoryHandler] 加载 Codex 会话失败: " + e.getMessage(), e);

                ApplicationManager.getApplication().invokeLater(() -> publishIfCurrent(generation, () -> {
                    String errorMsg = context.escapeJs(e.getMessage() != null ? e.getMessage() : "未知错误");
                    context.callJavaScript("sessionTransitionFailed", "Failed to load session: " + errorMsg,
                            context.escapeJs(transitionToken));
                }));
            }
        });
    }

    private void submitCodexTransition(long generation, String sessionId, String transitionToken, Runnable load) {
        synchronized (sessionLoadGeneration) {
            if (generation != sessionLoadGeneration.get()) {
                return;
            }
            codexTransitionGeneration = context.beginSessionTransition();
            try {
                context.callJavaScript("sessionTransitionStarted", context.escapeJs(sessionId), "", context.escapeJs(transitionToken));
                CompletableFuture.runAsync(load, CodexSDKBridge.codexControlExecutor());
            } catch (RuntimeException | LinkageError error) {
                finishCodexTransition();
                throw error;
            }
        }
    }

    /** A queued load must never stop the session installed by a newer selection. */
    CompletableFuture<Boolean> quiesceForCodexHistory(long generation, ClaudeSession activeSession, String targetSessionId) {
        synchronized (sessionLoadGeneration) {
            if (generation != sessionLoadGeneration.get() || activeSession != context.getSession()) {
                return CompletableFuture.completedFuture(false);
            }
            if (activeSession == null) {
                return CompletableFuture.completedFuture(true);
            }
            if (!"codex".equals(activeSession.getProvider())) {
                return activeSession.interrupt().thenApply(ignored -> true);
            }
            String oldThread = activeSession.getSessionId();
            if (!java.util.Objects.equals(oldThread, targetSessionId)
                    && (oldThread != null || activeSession.isBusy() || activeSession.getState().getExecutionState().hasLiveTurn())
                    && context.getCodexSDKBridge() != null) {
                return context.getCodexSDKBridge().releaseCodexThread(activeSession.getChannelId(),
                        activeSession.getCwd(), oldThread).thenApply(release -> {
                    if (release.has("error")) {
                        throw new IllegalStateException(release.get("error").getAsString());
                    }
                    return true;
                });
            }
            // A tokened replacement resets the page, so settle live work before restoring its snapshot.
            if (activeSession.isBusy() || activeSession.getState().getExecutionState().hasLiveTurn()) {
                return activeSession.interrupt().thenApply(ignored -> true);
            }
            return CompletableFuture.completedFuture(true);
        }
    }

    CodexHistoryPage readInitialCodexHistory(CodexHistoryReader legacyReader, String sessionId, long generation) throws Exception {
        // The session may be absent in exactly the scenario loadCodexSession
        // already anticipates; keep the reader usable without a channel id.
        ClaudeSession session = this.context.getSession();
        CodexNativeHistoryReader reader = new CodexNativeHistoryReader(this.context.getCodexSDKBridge(),
                session == null ? null : session.getChannelId(),
                this.context.resolveEffectiveWorkingDirectory(), sessionId);
        if (this.context.getCodexSDKBridge() == null) {
            return this.codexPageIndex.read(legacyReader, sessionId, null, HISTORY_USER_TURN_LIMIT,
                    () -> generation == this.sessionLoadGeneration.get());
        }
        CodexHistoryPage nativePage;
        try {
            nativePage = this.nativeHistoryPage(reader, reader.readPage(null, HISTORY_USER_TURN_LIMIT), null);
        } catch (Exception error) {
            if (!CodexNativeHistoryReader.permitsOfflineFallback(error.getMessage())) {
                throw error;
            }
            return this.codexPageIndex.read(legacyReader, sessionId, null, HISTORY_USER_TURN_LIMIT,
                    () -> generation == this.sessionLoadGeneration.get());
        }
        // Select a complete legacy transcript only when the native projection
        // omits stored tools, their resolved presentation or pre-compaction turns.
        CodexHistoryPage legacyPage;
        try {
            legacyPage = this.codexPageIndex.read(legacyReader, sessionId, null, HISTORY_USER_TURN_LIMIT,
                    () -> generation == this.sessionLoadGeneration.get());
        } catch (IOException unavailable) {
            return nativePage;
        }
        if (requiresLegacyProjection(nativePage, legacyPage)) {
            return legacyPage;
        }
        return nativePage;
    }

    static boolean requiresLegacyProjection(CodexHistoryPage nativePage, CodexHistoryPage legacyPage) {
        long nativeTools = CodexNativeHistoryReader.countBlocks(nativePage.messages, "tool_use");
        long legacyTools = CodexNativeHistoryReader.countBlocks(legacyPage.messages, "tool_use");
        long nativeUsers = nativePage.messages.stream().filter(HistoryMessageInjector::isHumanUserMessage).count();
        boolean missingThinking = CodexNativeHistoryReader.countBlocks(nativePage.messages, "thinking")
                < CodexNativeHistoryReader.countBlocks(legacyPage.messages, "thinking");
        boolean missingUsage = !CodexNativeHistoryReader.hasUsage(nativePage.messages) && CodexNativeHistoryReader.hasUsage(legacyPage.messages);
        boolean missingCompaction = CodexNativeHistoryReader.countCompactions(nativePage.messages)
                < CodexNativeHistoryReader.countCompactions(legacyPage.messages);
        boolean missingCompactionTime = CodexNativeHistoryReader.countTimedCompactions(nativePage.messages)
                < CodexNativeHistoryReader.countTimedCompactions(legacyPage.messages);
        return nativeTools < legacyTools || containsReplayedExec(nativePage, legacyPage)
                || missingThinking || missingUsage || missingCompaction || missingCompactionTime
                || (!nativePage.partial && legacyPage.totalTurns > nativeUsers);
    }

    private static boolean containsReplayedExec(CodexHistoryPage nativePage, CodexHistoryPage legacyPage) {
        Set<String> replayed = new HashSet<>();
        for (JsonObject message : legacyPage.messages) {
            JsonObject raw = message.has("raw") && message.get("raw").isJsonObject() ? message.getAsJsonObject("raw") : null;
            String callId = getStringProperty(raw, "codexReplayedCallId");
            if (callId != null) {
                replayed.add(callId);
            }
        }
        if (replayed.isEmpty()) {
            return false;
        }
        for (JsonObject message : nativePage.messages) {
            JsonObject raw = message.has("raw") && message.get("raw").isJsonObject() ? message.getAsJsonObject("raw") : null;
            if (raw == null) {
                continue;
            }
            JsonObject payload = raw.has("message") && raw.get("message").isJsonObject() ? raw.getAsJsonObject("message") : raw;
            if (!payload.has("content") || !payload.get("content").isJsonArray()) {
                continue;
            }
            for (JsonElement element : payload.getAsJsonArray("content")) {
                if (!element.isJsonObject()) {
                    continue;
                }
                JsonObject block = element.getAsJsonObject();
                String name = getStringProperty(block, "name");
                if ("tool_use".equals(getStringProperty(block, "type")) && ("exec".equals(name) || "functions.exec".equals(name))
                        && replayed.contains(getStringProperty(block, "id"))) {
                    return true;
                }
            }
        }
        return false;
    }

    private CodexHistoryPage nativeHistoryPage(CodexNativeHistoryReader reader, CodexNativeHistoryReader.Page nativePage,
                                               JsonElement requestedCursor) {
        CodexHistoryPage page = new CodexHistoryPage();
        page.messages = nativePage.messages();
        page.threadId = getStringProperty(nativePage.thread(), "id");
        page.cwd = getStringProperty(nativePage.thread(), "cwd");
        page.sessionTitle = getStringProperty(nativePage.thread(), "name");
        page.source = "native";
        page.nativeReader = reader;
        page.cursor = nativePage.cursor();
        page.requestCursor = requestedCursor;
        page.partial = nativePage.partial();
        return page;
    }

    /** A prepend can coexist with a turn. A cursor reset would replace that turn. */
    private record EarlierCodexRead(ClaudeSession session, SessionExecutionState binding, Object turnAtStart) {
        static EarlierCodexRead capture(ClaudeSession session) {
            SessionState state = session.getState();
            synchronized (state.getMessageStateLock()) {
                return new EarlierCodexRead(session, state.getExecutionState(), idleTurnOwner(state));
            }
        }

        private static Object idleTurnOwner(SessionState state) {
            return state.isBusy() || state.isLoading() || state.getExecutionState().hasLiveTurn()
                    ? null : state.getTurnOwner();
        }

        boolean stillBound(ClaudeSession current) {
            return session == current && "codex".equals(session.getProvider())
                    && binding == session.getState().getExecutionState();
        }

        boolean canReset() {
            return turnAtStart != null && turnAtStart == idleTurnOwner(session.getState());
        }
    }

    private enum PageCommit {
        APPLIED, STALE, RELOADED, RETRY
    }

    private PageCommit commitEarlierCodexPage(EarlierCodexRead read, String sessionId, CodexHistoryPage page,
                                              CodexPageTransfer transfer) {
        List<ClaudeSession.Message> earlier = new ArrayList<>();
        for (JsonObject message : page.messages) {
            ClaudeSession.Message parsed = toSessionMessage(message);
            if (parsed != null) {
                earlier.add(parsed);
            }
        }
        ClaudeSession session = read.session();
        SessionState state = session.getState();
        // A reload bumps the commit count under this lock, so it cannot slip between check and merge.
        synchronized (state.getMessageStateLock()) {
            if (!read.stillBound(context.getSession()) || (!sessionId.equals(state.getSessionId())
                    && (page.threadId == null || !page.threadId.equals(state.getSessionId())))) {
                return PageCommit.STALE;
            }
            if (session.getCommittedHistoryLoadCount() != this.codexPageCommitBaseline) {
                return PageCommit.RELOADED;
            }
            // Two simultaneous reads of the same cursor may finish out of order.
            if (page.nativeReader != null && (page.nativeReader != nativeHistoryReader
                    || !page.requestCursor.equals(nativeHistoryCursor))) {
                return PageCommit.STALE;
            }
            if (page.cursorReset && !read.canReset()) {
                return PageCommit.RETRY;
            }
            state.replaceMessages(page.cursorReset ? earlier
                    : com.github.claudecodegui.session.CodexHistoryMerger.merge(earlier, state.getMessages()));
            // Queue the WebView's sequence baseline before another turn can publish a snapshot.
            // Only the prepared start event belongs under the message lock.
            beginCodexPage(transfer);
        }
        return PageCommit.APPLIED;
    }

    /** Re-send a committed page under a fresh transfer ID without touching the live transcript. */
    private void retryNativeDelivery(EarlierCodexRead read, String sessionId, JsonElement cursor) {
        NativeDelivery last = lastNativeDelivery;
        if (!read.stillBound(context.getSession()) || !sessionId.equals(read.session().getSessionId())) {
            notifyReboundCodexPage(sessionId, null);
            return;
        }
        if (read.session().getCommittedHistoryLoadCount() != codexPageCommitBaseline) {
            retireCodexPageCursor(sessionId);
            return;
        }
        if (last == null || last.binding() != read.binding() || !sessionId.equals(last.sessionId())
                || last.page().nativeReader != nativeHistoryReader || !last.page().requestCursor.equals(cursor)) {
            notifyCodexHistoryPageError(sessionId, null, "Stale native Codex history cursor");
            return;
        }
        CodexPageTransfer transfer = prepareCodexPage(sessionId, last.page(), null);
        beginCodexPage(transfer);
        sendCodexPage(transfer, last.page());
        notifyCodexHistoryPageRenderComplete();
    }

    CodexHistoryPage readEarlierLegacyCodexPage(String sessionId, int beforeTurn, long generation) throws IOException {
        return this.codexPageIndex.read(new CodexHistoryReader(), sessionId, beforeTurn,
                HISTORY_USER_TURN_LIMIT, () -> generation == this.sessionLoadGeneration.get());
    }

    CompletableFuture<Void> loadEarlierCodexHistoryPage(String content) {
        long generation = sessionLoadGeneration.get();
        ClaudeSession session = context.getSession();
        if (session == null || !"codex".equals(session.getProvider())) {
            return CompletableFuture.completedFuture(null);
        }
        EarlierCodexRead read = EarlierCodexRead.capture(session);
        return CompletableFuture.runAsync(() -> {
            String sessionId = null;
            Integer beforeTurn = null;
            try {
                JsonObject request = new Gson().fromJson(content, JsonObject.class);
                if (request == null || !request.has("sessionId")
                        || (!request.has("beforeTurn") && !request.has("cursor"))) {
                    throw new IllegalArgumentException("Invalid Codex history page request");
                }
                sessionId = request.get("sessionId").getAsString();
                beforeTurn = request.has("beforeTurn") ? request.get("beforeTurn").getAsInt() : null;
                if (sessionId.isBlank() || sessionId.length() > 200 || (beforeTurn != null && beforeTurn < 0)) {
                    throw new IllegalArgumentException("Invalid Codex history page cursor");
                }

                String requestedSessionId = sessionId;
                CodexNativeHistoryReader nativeReader = this.nativeHistoryReader;
                JsonElement cursor = request.get("cursor");
                if (cursor != null && !cursor.isJsonNull() && !cursor.equals(this.nativeHistoryCursor)) {
                    publishIfCurrent(generation, () -> retryNativeDelivery(read, requestedSessionId, cursor));
                    return;
                }
                CodexHistoryPage page;
                if (nativeReader != null) {
                    if (cursor == null || cursor.isJsonNull()) {
                        throw new IllegalArgumentException("Stale native Codex history cursor");
                    }
                    page = this.nativeHistoryPage(nativeReader, nativeReader.readPage(cursor, HISTORY_USER_TURN_LIMIT), cursor);
                } else {
                    if (beforeTurn == null || request.has("cursor")) {
                        throw new IllegalArgumentException("Legacy Codex history requires its original turn cursor");
                    }
                    page = readEarlierLegacyCodexPage(sessionId, beforeTurn, generation);
                    if (page.cursorReset && request.has("sequenceAtRequest")) {
                        page.sequenceAtRequest = request.get("sequenceAtRequest").getAsLong();
                    }
                }
                Integer requestedBeforeTurn = beforeTurn;
                // Partition before the final idle-turn check, which must cover preparation too.
                CodexPageTransfer transfer = prepareCodexPage(requestedSessionId, page, null);
                publishIfCurrent(generation, () -> {
                    PageCommit commit = commitEarlierCodexPage(read, requestedSessionId, page, transfer);
                    if (commit == PageCommit.STALE) {
                        // A still-bound loser of two same-cursor reads: the winner already settled the page.
                        if (!read.stillBound(context.getSession())) {
                            notifyReboundCodexPage(requestedSessionId, requestedBeforeTurn);
                        }
                        return;
                    }
                    if (commit == PageCommit.RELOADED) {
                        this.retireCodexPageCursor(requestedSessionId);
                        return;
                    }
                    if (commit == PageCommit.RETRY) {
                        notifyCodexHistoryPageError(requestedSessionId, requestedBeforeTurn,
                                "Codex history changed during a turn. Retry after the turn finishes.");
                        return;
                    }
                    boolean replace = page.cursorReset;
                    if (replace) {
                        this.directory.bindCodex(requestedSessionId, page);
                        pushRestoredCodexUsage();
                    }
                    this.lastNativeDelivery = page.nativeReader == null ? null
                            : new NativeDelivery(read.binding(), requestedSessionId, page);
                    this.nativeHistoryCursor = page.cursor;
                    sendCodexPage(transfer, page);
                    notifyCodexHistoryPageRenderComplete();
                });
            } catch (Exception e) {
                if (generation != sessionLoadGeneration.get()) {
                    return;
                }
                LOG.error("[HistoryHandler] 加载更早 Codex 历史失败: " + e.getMessage(), e);
                String failedSessionId = sessionId;
                Integer failedBeforeTurn = beforeTurn;
                publishIfCurrent(generation, () -> {
                    if (read.stillBound(context.getSession())) {
                        notifyCodexHistoryPageError(failedSessionId, failedBeforeTurn, e.getMessage());
                    } else {
                        notifyReboundCodexPage(failedSessionId, failedBeforeTurn);
                    }
                });
            }
        }, CodexSDKBridge.codexControlExecutor());
    }

    private void notifyCodexHistoryPageRenderComplete() {
        context.callJavaScript("codexHistoryPageRenderComplete");
    }

    /**
     * Load an earlier page of Claude history and prepend to the current session.
     * Called when the user scrolls to the top of the message list.
     */
    void loadEarlierClaudeHistoryPage(String content) {
        CompletableFuture.runAsync(() -> {
            String sessionId = null;
            Integer beforeTurn = null;
            try {
                JsonObject request = new Gson().fromJson(content, JsonObject.class);
                if (request == null || !request.has("sessionId") || !request.has("beforeTurn")) {
                    throw new IllegalArgumentException("Invalid Claude history page request");
                }
                sessionId = request.get("sessionId").getAsString();
                beforeTurn = request.get("beforeTurn").getAsInt();
                if (sessionId.isBlank() || sessionId.length() > 200 || beforeTurn < 0) {
                    throw new IllegalArgumentException("Invalid Claude history page cursor");
                }

                // Delegate to the session orchestrator which handles the actual pagination
                ClaudeSession session = this.context.getSession();
                if (session != null && sessionId.equals(session.getSessionId())) {
                    // Paging must use the same custom working directory as the accepted transcript.
                    session.getOrchestrator().loadEarlierClaudeHistoryPage(sessionId, session.getCwd(), beforeTurn);
                } else {
                    LOG.warn("[HistoryHandler] Claude history page request for inactive session: " + sessionId);
                }
            } catch (Exception e) {
                LOG.error("[HistoryHandler] Failed to load earlier Claude history page: " + e.getMessage(), e);
                notifyClaudeHistoryPageError(sessionId, beforeTurn, e.getMessage());
            }
        });
    }

    private void notifyClaudeHistoryPageError(String sessionId, Integer beforeTurn, String errorMessage) {
        JsonObject error = new JsonObject();
        if (sessionId != null) {
            error.addProperty("sessionId", sessionId);
        }
        if (beforeTurn != null) {
            error.addProperty("beforeTurn", beforeTurn);
        }
        error.addProperty("message", errorMessage != null ? errorMessage : "Unknown error");
        context.callJavaScript("claudeHistoryPageError", context.escapeJs(new Gson().toJson(error)));
    }

    private void pushRestoredCodexUsage() {
        ClaudeSession session = context.getSession();
        if (session == null) {
            return;
        }
        String provider = session.getProvider();
        new UsagePushService(context).pushCurrentUsageIfAvailable(() -> ModelProviderHandler.resolveContextLimit(
                provider, session.getModel(), session.getCwd(), session.getState().getRuntimeSupplierId(provider)));
    }

    static CodexHistoryPage scanCodexHistoryPage(CodexHistoryReader reader,
                                                  String sessionId,
                                                  Integer beforeTurn,
                                                  int pageSize) throws IOException {
        if (pageSize <= 0) {
            throw new IllegalArgumentException("Codex history page size must be positive");
        }

        CodexTurnPageCollector turnCollector = new CodexTurnPageCollector(beforeTurn, pageSize);
        CodexHistoryPage page = new CodexHistoryPage();
        try (var accumulator = new CodexFrontendMessageAccumulator(turnCollector::accept,
                message -> { }, sessionId)) {
            page.rawRecordCount = reader.forEachSessionMessage(sessionId, rawMessage -> {
                extractSessionMeta(rawMessage, page);
                accumulator.accept(rawMessage);
            });
            accumulator.finish();
        }
        turnCollector.finish(page);

        LOG.info("[HistoryHandler] Scanned Codex history records=" + page.rawRecordCount
                + ", totalUserTurns=" + page.totalTurns
                + ", page=[" + page.fromTurn + ", " + page.toTurn + ")"
                + ", messages=" + page.messages.size()
                + ", cursorReset=" + page.cursorReset);
        return page;
    }

    static CodexHistoryPage paginateCodexMessages(JsonArray messages,
                                                   Integer beforeTurn,
                                                   int pageSize) {
        CodexTurnPageCollector turnCollector = new CodexTurnPageCollector(beforeTurn, pageSize);
        CodexHistoryPage page = new CodexHistoryPage();
        try (var accumulator = new CodexFrontendMessageAccumulator(turnCollector::accept,
                message -> { })) {
            page.rawRecordCount = messages.size();
            for (JsonElement element : messages) {
                JsonObject rawMessage = element.getAsJsonObject();
                extractSessionMeta(rawMessage, page);
                accumulator.accept(rawMessage);
            }
            accumulator.finish();
        }
        turnCollector.finish(page);
        return page;
    }

    static CodexHistoryPage scanCodexHistoryPageUncached(CodexHistoryReader reader, String sessionId,
                                                        Integer beforeTurn, int pageSize,
                                                        BooleanSupplier active) throws IOException {
        return scanCodexHistoryPageUncached(reader, sessionId, beforeTurn, pageSize, active,
                reader.resolveSessionFile(sessionId, () -> !active.getAsBoolean()));
    }

    static CodexHistoryPage scanCodexHistoryPageUncached(CodexHistoryReader reader, String sessionId,
                                                        Integer beforeTurn, int pageSize,
                                                        BooleanSupplier active, Path file) throws IOException {
        CodexTurnPageCollector collector = new CodexTurnPageCollector(beforeTurn, pageSize);
        CodexHistoryPage page = new CodexHistoryPage();
        try (var accumulator = new CodexFrontendMessageAccumulator(collector::accept,
                message -> { }, sessionId)) {
            long size = Files.size(file);
            Consumer<JsonObject> collect = raw -> {
                extractSessionMeta(raw, page);
                accumulator.accept(raw);
            };
            page.rawRecordCount = CodexRollout.compressed(file)
                    ? reader.streamRollout(sessionId, file, () -> !active.getAsBoolean(), collect)
                    : reader.forEachSessionMessage(sessionId, file, 0, size, active, collect);
            page.sourceBytesRead = size;
            accumulator.finish();
        }
        collector.finish(page);
        return page;
    }

    static void extractSessionMeta(JsonObject rawMessage, CodexHistoryPage page) {
        if (!"session_meta".equals(getStringProperty(rawMessage, "type"))
                || !rawMessage.has("payload") || !rawMessage.get("payload").isJsonObject()) {
            return;
        }
        JsonObject payload = rawMessage.getAsJsonObject("payload");
        if (page.cwd == null) {
            page.cwd = getStringProperty(payload, "cwd");
        }
        if (page.threadId == null) {
            page.threadId = getStringProperty(payload, "id");
        }
    }

    static final class CodexHistoryPage {
        List<JsonObject> messages = new ArrayList<>();
        List<HistoryPrompt> directory = List.of();
        int fromTurn;
        int toTurn;
        int totalTurns;
        int rawRecordCount;
        long sourceBytesRead;
        boolean cursorReset;
        Long sequenceAtRequest;
        String threadId;
        String cwd;
        String sessionTitle;
        String source = "legacy";
        JsonElement cursor;
        JsonElement requestCursor;
        boolean partial;
        CodexNativeHistoryReader nativeReader;
    }

    private static final class IndexedTurn {
        private final int index;
        private final List<JsonObject> messages;

        private IndexedTurn(int index, List<JsonObject> messages) {
            this.index = index;
            this.messages = messages;
        }
    }

    private static final class CodexTurnPageCollector {
        private final Integer requestedBeforeTurn;
        private final int pageSize;
        private final int requestedFromTurn;
        private final Deque<IndexedTurn> recentTurns;
        private final List<JsonObject> selectedMessages = new ArrayList<>();
        private List<JsonObject> currentTurn;
        private int currentTurnIndex = -1;
        private int totalTurns;
        private final List<HistoryPrompt> prompts = new ArrayList<>();

        private CodexTurnPageCollector(Integer requestedBeforeTurn, int pageSize) {
            this.requestedBeforeTurn = requestedBeforeTurn;
            this.pageSize = pageSize;
            this.requestedFromTurn = requestedBeforeTurn == null
                    ? -1 : Math.max(0, requestedBeforeTurn - pageSize);
            this.recentTurns = new ArrayDeque<>(pageSize);
        }

        private void accept(JsonObject message) {
            if (isHumanUserMessage(message)) {
                finishCurrentTurn();
                currentTurnIndex = totalTurns++;
                if (requestedBeforeTurn == null || currentTurnIndex < requestedBeforeTurn) {
                    prompts.add(HistoryTurnDirectory.codexPrompt(message, currentTurnIndex));
                }
                currentTurn = new ArrayList<>();
            }
            if (currentTurn != null) {
                currentTurn.add(message);
            }
        }

        private void finish(CodexHistoryPage page) {
            finishCurrentTurn();
            page.totalTurns = totalTurns;

            if (requestedBeforeTurn == null) {
                copyRecentTurns(page);
                return;
            }

            if (requestedBeforeTurn > totalTurns) {
                page.cursorReset = true;
                copyRecentTurns(page);
                return;
            }

            page.fromTurn = requestedFromTurn;
            page.toTurn = requestedBeforeTurn;
            page.messages = new ArrayList<>(selectedMessages);
        }

        private void finishCurrentTurn() {
            if (currentTurn == null) {
                return;
            }

            IndexedTurn completed = new IndexedTurn(currentTurnIndex, currentTurn);
            recentTurns.addLast(completed);
            if (recentTurns.size() > pageSize) {
                recentTurns.removeFirst();
            }
            if (requestedBeforeTurn != null
                    && currentTurnIndex >= requestedFromTurn
                    && currentTurnIndex < requestedBeforeTurn) {
                selectedMessages.addAll(currentTurn);
            }
            currentTurn = null;
        }

        private void copyRecentTurns(CodexHistoryPage page) {
            page.messages = new ArrayList<>();
            for (IndexedTurn turn : recentTurns) {
                page.messages.addAll(turn.messages);
            }
            page.fromTurn = recentTurns.isEmpty() ? 0 : recentTurns.getFirst().index;
            page.directory = List.copyOf(prompts.subList(0, page.fromTurn));
            page.toTurn = totalTurns;
        }
    }

    void notifyHistoryLoadComplete() {
        notifyHistoryLoadComplete(sessionLoadGeneration.get());
    }

    private void notifyHistoryLoadComplete(long generation) {
        notifyHistoryLoadComplete(generation, null);
    }

    private void notifyHistoryLoadComplete(long generation, String transitionToken) {
        ApplicationManager.getApplication().invokeLater(() -> publishIfCurrent(generation, () -> {
            if (transitionToken != null) {
                context.callJavaScript("historyLoadComplete", "", context.escapeJs(transitionToken));
                return;
            }
            String jsCode = "if (window.historyLoadComplete) { " +
                                    "  try { " +
                                    "    window.historyLoadComplete(); " +
                                    "  } catch(e) { " +
                                    "    console.error('[HistoryHandler] historyLoadComplete callback failed:', e); " +
                                    "  } " +
                                    "}";
            context.executeJavaScriptQueued(jsCode);
        }));
    }

    /**
     * 将 Codex 历史消息批量转换为前端消息列表。
     * 只统一前端注入协议，不改变 Codex 历史文件格式与标题数据来源。
     */
    public static List<JsonObject> convertCodexMessagesToFrontendBatch(JsonArray messages) {
        return convertCodexMessagesToFrontendBatch(messages, null);
    }

    /**
     * Same replay with a preloaded steer attempt ledger. A persisted user row whose client id is a
     * recorded attempt keeps its steer provenance; every other row stays an ordinary prompt.
     */
    static List<JsonObject> convertCodexMessagesToFrontendBatch(JsonArray messages, Path steerLedgerRoot) {
        List<JsonObject> frontendMessages = new ArrayList<>();
        try (var accumulator = new CodexFrontendMessageAccumulator(
                frontendMessages::add, message -> { }, steerLedgerRoot)) {
            for (JsonElement element : messages) {
                if (element.isJsonObject()) {
                    accumulator.accept(element.getAsJsonObject());
                }
            }
            accumulator.finish();
        }
        return frontendMessages;
    }

    /**
     * Extracts a provider-reported Codex context snapshot from a JSONL token_count record.
     * Only last_token_usage represents the active model context. Session-cumulative
     * total_token_usage is deliberately ignored because it may exceed the model window.
     */
    private static JsonObject extractCodexTokenCountUsage(JsonObject message) {
        if (message == null
                || !"event_msg".equals(getStringProperty(message, "type"))
                || !message.has("payload")
                || !message.get("payload").isJsonObject()) {
            return null;
        }
        JsonObject payload = message.getAsJsonObject("payload");
        if (!"token_count".equals(getStringProperty(payload, "type"))
                || !payload.has("info")
                || !payload.get("info").isJsonObject()) {
            return null;
        }
        JsonObject info = payload.getAsJsonObject("info");
        if (!info.has("last_token_usage") || !info.get("last_token_usage").isJsonObject()) {
            return null;
        }
        JsonObject contextUsage = info.getAsJsonObject("last_token_usage");

        JsonObject usage = new JsonObject();
        usage.addProperty("input_tokens", getIntProperty(contextUsage, "input_tokens"));
        usage.addProperty("output_tokens", getIntProperty(contextUsage, "output_tokens"));
        usage.addProperty("cache_read_input_tokens", getIntProperty(contextUsage, "cached_input_tokens"));
        usage.addProperty("cache_creation_input_tokens", 0);
        int contextWindow = getIntProperty(info, "model_context_window");
        if (contextWindow > 0) {
            usage.addProperty("model_context_window", contextWindow);
        }
        return usage;
    }

    private static int getIntProperty(JsonObject object, String propertyName) {
        if (object == null || !object.has(propertyName) || object.get(propertyName).isJsonNull()) {
            return 0;
        }
        try {
            return Math.max(0, object.get(propertyName).getAsInt());
        } catch (RuntimeException ignored) {
            return 0;
        }
    }

    private static boolean isToolOutputPayload(JsonObject payload) {
        String payloadType = getStringProperty(payload, "type");
        if (payloadType == null) {
            return false;
        }
        return "function_call_output".equals(payloadType) || "custom_tool_call_output".equals(payloadType);
    }

    private static JsonObject getResponseItemPayload(JsonObject message) {
        if (message == null
                || !message.has("type")
                || !"response_item".equals(message.get("type").getAsString())
                || !message.has("payload")
                || !message.get("payload").isJsonObject()) {
            return null;
        }
        return message.getAsJsonObject("payload");
    }

    static final class CodexFrontendMessageAccumulator implements AutoCloseable {
        private static final long MAX_REPLAY_BYTES = 8L * 1024 * 1024;
        // How many visible user rows stay available for a steer item to be bound to.
        private static final int VISIBLE_USER_ROW_WINDOW = 64;
        private final Consumer<JsonObject> consumer;
        private final Consumer<JsonObject> usageUpdated;
        private JsonObject pending;
        private JsonObject latestAssistant;
        private long latestAssistantBytes;
        private final Map<String, List<CodexExecHistoryReplay.Command>> shellCalls = new HashMap<>();
        private final Set<String> planCalls = new HashSet<>();
        private final Map<String, List<String>> patchCalls = new HashMap<>();
        private long recordNumber;
        private String recordedPatchCallId;
        private final Set<String> recordedPatchItemIds = new HashSet<>();
        private CodexKnownExecReplay knownExec;
        private CodexExecContinuation execContinuation;
        private String rootThreadId;
        private String nativeTurnId;
        private final Set<String> questionCalls = new HashSet<>();
        // Plain function calls awaiting output, and the calls whose MCP receipt already replaced them.
        private final Map<String, JsonObject> legacyFunctionCalls = new HashMap<>();
        private final Set<String> recordedMcpCalls = new HashSet<>();
        private final Map<String, CodexKnownExecReplay.Process> processCalls = new java.util.LinkedHashMap<>();
        private final CodexRecordedImageGeneration.Lifecycle generatedImages = new CodexRecordedImageGeneration.Lifecycle();
        // Lazily read steer attempt ids for this thread; null until a user row with a client id arrives.
        private Set<String> steerIds;
        private long steerIdBytes;
        // Only the paged index survives an append. Remember the classifications it actually consulted.
        private Map<String, Boolean> indexedSteers;
        private long indexedSteerBytes;
        // The .codemoss root the steer ledger is read from; null means the real home.
        private Path steerLedgerRoot;
        // The thread the caller loads; a page read by byte range may not carry session_meta,
        // and the steer ledger is keyed by the thread id.
        private String threadIdHint;
        // Only the pending row can still change before the directory and spool consume it.
        // Retain compact, bounded keys to rule out ambiguous text-only matches.
        private record VisibleUser(String text, String turnId, String steerId, long bytes) { }
        private final Deque<VisibleUser> visibleUsers = new ArrayDeque<>();
        private long visibleUserBytes;
        private long pendingUserBytes;
        private CodexPendingRow overflow;

        @Override
        public void close() {
            clearOverflow();
        }

        private void clearOverflow() {
            if (overflow != null) {
                overflow.close();
                overflow = null;
            }
        }

        private void restorePending() {
            if (overflow != null) {
                pending = overflow.read();
                clearOverflow();
            }
        }

        private JsonObject takePending() {
            restorePending();
            JsonObject message = pending;
            pending = null;
            pendingUserBytes = 0;
            return message;
        }

        private CodexFrontendMessageAccumulator(Consumer<JsonObject> consumer) {
            this(consumer, message -> { });
        }

        CodexFrontendMessageAccumulator(Consumer<JsonObject> consumer, Consumer<JsonObject> usageUpdated) {
            this.consumer = consumer;
            this.usageUpdated = usageUpdated;
        }

        /** The thread the caller loads, used when a page carries no session_meta record. */
        CodexFrontendMessageAccumulator(Consumer<JsonObject> consumer, Consumer<JsonObject> usageUpdated, String threadIdHint) {
            this(consumer, usageUpdated);
            this.threadIdHint = threadIdHint;
        }

        /**
         * Test-only entry point that reads the steer ledger from a given root, so a replay can
         * be judged without touching the developer's real home.
         */
        CodexFrontendMessageAccumulator(Consumer<JsonObject> consumer, Consumer<JsonObject> usageUpdated, Path steerLedgerRoot) {
            this(consumer, usageUpdated);
            this.steerLedgerRoot = steerLedgerRoot;
            this.threadIdHint = "root-thread";
        }

        void accept(JsonObject rawMessage) {
            this.recordNumber++;
            if ("session_meta".equals(getStringProperty(rawMessage, "type"))
                    && rawMessage.has("payload") && rawMessage.get("payload").isJsonObject()) {
                String thread = getStringProperty(rawMessage.getAsJsonObject("payload"), "id");
                if (!java.util.Objects.equals(thread, this.rootThreadId)) {
                    this.steerIds = null;
                    this.steerIdBytes = 0;
                    this.visibleUsers.clear();
                    this.visibleUserBytes = 0;
                }
                this.rootThreadId = thread;
            }
            JsonObject payload = getResponseItemPayload(rawMessage);
            String recordType = getStringProperty(rawMessage, "type");
            rememberUserClientId(rawMessage);
            JsonObject lifecycle = rawMessage.has("payload") && rawMessage.get("payload").isJsonObject()
                    ? rawMessage.getAsJsonObject("payload") : null;
            if ("turn_context".equals(recordType)
                    || "event_msg".equals(recordType) && "task_started".equals(getStringProperty(lifecycle, "type"))) {
                this.nativeTurnId = getStringProperty(lifecycle, "turn_id");
            }
            String callId = getStringProperty(payload, "call_id");
            String payloadType = getStringProperty(payload, "type");
            if (this.knownExec != null) {
                if (this.execContinuation.accept(rawMessage, this.recordNumber, this.nativeTurnId)) {
                    if (!this.execContinuation.awaiting()) {
                        this.flushKnownExec(this.execContinuation.mergedOutput());
                    } else if (replayBytesAfterTrimming() > MAX_REPLAY_BYTES) {
                        this.flushKnownExec(null, true);
                    }
                    return;
                }
                if (this.knownExec.rememberNative(rawMessage, this.processCalls)) {
                    if (this.knownExec.nativeRecords().contains(rawMessage)) {
                        this.execContinuation.remember(rawMessage);
                    }
                    if (replayBytesAfterTrimming() > MAX_REPLAY_BYTES) {
                        this.flushKnownExec(null, true);
                    }
                    return;
                }
                if (this.knownExec.nativeLimitExceeded()) {
                    // Only a refused receipt exhausts the budget; missing script output cannot prove success.
                    this.flushKnownExec(null, true);
                    this.acceptRecordedExecRecord(rawMessage);
                    return;
                }
                if (this.execContinuation.awaiting() && ("reasoning".equals(payloadType) || "message".equals(payloadType))
                        && getCodexUserRecordKind(rawMessage) == null) {
                    this.execContinuation.defer(rawMessage, this.recordNumber, this.nativeTurnId);
                    if (replayBytesAfterTrimming() > MAX_REPLAY_BYTES) {
                        this.flushKnownExec(null, true);
                    }
                    return;
                }
                if ("custom_tool_call".equals(payloadType) || "function_call".equals(payloadType)
                        || "message".equals(payloadType) || "reasoning".equals(payloadType)
                        || "compacted".equals(getStringProperty(rawMessage, "type"))
                        || getCodexUserRecordKind(rawMessage) != null) {
                    this.flushKnownExec(null);
                } else {
                    boolean contextOnly = "session_meta".equals(recordType) || "turn_context".equals(recordType)
                            || "token_usage_record".equals(recordType);
                    if (!contextOnly) {
                        // Usage and visible native events must wait for the assistant that opened this window.
                        boolean usage = "event_msg".equals(recordType) && "token_count".equals(getStringProperty(lifecycle, "type"));
                        boolean taskStarted = "event_msg".equals(recordType) && "task_started".equals(getStringProperty(lifecycle, "type"));
                        this.execContinuation.defer(rawMessage, this.recordNumber, this.nativeTurnId, !usage && !taskStarted);
                        if (replayBytesAfterTrimming() > MAX_REPLAY_BYTES) {
                            this.flushKnownExec(null, true);
                        }
                    }
                    return;
                }
            }
            if ("custom_tool_call".equals(payloadType) || "function_call".equals(payloadType)) {
                CodexKnownExecReplay candidate = CodexKnownExecReplay.begin(rawMessage, this.rootThreadId, this.nativeTurnId);
                if (candidate != null && replayBytesAfterTrimming() + candidate.retainedBytes() <= MAX_REPLAY_BYTES) {
                    this.emitPending();
                    this.recordedPatchCallId = null;
                    this.recordedPatchItemIds.clear();
                    this.knownExec = candidate;
                    this.execContinuation = new CodexExecContinuation(rawMessage);
                    return;
                }
            }
            this.acceptLegacy(rawMessage);
        }

        private void flushKnownExec(JsonObject output) {
            this.flushKnownExec(output, false);
        }

        private void flushKnownExec(JsonObject output, boolean preservesWrapper) {
            CodexKnownExecReplay replay = this.knownExec;
            CodexExecContinuation continuation = this.execContinuation;
            this.knownExec = null;
            this.execContinuation = null;
            if (replay == null) {
                return;
            }
            // Passthrough records now live in the continuation; keep any pre-existing pending preview after its wrapper.
            JsonObject stashed = takePending();
            boolean projected = false;
            try {
                List<JsonObject> messages = preservesWrapper || continuation.preservesWrapper() || continuation.awaiting()
                        ? null : replay.project(output, this.processCalls);
                if (messages != null) {
                    messages.forEach(this::acceptConverted);
                    projected = true;
                }
            } catch (RuntimeException ignored) {
                // Malformed independent results cannot establish a complete replacement.
            }
            if (projected) {
                this.acceptConverted(stashed);
                continuation.deferred().forEach(this::acceptDeferredExecRecord);
                return;
            }
            // A wrapper can close after the next turn has started; its fallback cards keep the turn that opened it.
            String currentTurnId = this.nativeTurnId;
            this.nativeTurnId = replay.lifecycleTurnId();
            try {
                this.acceptReplayFallback(replay, continuation, output, preservesWrapper);
            } finally {
                this.nativeTurnId = currentTurnId;
            }
            this.acceptConverted(stashed);
        }

        private void acceptReplayFallback(CodexKnownExecReplay replay, CodexExecContinuation continuation, JsonObject output, boolean preservesWrapper) {
            if (preservesWrapper || continuation.preservesWrapper() || continuation.continued() || replay.keepsOriginalWrapper() || !replay.nativeRecords().isEmpty()) {
                if (replay.nativeRecords().isEmpty() && !continuation.continued()) {
                    this.previewLiteralPatches(replay.original());
                }
                this.acceptOpaqueExecRecord(replay.original(), replay.callId(), false);
                for (JsonObject record : continuation.fallbackRecords()) {
                    if (ownsWrapperOutput(replay, continuation, record)) {
                        this.acceptOpaqueExecRecord(record, replay.callId(), true);
                    } else {
                        // Waits keep their arrival scope; the original exec result stays with its opening turn.
                        this.acceptDeferredExecRecord(record);
                    }
                }
                if (preservesWrapper && output == null) {
                    // Later native edits and the eventual output still belong to this retained opaque wrapper.
                    this.recordedPatchCallId = replay.callId();
                }
                return;
            }
            this.acceptLegacy(replay.original());
            for (JsonObject record : continuation.fallbackRecords()) {
                if (ownsWrapperOutput(replay, continuation, record)) {
                    // The caller has restored the opening turn, which this result shares with its wrapper.
                    this.acceptRecordedExecRecord(record);
                } else {
                    this.acceptDeferredExecRecord(record);
                }
            }
        }

        private static boolean ownsWrapperOutput(CodexKnownExecReplay replay, CodexExecContinuation continuation, JsonObject record) {
            JsonObject payload = getResponseItemPayload(record);
            return isToolOutputPayload(payload) && replay.callId().equals(getStringProperty(payload, "call_id"))
                    && continuation.ownsOutput(record);
        }

        private void acceptDeferredExecRecord(JsonObject record) {
            String currentTurnId = this.nativeTurnId;
            // Deferred records carry their arrival scope; an originally unknown turn must remain unknown.
            this.nativeTurnId = null;
            try {
                this.acceptRecordedExecRecord(record);
            } finally {
                this.nativeTurnId = currentTurnId;
            }
        }

        private void acceptRecordedExecRecord(JsonObject record) {
            List<JsonObject> changes = CodexRecordedFileChange.readMessages(record);
            if (changes.isEmpty()) {
                this.acceptLegacy(record);
            } else {
                // A retained native edit does not depend on recognizing the surrounding source.
                changes.forEach(this::acceptConverted);
            }
        }

        private void acceptOpaqueExecRecord(JsonObject record, String callId, boolean result) {
            JsonObject message = convertCodexMessageToFrontend(record);
            if (message != null) {
                message.getAsJsonObject("raw").addProperty("uuid", "codex-legacy:" + callId + (result ? ":result" : ""));
                this.acceptConverted(message, record);
            }
        }

        void beginIndex(String sessionId) {
            threadIdHint = sessionId;
            indexedSteers = new HashMap<>();
        }

        boolean reconcileLedger(String threadId) {
            if (!java.util.Objects.equals(threadId, rootThreadId != null ? rootThreadId : threadIdHint)) {
                return false;
            }
            Set<String> updated = CodexSteerLedger.readSteerIds(threadId);
            for (var entry : indexedSteers.entrySet()) {
                if (updated.contains(entry.getKey()) != entry.getValue()) {
                    return false;
                }
            }
            cacheSteerIds(updated);
            return true;
        }

        private void cacheSteerIds(Set<String> ids) {
            steerIds = ids;
            steerIdBytes = 0;
            for (String id : ids) {
                steerIdBytes += 96L + 2L * id.length();
            }
        }

        private static String clientId(JsonObject item) {
            for (String field : List.of("client_id", "clientId", "client_message_id", "clientMessageId")) {
                String id = getStringProperty(item, field);
                if (id != null && !id.isBlank()) {
                    return id;
                }
            }
            return null;
        }

        private void stampSteer(JsonObject raw, String clientId) {
            if (clientId == null || clientId.isBlank()) {
                return;
            }
            String thread = getStringProperty(raw, "codexThreadId");
            String expected = rootThreadId != null ? rootThreadId : threadIdHint;
            if (thread != null && !thread.equals(expected)) {
                return;
            }
            String previous = getStringProperty(raw, "clientMessageId");
            if (previous != null && !previous.equals(clientId)) {
                return;
            }
            Set<String> recorded = recordedSteerIds();
            boolean steered = recorded != null && recorded.contains(clientId);
            if (indexedSteers != null && indexedSteers.putIfAbsent(clientId, steered) == null) {
                indexedSteerBytes += 96L + 2L * clientId.length();
            }
            if (steered) {
                raw.addProperty("steered", true);
                raw.addProperty("steerId", clientId);
                raw.addProperty("clientMessageId", clientId);
            }
        }

        private void rememberUserClientId(JsonObject record) {
            if ((overflow == null && (pending == null || !isUserMessage(pending)))
                    || !"event_msg".equals(getStringProperty(record, "type"))
                    || !record.has("payload") || !record.get("payload").isJsonObject()) {
                return;
            }
            JsonObject event = record.getAsJsonObject("payload");
            if (!"item_completed".equals(getStringProperty(event, "type"))
                    || !event.has("item") || !event.get("item").isJsonObject()) {
                return;
            }
            JsonObject item = event.getAsJsonObject("item");
            if (!"UserMessage".equals(getStringProperty(item, "type"))) {
                return;
            }
            String id = clientId(item);
            if (id == null) {
                return;
            }
            JsonObject candidate = overflow == null ? pending : overflow.read();
            JsonObject raw = candidate.getAsJsonObject("raw");
            if (raw == null || raw.has("steered")) {
                return;
            }
            String thread = getStringProperty(event, "thread_id");
            String turn = getStringProperty(event, "turn_id");
            String expectedTurn = getStringProperty(raw, "codexTurnId");
            if (thread != null && !thread.equals(rootThreadId != null ? rootThreadId : threadIdHint)) {
                return;
            }
            if (turn != null && !turn.equals(expectedTurn)) {
                return;
            }
            String text = persistedUserItemText(item);
            if (!id.equals(getStringProperty(raw, "clientMessageId"))) {
                String visibleText = getStringProperty(candidate, "content");
                if (text == null) {
                    if (!hasImageInput(item) || !hasImageInput(raw) || (visibleText != null && !visibleText.isEmpty())) {
                        return;
                    }
                    text = "";
                } else if (!text.equals(visibleText)) {
                    return;
                }
                for (VisibleUser prior : visibleUsers) {
                    if (expectedTurn != null && !expectedTurn.equals(prior.turnId())) {
                        continue;
                    }
                    // A row already paired with a different completed steer cannot own this ID.
                    if (text.equals(prior.text()) && (prior.steerId() == null || id.equals(prior.steerId()))) {
                        return;
                    }
                }
            }
            stampSteer(raw, id);
            pending = candidate;
            chargePendingUser();
        }

        private static boolean hasImageInput(JsonObject item) {
            if (item == null || !item.has("content") || !item.get("content").isJsonArray()) {
                return false;
            }
            for (JsonElement block : item.getAsJsonArray("content")) {
                if (!block.isJsonObject()) {
                    continue;
                }
                String type = getStringProperty(block.getAsJsonObject(), "type");
                if ("image".equals(type) || "localImage".equals(type) || "local_image".equals(type)
                        || "input_image".equals(type)) {
                    return true;
                }
            }
            return false;
        }

        private static String persistedUserItemText(JsonObject item) {
            if (item == null || !item.has("content") || !item.get("content").isJsonArray()) {
                return null;
            }
            StringBuilder text = new StringBuilder();
            for (JsonElement block : item.getAsJsonArray("content")) {
                if (!block.isJsonObject()) {
                    continue;
                }
                String blockText = getStringProperty(block.getAsJsonObject(), "text");
                if (blockText == null) {
                    continue;
                }
                if (text.length() > 0) {
                    text.append('\n');
                }
                text.append(blockText);
            }
            return text.length() == 0 ? null : text.toString();
        }

        /**
         * The steer attempt ids recorded for this thread, or null while the thread is still
         * unknown.
         *
         * <p>A page read by byte range can start after the session_meta record, so the thread
         * id may still be missing. Nothing is cached in that case: the ids are read again once
         * the thread is known, instead of remembering an empty set for the whole page.
         */
        private Set<String> recordedSteerIds() {
            String threadId = this.rootThreadId != null ? this.rootThreadId : this.threadIdHint;
            if (threadId == null) {
                return null;
            }
            if (this.steerIds == null) {
                cacheSteerIds(CodexSteerLedger.readSteerIds(threadId, steerLedgerRoot));
            }
            return this.steerIds;
        }

        private void acceptLegacy(JsonObject rawMessage) {
            rawMessage = CodexExecContinuation.keepHostTermination(rawMessage);
            JsonObject question = CodexRecordedQuestion.readMessage(rawMessage);
            if (question != null) {
                this.carryRecordedScope(question, rawMessage);
                String id = getStringProperty(question.getAsJsonObject("raw"), "codexItemId");
                boolean repeated = !this.questionCalls.add(id);
                if (repeated) {
                    if (this.pending != null && id.equals(getStringProperty(this.pending.getAsJsonObject("raw"), "codexItemId"))) {
                        this.pending = question;
                        this.rememberLatestAssistant(question);
                    }
                } else {
                    this.acceptConverted(question);
                }
                return;
            }
            JsonObject recordedPayload = getResponseItemPayload(rawMessage);
            if (isToolOutputPayload(recordedPayload) && this.questionCalls.contains(getStringProperty(recordedPayload, "call_id"))) {
                // The async tool's acknowledgement is not the user's answer.
                return;
            }
            if (isToolOutputPayload(recordedPayload) && this.recordedMcpCalls.remove(getStringProperty(recordedPayload, "call_id"))) {
                // The MCP receipt already supplied this call's result, including its error state.
                return;
            }
            List<JsonObject> recordedCommands = CodexKnownExecReplay.readNativeCommand(rawMessage, this.processCalls);
            if (!recordedCommands.isEmpty()) {
                recordedCommands.forEach(this::acceptConverted);
                return;
            }
            List<JsonObject> activities = CodexRecordedSubagentActivity.readMessages(rawMessage);
            if (!activities.isEmpty()) {
                activities.forEach(this::acceptConverted);
                return;
            }
            List<JsonObject> web = CodexRecordedWebSearch.readMessages(rawMessage);
            if (!web.isEmpty()) {
                web.forEach(this::acceptConverted);
                return;
            }
            List<JsonObject> images = CodexRecordedImageView.readMessages(rawMessage);
            if (!images.isEmpty()) {
                images.forEach(this::acceptConverted);
                return;
            }
            List<JsonObject> generatedImages = this.generatedImages.accept(rawMessage, this.rootThreadId);
            if (!generatedImages.isEmpty()) {
                generatedImages.forEach(this::acceptConverted);
                return;
            }
            List<JsonObject> mcp = CodexRecordedMcpToolCall.readMessages(rawMessage);
            if (!mcp.isEmpty()) {
                String id = getStringProperty(mcp.get(0).getAsJsonObject("raw"), "codexItemId");
                JsonObject legacy = this.legacyFunctionCalls.remove(id);
                if (legacy == null) {
                    mcp.forEach(this::acceptConverted);
                    return;
                }
                // A direct call is also recorded as a plain function call without a server or error state.
                // Replace it where it stands: page collectors keep emitted messages by reference.
                new ArrayList<>(legacy.keySet()).forEach(legacy::remove);
                mcp.get(0).entrySet().forEach(entry -> legacy.add(entry.getKey(), entry.getValue()));
                if (mcp.size() > 1) {
                    this.recordedMcpCalls.add(id);
                    this.acceptConverted(mcp.get(1));
                }
                return;
            }
            List<JsonObject> dynamic = CodexRecordedDynamicToolCall.readMessages(rawMessage);
            if (!dynamic.isEmpty()) {
                dynamic.forEach(this::acceptConverted);
                return;
            }
            JsonObject usage = extractCodexTokenCountUsage(rawMessage);
            if (usage != null) {
                attachUsageToLatestAssistant(usage);
                return;
            }

            JsonObject payload = getResponseItemPayload(rawMessage);
            String callId = getStringProperty(payload, "call_id");
            String timestamp = getStringProperty(rawMessage, "timestamp");
            String payloadType = getStringProperty(payload, "type");
            // A wait does not replace the released cell that still owns later native edits.
            boolean continuationWait = "function_call".equals(payloadType)
                    && List.of("wait", "functions.wait").contains(String.valueOf(getStringProperty(payload, "name")));
            if (!continuationWait && ("custom_tool_call".equals(payloadType) || "function_call".equals(payloadType))) {
                this.recordedPatchCallId = callId != null && CodexExecHistoryReplay.isExecCall(payload)
                        && CodexExecHistoryReplay.needsRecordedPatch(payload) ? callId : null;
                this.recordedPatchItemIds.clear();
            }
            if (this.recordedPatchCallId != null) {
                List<JsonObject> recorded = CodexRecordedFileChange.readMessages(rawMessage);
                if (!recorded.isEmpty()) {
                    String itemId = getStringProperty(recorded.get(0).getAsJsonObject("raw"), "codexItemId");
                    if (this.recordedPatchItemIds.add(itemId)) {
                        // The transcript records the evaluated patch and its own outcome.
                        // Neither needs to be inferred from the opaque outer script.
                        recorded.forEach(this::acceptConverted);
                    }
                    return;
                }
                // Yield and notify responses cannot release ownership of edits still running after a budget flush.
                if (isToolOutputPayload(payload) && this.recordedPatchCallId.equals(callId) && CodexExecContinuation.hasTerminalOutput(payload)
                        || getCodexUserRecordKind(rawMessage) != null) {
                    this.recordedPatchCallId = null;
                    this.recordedPatchItemIds.clear();
                }
            }
            if (callId != null && CodexExecHistoryReplay.isExecCall(payload)
                    && CodexExecHistoryReplay.containsUnsupportedToolCalls(payload)) {
                this.previewLiteralPatches(rawMessage);
            }
            if (CodexExecHistoryReplay.isExecCall(payload) && !CodexExecHistoryReplay.containsUnsupportedToolCalls(payload)
                    && !CodexKnownExecReplay.hasUnrepresentedArrayEntries(payload)) {
                List<CodexExecHistoryReplay.Command> commands = CodexExecHistoryReplay.extractCommands(payload);
                JsonObject planInput = CodexExecHistoryReplay.extractUpdatePlanInput(payload);
                List<String> patches = CodexExecHistoryReplay.extractPatches(payload);
                long replayBytes = commands.stream().mapToLong(CodexExecHistoryReplay.Command::retainedBytes).sum()
                        + patches.stream().mapToLong(patch -> 3L * patch.length()).sum();
                if (callId != null && this.shellCalls.size() + this.planCalls.size() + this.patchCalls.size() < 256
                        && this.retainedReplayBytes() + replayBytes <= MAX_REPLAY_BYTES
                        && (!commands.isEmpty() || planInput != null || !patches.isEmpty())) {
                    if (planInput != null) {
                        this.planCalls.add(callId);
                        this.acceptConverted(CodexExecHistoryReplay.createPlanToolUseMessage(callId, planInput, timestamp), rawMessage);
                    }
                    if (!commands.isEmpty()) {
                        this.shellCalls.put(callId, commands);
                        this.acceptConverted(CodexExecHistoryReplay.createToolUseMessage(callId, commands, timestamp), rawMessage);
                    }
                    if (!patches.isEmpty()) {
                        this.patchCalls.put(callId, patches);
                        for (int index = 0; index < patches.size(); index++) {
                            this.acceptConverted(CodexExecHistoryReplay.createPatchToolUseMessage(
                                    callId, patches.get(index), index, timestamp), rawMessage);
                        }
                    }
                    return;
                }
            }
            if (isToolOutputPayload(payload) && callId != null) {
                List<CodexExecHistoryReplay.Command> commands = this.shellCalls.remove(callId);
                boolean plan = this.planCalls.remove(callId);
                List<String> patches = this.patchCalls.remove(callId);
                if (commands != null || plan || patches != null) {
                    CodexExecHistoryReplay.Output output = new CodexExecHistoryReplay.Output(payload, timestamp);
                    if (plan) {
                        this.acceptConverted(CodexExecHistoryReplay.createPlanToolResultMessage(callId, output, timestamp), rawMessage);
                    }
                    if (commands != null) {
                        this.acceptConverted(CodexExecHistoryReplay.createToolResultMessage(callId, commands, output, timestamp), rawMessage);
                    }
                    if (patches != null) {
                        for (int index = 0; index < patches.size(); index++) {
                            this.acceptConverted(CodexExecHistoryReplay.createPatchToolResultMessage(
                                    callId, index, output, timestamp), rawMessage);
                        }
                    }
                    return;
                }
            }

            JsonObject incoming = convertCodexMessageToFrontend(rawMessage);
            if (callId != null && isToolOutputPayload(payload)) {
                this.legacyFunctionCalls.remove(callId);
            }
            if (incoming == null) {
                return;
            }
            if (callId != null && "function_call".equals(payloadType)) {
                this.legacyFunctionCalls.put(callId, incoming);
            }
            JsonObject raw = incoming.getAsJsonObject("raw");
            if (raw != null) {
                this.carryRecordedScope(incoming, rawMessage);
                String content = getStringProperty(incoming, "content");
                if (isUserMessage(incoming) && !this.questionCalls.isEmpty() && content != null
                        && (content.startsWith("Answers to your questions (request: ") || content.startsWith("Answers to your questions:\n\n"))) {
                    raw.addProperty("codexItemType", "userMessage");
                }
                String nativeId = getStringProperty(payload, "id");
                String identity = nativeId != null ? nativeId : callId != null ? callId
                        : (timestamp == null ? "record" : timestamp) + ":" + this.recordNumber;
                String suffix = isToolOutputPayload(payload) ? ":result" : "";
                raw.addProperty("uuid", "codex-legacy:" + identity + suffix);
            }

            String recordKind = getCodexUserRecordKind(rawMessage);
            if (this.pending != null && isCompactionMessage(this.pending) && isCompactionMessage(incoming)) {
                JsonObject previousRaw = this.pending.getAsJsonObject("raw");
                JsonObject nextRaw = incoming.getAsJsonObject("raw");
                String previousSource = getStringProperty(previousRaw, "compactSource");
                String nextSource = getStringProperty(nextRaw, "compactSource");
                String previousTime = getStringProperty(this.pending, "timestamp");
                String nextTime = getStringProperty(incoming, "timestamp");
                if (previousSource != null && nextSource != null && !previousSource.equals(nextSource)
                        && (previousTime == null || nextTime == null || previousTime.equals(nextTime))
                        && ("compacted".equals(previousSource) || "compacted".equals(nextSource))) {
                    if ("compacted".equals(nextSource)) {
                        this.pending = incoming;
                        this.rememberLatestAssistant(incoming);
                    }
                    return;
                }
            }
            if (recordKind != null && isUserMessage(incoming)) {
                incoming.addProperty(CODEX_RECORD_KIND, recordKind);
                String client = clientId(rawMessage.getAsJsonObject("payload"));
                if (client != null && !client.isBlank() && raw != null) {
                    raw.addProperty("clientMessageId", client);
                    stampSteer(raw, client);
                }
            }
            restorePending();
            if (pending != null && isDuplicateAdjacentCodexUserMessage(pending, incoming)) {
                JsonObject richer = preferRicherUserMessage(pending, incoming);
                JsonObject other = richer == pending ? incoming : pending;
                JsonObject source = other.getAsJsonObject("raw");
                JsonObject target = richer.getAsJsonObject("raw");
                for (String field : List.of("clientMessageId", "steered", "steerId")) {
                    if (source.has(field)) {
                        target.add(field, source.get(field));
                    }
                }
                pending = richer;
                pending.addProperty(CODEX_RECORD_KIND, DUAL_USER_RECORD);
                chargePendingUser();
                return;
            }

            emitPending();
            pending = incoming;
            if (isUserMessage(incoming)) {
                chargePendingUser();
            }
            rememberLatestAssistant(incoming);
        }

        private void previewLiteralPatches(JsonObject record) {
            JsonObject payload = getResponseItemPayload(record);
            if (!CodexExecHistoryReplay.isExecCall(payload) || !CodexExecHistoryReplay.containsUnsupportedToolCalls(payload)) {
                return;
            }
            List<String> patches = CodexExecHistoryReplay.extractPatches(payload);
            if (patches.stream().mapToLong(patch -> 3L * patch.length()).sum() > MAX_REPLAY_BYTES) {
                return;
            }
            // Literal edits remain reviewable without assigning the wrapper's shared outcome to them.
            for (int index = 0; index < patches.size(); index++) {
                JsonObject preview = CodexExecHistoryReplay.createPatchToolUseMessage(
                        getStringProperty(payload, "call_id"), patches.get(index), index, getStringProperty(record, "timestamp"));
                preview.getAsJsonObject("raw").getAsJsonArray("content").get(0)
                        .getAsJsonObject().getAsJsonObject("input").addProperty("status", "unknown");
                this.acceptConverted(preview, record);
            }
        }

        /**
         * Accepts an already-converted frontend message (e.g. replayed exec tool
         * cards) while preserving ordering with the buffered pending message.
         */
        private void acceptConverted(JsonObject incoming) {
            if (incoming == null) {
                return;
            }
            JsonObject raw = incoming.getAsJsonObject("raw");
            if (raw != null && !raw.has("uuid") && raw.has("content") && !raw.getAsJsonArray("content").isEmpty()) {
                JsonObject block = raw.getAsJsonArray("content").get(0).getAsJsonObject();
                String id = getStringProperty(block, "id");
                if (id == null) {
                    id = getStringProperty(block, "tool_use_id") + ":result";
                }
                raw.addProperty("uuid", "codex-legacy:" + id);
            }
            emitPending();
            pending = incoming;
            if (isUserMessage(incoming)) {
                chargePendingUser();
            }
            rememberLatestAssistant(incoming);
        }

        private void acceptConverted(JsonObject incoming, JsonObject record) {
            this.carryRecordedScope(incoming, record);
            this.acceptConverted(incoming);
        }

        private void carryRecordedScope(JsonObject incoming, JsonObject record) {
            if (incoming == null || !incoming.has("raw") || !incoming.get("raw").isJsonObject()) {
                return;
            }
            JsonObject raw = incoming.getAsJsonObject("raw");
            JsonObject payload = record != null && record.has("payload") && record.get("payload").isJsonObject()
                    ? record.getAsJsonObject("payload") : null;
            if (payload == null) {
                return;
            }
            JsonObject metadata = payload.has("internal_chat_message_metadata_passthrough")
                    && payload.get("internal_chat_message_metadata_passthrough").isJsonObject()
                    ? payload.getAsJsonObject("internal_chat_message_metadata_passthrough") : null;
            String turnId = getStringProperty(payload, "turn_id");
            if (turnId == null) {
                String recordedTurn = getStringProperty(metadata, "turn_id");
                turnId = recordedTurn != null ? recordedTurn : this.nativeTurnId;
            }
            String threadId = getStringProperty(payload, "thread_id");
            if (threadId == null) {
                threadId = this.rootThreadId;
            }
            // Native tools and response items must share their recorded ownership on reload.
            // Hidden reasoning without that scope would divide an otherwise continuous tool batch.
            if (getStringProperty(raw, "codexTurnId") == null && turnId != null) {
                raw.addProperty("codexTurnId", turnId);
            }
            if (getStringProperty(raw, "codexThreadId") == null && threadId != null) {
                raw.addProperty("codexThreadId", threadId);
            }
        }

        private void rememberLatestAssistant(JsonObject incoming) {
            if ("assistant".equals(getStringProperty(incoming, "type"))) {
                latestAssistant = incoming;
                latestAssistantBytes = 0;
            }
        }

        private void attachUsageToLatestAssistant(JsonObject usage) {
            if (latestAssistant == null || usage == null) {
                return;
            }
            JsonObject raw;
            if (latestAssistant.has("raw") && latestAssistant.get("raw").isJsonObject()) {
                raw = latestAssistant.getAsJsonObject("raw");
            } else {
                raw = new JsonObject();
                latestAssistant.add("raw", raw);
            }
            raw.add("usage", usage.deepCopy());
            latestAssistantBytes = 0;
            usageUpdated.accept(latestAssistant);
        }

        JsonObject pendingMessage() {
            if (pending == null && overflow == null) {
                return null;
            }
            JsonObject message = overflow == null ? pending.deepCopy() : overflow.read();
            message.remove(CODEX_RECORD_KIND);
            return message;
        }

        List<JsonObject> pendingMessages() {
            if (this.knownExec != null) {
                // Preview the same EOF flush as a full read without committing it to the page cache.
                List<JsonObject> messages = new ArrayList<>();
                CodexFrontendMessageAccumulator preview = new CodexFrontendMessageAccumulator(messages::add);
                preview.rootThreadId = this.rootThreadId;
                preview.nativeTurnId = this.nativeTurnId;
                preview.recordNumber = this.recordNumber;
                preview.shellCalls.putAll(this.shellCalls);
                preview.planCalls.addAll(this.planCalls);
                preview.patchCalls.putAll(this.patchCalls);
                preview.recordedPatchCallId = this.recordedPatchCallId;
                preview.recordedPatchItemIds.addAll(this.recordedPatchItemIds);
                preview.processCalls.putAll(this.processCalls);
                preview.questionCalls.addAll(this.questionCalls);
                preview.generatedImages.copyFrom(this.generatedImages);
                preview.steerIds = this.steerIds;
                preview.steerLedgerRoot = this.steerLedgerRoot;
                preview.threadIdHint = this.threadIdHint;
                preview.visibleUsers.addAll(this.visibleUsers);
                preview.visibleUserBytes = this.visibleUserBytes;
                preview.knownExec = this.knownExec;
                preview.execContinuation = this.execContinuation;
                preview.pending = this.pendingMessage();
                preview.pendingUserBytes = this.pendingUserBytes;
                try (preview) {
                    preview.finish();
                }
                return messages;
            }
            JsonObject message = this.pendingMessage();
            return message == null ? List.of() : List.of(message);
        }

        private static long encodedSize(JsonObject row) {
            return CodexReplaySize.json(row);
        }

        private void chargePendingUser() {
            pendingUserBytes = encodedSize(pending);
            if (replayBytesAfterTrimming() > MAX_REPLAY_BYTES) {
                if (overflow == null) {
                    overflow = new CodexPendingRow();
                }
                overflow.store(pending);
                pending = null;
            } else {
                clearOverflow();
            }
        }

        private long replayBytesAfterTrimming() {
            long base = retainedOutsideWindow();
            long available = MAX_REPLAY_BYTES - base;
            while (!visibleUsers.isEmpty() && (visibleUsers.size() > VISIBLE_USER_ROW_WINDOW
                    || visibleUserBytes > available)) {
                visibleUserBytes -= visibleUsers.removeFirst().bytes();
            }
            return base + visibleUserBytes;
        }

        private long retainedOutsideWindow() {
            long size = retainedReplayBytes() + generatedImages.retainedBytes();
            if (pending != null && pending != latestAssistant) {
                size += pendingUserBytes > 0 ? pendingUserBytes : encodedSize(pending);
            }
            if (latestAssistant != null) {
                if (latestAssistantBytes == 0) {
                    latestAssistantBytes = encodedSize(latestAssistant);
                }
                size += latestAssistantBytes;
            }
            return size;
        }

        // Index bookkeeping must not change how a tool call is replayed compared with an uncached scan.
        long retainedBytes() {
            return replayBytesAfterTrimming() + steerIdBytes + indexedSteerBytes;
        }

        private long retainedReplayBytes() {
            long bytes = this.shellCalls.values().stream().flatMap(List::stream)
                    .mapToLong(CodexExecHistoryReplay.Command::retainedBytes).sum()
                    + this.patchCalls.values().stream().flatMap(List::stream).mapToLong(patch -> 3L * patch.length()).sum();
            if (this.knownExec != null) {
                bytes += this.knownExec.retainedBytes();
            }
            if (this.execContinuation != null) {
                bytes += this.execContinuation.retainedBytes();
            }
            for (var process : this.processCalls.entrySet()) {
                var value = process.getValue();
                bytes += CodexReplaySize.json(value.metadata())
                        + 3L * (process.getKey().length() + value.toolId().length()
                        + (value.command() == null ? 0 : value.command().length()));
            }
            for (String callId : this.shellCalls.keySet()) {
                bytes += 3L * callId.length();
            }
            for (String callId : this.patchCalls.keySet()) {
                bytes += 3L * callId.length();
            }
            for (String callId : this.planCalls) {
                bytes += 3L * callId.length();
            }
            if (this.recordedPatchCallId != null) {
                bytes += 3L * this.recordedPatchCallId.length();
            }
            for (String itemId : this.recordedPatchItemIds) {
                bytes += 3L * itemId.length();
            }
            for (String callId : this.questionCalls) {
                bytes += 3L * callId.length();
            }
            return bytes;
        }

        private void finish() {
            if (this.knownExec != null && (this.execContinuation.awaiting() || this.execContinuation.preservesWrapper()
                    || !this.execContinuation.deferred().isEmpty() || !this.knownExec.hasStaticActions() || !this.knownExec.nativeRecords().isEmpty())) {
                this.flushKnownExec(null);
            }
            if (this.knownExec != null) {
                List<JsonObject> pendingKnown = this.knownExec.snapshot(this.processCalls);
                this.knownExec = null;
                this.execContinuation = null;
                // A record stashed while the wrapper was open follows the wrapper's own
                // cards, matching its position in the transcript and the paged index.
                JsonObject stashed = takePending();
                pendingKnown.forEach(this::acceptConverted);
                this.acceptConverted(stashed);
            }
            emitPending();
        }

        private void emitPending() {
            restorePending();
            if (pending == null) {
                return;
            }
            pending.remove(CODEX_RECORD_KIND);
            boolean rememberUser = pendingUserBytes > 0;
            if (rememberUser) {
                String text = getStringProperty(pending, "content");
                JsonObject raw = pending.getAsJsonObject("raw");
                if (text == null && raw != null && hasImageInput(raw)) {
                    text = "";
                }
                if (text != null && pendingUserBytes <= MAX_REPLAY_BYTES) {
                    String turn = getStringProperty(raw, "codexTurnId");
                    String steerId = getStringProperty(raw, "steerId");
                    long bytes = CodexReplaySize.utf8(text) + CodexReplaySize.utf8(turn) + CodexReplaySize.utf8(steerId);
                    visibleUsers.addLast(new VisibleUser(text, turn, steerId, bytes));
                    visibleUserBytes += bytes;
                }
            }
            consumer.accept(pending);
            pending = null;
            pendingUserBytes = 0;
            if (rememberUser && !visibleUsers.isEmpty()) {
                replayBytesAfterTrimming();
            }
        }
    }

    private static String getCodexUserRecordKind(JsonObject message) {
        String recordType = getStringProperty(message, "type");
        if (!message.has("payload") || !message.get("payload").isJsonObject()) {
            return null;
        }
        JsonObject payload = message.getAsJsonObject("payload");
        String payloadType = getStringProperty(payload, "type");
        if ("event_msg".equals(recordType) && "user_message".equals(payloadType)) {
            return EVENT_USER_RECORD;
        }
        if ("response_item".equals(recordType)
                && "message".equals(payloadType)
                && "user".equals(getStringProperty(payload, "role"))) {
            return RESPONSE_USER_RECORD;
        }
        return null;
    }

    private static boolean isDuplicateAdjacentCodexUserMessage(JsonObject previous, JsonObject incoming) {
        if (!isUserMessage(previous) || !isUserMessage(incoming)) {
            return false;
        }

        for (String key : List.of("clientMessageId", "codexThreadId", "codexTurnId")) {
            String a = getStringProperty(previous.getAsJsonObject("raw"), key);
            String b = getStringProperty(incoming.getAsJsonObject("raw"), key);
            if (a != null && b != null && !a.equals(b)) {
                return false;
            }
        }
        String previousRecordKind = getStringProperty(previous, CODEX_RECORD_KIND);
        String incomingRecordKind = getStringProperty(incoming, CODEX_RECORD_KIND);
        boolean dualRecordedPair = (EVENT_USER_RECORD.equals(previousRecordKind)
                && RESPONSE_USER_RECORD.equals(incomingRecordKind))
                || (RESPONSE_USER_RECORD.equals(previousRecordKind)
                && EVENT_USER_RECORD.equals(incomingRecordKind));
        if (!dualRecordedPair) {
            return false;
        }

        String previousContent = getStringProperty(previous, "content");
        String incomingContent = getStringProperty(incoming, "content");
        // A response_item may omit empty text while its paired user_message contains "".
        if (previousContent == null || incomingContent == null) {
            if (!CodexFrontendMessageAccumulator.hasImageInput(previous.getAsJsonObject("raw"))
                    || !CodexFrontendMessageAccumulator.hasImageInput(incoming.getAsJsonObject("raw"))) {
                return false;
            }
        }
        return java.util.Objects.equals(previousContent, incomingContent)
                || normalizeDuplicateUserContent(previousContent).equals(normalizeDuplicateUserContent(incomingContent));
    }

    private static JsonObject preferRicherUserMessage(JsonObject previous, JsonObject incoming) {
        return getRawContentBlockCount(incoming) > getRawContentBlockCount(previous) ? incoming : previous;
    }

    private static String normalizeDuplicateUserContent(String content) {
        if (content == null) {
            return "";
        }
        if (!content.contains("<image") && !content.contains("</image>")) {
            return content.trim();
        }
        return content
            .replaceAll("(?m)^<image[^\\r\\n]*>\\R?", "")
            .replaceAll("(?m)^</image>\\R?", "")
            .trim();
    }

    private static boolean isUserMessage(JsonObject message) {
        return "user".equals(getStringProperty(message, "type"));
    }

    static String getStringProperty(JsonObject object, String propertyName) {
        if (object == null
                || !object.has(propertyName)
                || object.get(propertyName).isJsonNull()
                || !object.get(propertyName).isJsonPrimitive()) {
            return null;
        }
        return object.get(propertyName).getAsString();
    }

    private static int getRawContentBlockCount(JsonObject message) {
        if (message == null || !message.has("raw") || !message.get("raw").isJsonObject()) {
            return 0;
        }

        JsonObject raw = message.getAsJsonObject("raw");
        if (raw.has("content") && raw.get("content").isJsonArray()) {
            return raw.getAsJsonArray("content").size();
        }
        if (raw.has("message") && raw.get("message").isJsonObject()) {
            JsonObject rawMessage = raw.getAsJsonObject("message");
            if (rawMessage.has("content") && rawMessage.get("content").isJsonArray()) {
                return rawMessage.getAsJsonArray("content").size();
            }
        }
        return 0;
    }

    private static void restoreCodexFrontendMessagesToSessionState(SessionState state,
                                                                    List<JsonObject> frontendMessages) {
        List<ClaudeSession.Message> restoredMessages = new ArrayList<>(frontendMessages.size());
        for (JsonObject frontendMsg : frontendMessages) {
            ClaudeSession.Message restoredMessage = toSessionMessage(frontendMsg);
            if (restoredMessage != null) {
                restoredMessages.add(restoredMessage);
            }
        }
        synchronized (state.getMessageStateLock()) {
            state.replaceMessages(restoredMessages);
        }
    }

    static boolean isHumanUserMessage(JsonObject message) {
        if (!isUserMessage(message)) {
            return false;
        }
        JsonObject flags = message.has("raw") && message.get("raw").isJsonObject() ? message.getAsJsonObject("raw") : null;
        boolean deferred = "true".equals(getStringProperty(message, "steerDeferred"))
                || "true".equals(getStringProperty(flags, "steerDeferred")) || "false".equals(getStringProperty(flags, "steered"));
        if (!deferred && ("true".equals(getStringProperty(flags, "steered"))
                || "true".equals(getStringProperty(message, "steered")) || getStringProperty(flags, "steerId") != null
                || getStringProperty(message, "steerId") != null)) {
            return false;
        }
        if (flags == null) {
            return !"[tool_result]".equals(getStringProperty(message, "content"));
        }

        JsonObject raw = flags;
        if (raw.has("message") && raw.get("message").isJsonObject()) {
            raw = raw.getAsJsonObject("message");
        }
        if (!raw.has("content") || !raw.get("content").isJsonArray()) {
            return !"[tool_result]".equals(getStringProperty(message, "content"));
        }
        for (JsonElement blockElement : raw.getAsJsonArray("content")) {
            if (!blockElement.isJsonObject()) {
                continue;
            }
            String blockType = getStringProperty(blockElement.getAsJsonObject(), "type");
            if ("text".equals(blockType) || "image".equals(blockType)) {
                return true;
            }
        }
        return false;
    }

    /**
     * 将前端统一消息结构恢复为会话内存消息结构。
     */
    static ClaudeSession.Message toSessionMessage(JsonObject frontendMsg) {
        if (frontendMsg == null || !frontendMsg.has("type")) {
            return null;
        }

        String type = frontendMsg.get("type").getAsString();
        ClaudeSession.Message.Type messageType;
        switch (type) {
            case "user":
                messageType = ClaudeSession.Message.Type.USER;
                break;
            case "assistant":
                messageType = ClaudeSession.Message.Type.ASSISTANT;
                break;
            case "system":
                messageType = ClaudeSession.Message.Type.SYSTEM;
                break;
            case "error":
                messageType = ClaudeSession.Message.Type.ERROR;
                break;
            default:
                return null;
        }

        String content = frontendMsg.has("content") ? frontendMsg.get("content").getAsString() : "";
        JsonObject raw = frontendMsg.has("raw") && frontendMsg.get("raw").isJsonObject()
            ? frontendMsg.getAsJsonObject("raw")
            : null;
        ClaudeSession.Message restored = raw != null
            ? new ClaudeSession.Message(messageType, content, raw.deepCopy())
            : new ClaudeSession.Message(messageType, content);
        MessageParser.restoreFrontendTimestamp(restored, frontendMsg);
        return restored;
    }

    /**
     * 将单条 Codex 历史消息转换为前端消息。
     * Handles both event_msg (user messages) and response_item (assistant/tool messages).
     */
    public static JsonObject convertCodexMessageToFrontend(JsonObject msg) {
        if (!msg.has("type")) {
            return null;
        }

        String type = msg.get("type").getAsString();
        JsonObject payload = msg.has("payload") && msg.get("payload").isJsonObject()
                ? msg.getAsJsonObject("payload") : null;
        if (payload == null) {
            return null;
        }

        String timestamp = msg.has("timestamp") ? msg.get("timestamp").getAsString() : null;

        if ("compacted".equals(type)) {
            return convertCompactionToFrontend(payload, timestamp, "compacted");
        }
        if ("event_msg".equals(type) && "context_compacted".equals(getStringProperty(payload, "type"))) {
            return convertCompactionToFrontend(payload, timestamp, "context_compacted");
        }

        // Handle event_msg containing user_message
        if ("event_msg".equals(type)) {
            return convertEventMsgToFrontend(payload, timestamp);
        }

        // Handle response_item (assistant messages, function calls, etc.)
        if ("response_item".equals(type)) {
            if (!payload.has("type")) {
                return null;
            }
            String payloadType = payload.get("type").getAsString();

            if ("message".equals(payloadType)) {
                return CodexMessageConverter.convertCodexMessageToFrontend(payload, timestamp);
            }
            if ("reasoning".equals(payloadType)) {
                return CodexMessageConverter.convertReasoningToFrontend(payload, timestamp);
            }
            if ("function_call".equals(payloadType)) {
                return CodexMessageConverter.convertFunctionCallToToolUse(payload, timestamp);
            }
            if ("function_call_output".equals(payloadType)) {
                return CodexMessageConverter.convertFunctionCallOutputToToolResult(payload, timestamp);
            }
            if ("custom_tool_call".equals(payloadType)) {
                return CodexMessageConverter.convertCustomToolCallToToolUse(payload, timestamp);
            }
            if ("custom_tool_call_output".equals(payloadType)) {
                return CodexMessageConverter.convertCustomToolCallOutputToToolResult(payload, timestamp);
            }
        }

        return null;
    }

    private static boolean isCompactionMessage(JsonObject message) {
        JsonObject raw = message.getAsJsonObject("raw");
        return raw != null && raw.has("isCompactSummary") && raw.get("isCompactSummary").getAsBoolean();
    }

    private static JsonObject convertCompactionToFrontend(JsonObject payload, String timestamp, String source) {
        JsonObject raw = new JsonObject();
        raw.addProperty("isCompactSummary", true);
        raw.addProperty("compactSource", source);
        JsonObject metadata = new JsonObject();
        metadata.addProperty("native", true);
        metadata.addProperty("status", "completed");
        String trigger = getStringProperty(payload, "trigger");
        if (trigger != null) {
            metadata.addProperty("trigger", trigger);
        }
        if (timestamp != null) {
            metadata.addProperty("timestamp", timestamp);
            metadata.addProperty("timestampSource", "item");
        }
        raw.add("summarizeMetadata", metadata);
        String summary = getStringProperty(payload, "message");
        if (summary == null) {
            summary = getStringProperty(payload, "summary");
        }
        JsonObject text = new JsonObject();
        text.addProperty("type", "text");
        text.addProperty("text", summary == null ? "" : summary);
        JsonArray blocks = new JsonArray();
        blocks.add(text);
        JsonObject message = new JsonObject();
        message.addProperty("role", "assistant");
        message.add("content", blocks);
        raw.add("message", message);
        JsonObject frontend = new JsonObject();
        frontend.addProperty("type", "assistant");
        frontend.addProperty("content", summary == null ? "" : summary);
        frontend.add("raw", raw);
        if (timestamp != null) {
            frontend.addProperty("timestamp", timestamp);
        }
        return frontend;
    }

    /**
     * Convert event_msg with user_message payload to frontend format.
     */
    private static JsonObject convertEventMsgToFrontend(JsonObject payload, String timestamp) {
        if (!payload.has("type") || !"user_message".equals(payload.get("type").getAsString())) {
            return null;
        }
        boolean hasLocalImages = hasLocalImages(payload);
        if (!payload.has("message") || payload.get("message").isJsonNull()) {
            if (!hasLocalImages) {
                return null;
            }
        }

        String rawContent = "";
        String content = "";
        if (payload.has("message") && !payload.get("message").isJsonNull()) {
            rawContent = payload.get("message").getAsString();
            content = CodexMessageConverter.stripSystemTags(rawContent);
        }
        JsonArray restoredImageBlocks = CodexMessageConverter.restoreCodexImagePlaceholderBlocks(rawContent);
        if ((content == null || content.isBlank()) && !hasLocalImages && restoredImageBlocks.size() == 0) {
            return null;
        }
        if (content == null) {
            content = "";
        }

        JsonObject frontendMsg = new JsonObject();
        frontendMsg.addProperty("type", "user");
        frontendMsg.addProperty("content", content);

        // Build raw structure compatible with MessageParser
        JsonObject rawObj = new JsonObject();
        JsonArray contentBlocks = buildUserMessageContentBlocks(payload, restoredImageBlocks, content);
        rawObj.add("content", contentBlocks);
        rawObj.addProperty("role", "user");
        frontendMsg.add("raw", rawObj);

        if (timestamp != null) {
            frontendMsg.addProperty("timestamp", timestamp);
        }

        return frontendMsg;
    }

    private static JsonArray buildUserMessageContentBlocks(JsonObject payload, JsonArray restoredImageBlocks, String content) {
        JsonArray contentBlocks = CodexMessageConverter.userContentBlocks(restoredImageBlocks, null);
        appendLocalImageBlocks(payload, contentBlocks);

        if (content != null && !content.isBlank()) {
            JsonObject textBlock = new JsonObject();
            textBlock.addProperty("type", "text");
            textBlock.addProperty("text", content);
            contentBlocks.add(textBlock);
        }
        return contentBlocks;
    }

    private static boolean hasLocalImages(JsonObject payload) {
        return payload.has("local_images")
            && payload.get("local_images").isJsonArray()
            && payload.getAsJsonArray("local_images").size() > 0;
    }

    private static void appendLocalImageBlocks(JsonObject payload, JsonArray contentBlocks) {
        if (!payload.has("local_images") || !payload.get("local_images").isJsonArray()) {
            return;
        }

        JsonArray localImages = payload.getAsJsonArray("local_images");
        for (JsonElement imageElement : localImages) {
            if (!imageElement.isJsonPrimitive()) {
                continue;
            }
            String imagePath = imageElement.getAsString();
            JsonObject imageBlock = createLocalImageBlock(imagePath);
            if (imageBlock != null) {
                contentBlocks.add(imageBlock);
            }
        }
    }

    static JsonObject createLocalImageBlock(String imagePath) {
        if (imagePath == null || imagePath.trim().isEmpty()) {
            return null;
        }

        try {
            // A Codex running in WSL records Linux paths; a Windows JVM only reaches those through the UNC share.
            String windowsPath = WslPathUtil.convertWslPathToWindowsUnc(imagePath);
            Path path = Path.of(windowsPath != null ? windowsPath : imagePath);
            if (!Files.isRegularFile(path)) {
                LOG.debug("[HistoryMessageInjector] Skip missing local image: " + imagePath);
                return null;
            }

            String mediaType = Files.probeContentType(path);
            if (mediaType == null || mediaType.isBlank()) {
                mediaType = guessImageMediaType(path);
            }
            if (mediaType == null || mediaType.isBlank()) {
                mediaType = "image/png";
            }

            String base64Data = Base64.getEncoder().encodeToString(Files.readAllBytes(path));
            JsonObject imageBlock = new JsonObject();
            imageBlock.addProperty("type", "image");
            imageBlock.addProperty("src", "data:" + mediaType + ";base64," + base64Data);
            imageBlock.addProperty("mediaType", mediaType);
            imageBlock.addProperty("alt", path.getFileName() != null ? path.getFileName().toString() : "image");
            return imageBlock;
        } catch (Exception e) {
            LOG.warn("[HistoryMessageInjector] Failed to restore local image from Codex history: " + imagePath, e);
            return null;
        }
    }

    private static String guessImageMediaType(Path path) {
        String fileName = path.getFileName() != null ? path.getFileName().toString().toLowerCase() : "";
        if (fileName.endsWith(".png")) {
            return "image/png";
        }
        if (fileName.endsWith(".jpg") || fileName.endsWith(".jpeg")) {
            return "image/jpeg";
        }
        if (fileName.endsWith(".gif")) {
            return "image/gif";
        }
        if (fileName.endsWith(".webp")) {
            return "image/webp";
        }
        if (fileName.endsWith(".bmp")) {
            return "image/bmp";
        }
        if (fileName.endsWith(".svg")) {
            return "image/svg+xml";
        }
        return null;
    }

    /** Prepare the start notification separately so committing a reset never serializes under the message lock. */
    private record CodexPageTransfer(String pageId, JsonObject pageInfo, String escapedStart,
                                     List<List<JsonObject>> batches) { }

    private CodexPageTransfer prepareCodexPage(String sessionId, CodexHistoryPage page, String transitionToken) {
        String pageId = UUID.randomUUID().toString();
        JsonObject info = new JsonObject();
        info.addProperty("pageId", pageId);
        info.addProperty("sessionId", sessionId);
        info.addProperty("mode", transitionToken != null || page.cursorReset ? "replace" : "prepend");
        if (transitionToken != null) {
            info.addProperty("transitionToken", transitionToken);
        }
        var batches = HistoryPayloadSplitter.partitionHistoryMessages(page.messages);
        JsonObject start = info.deepCopy();
        start.addProperty("serializedChars", batches.serializedChars());
        if (page.sequenceAtRequest != null) {
            start.addProperty("sequenceAtRequest", page.sequenceAtRequest);
        }
        return new CodexPageTransfer(pageId, info, context.escapeJs(new Gson().toJson(start)), batches.rows());
    }

    private void beginCodexPage(CodexPageTransfer transfer) {
        context.callJavaScript("beginCodexHistoryPage", transfer.escapedStart());
    }

    private void sendCodexPage(CodexPageTransfer transfer, CodexHistoryPage page) {
        Gson gson = new Gson();
        int batchCount = 0;
        int largestBatchChars = 0;
        for (List<JsonObject> batch : transfer.batches()) {
            largestBatchChars = Math.max(largestBatchChars, sendCodexHistoryPageBatch(gson, transfer.pageId(), batch, batchCount));
            batchCount++;
        }

        JsonObject pageInfo = transfer.pageInfo();
        pageInfo.addProperty("fromTurn", page.fromTurn);
        pageInfo.addProperty("toTurn", page.toTurn);
        pageInfo.addProperty("totalTurns", page.totalTurns);
        pageInfo.addProperty("hasMore", page.fromTurn > 0);
        pageInfo.addProperty("source", page.source);
        if (page.sessionTitle != null && !page.sessionTitle.isBlank()) {
            pageInfo.addProperty("sessionTitle", page.sessionTitle);
        }
        pageInfo.addProperty("partial", page.partial);
        if ("native".equals(page.source)) {
            pageInfo.add("cursor", page.cursor);
            pageInfo.add("requestCursor", page.requestCursor);
            pageInfo.addProperty("hasMore", page.partial);
        }
        pageInfo.addProperty("batchCount", batchCount);
        pageInfo.addProperty("loadedMessageCount", page.messages.size());
        pageInfo.addProperty("cursorReset", page.cursorReset);
        context.callJavaScript("completeCodexHistoryPage", context.escapeJs(gson.toJson(pageInfo)));

        LOG.info("[HistoryHandler] Injected Codex history page in " + batchCount
                + " batches, mode=" + pageInfo.get("mode").getAsString()
                + ", messages=" + page.messages.size()
                + ", largestBatchChars=" + largestBatchChars);
    }

    /** A new turn can rebind the same thread; the webview still waits on this page, so let it retry. */
    private void notifyReboundCodexPage(String sessionId, Integer beforeTurn) {
        ClaudeSession current = context.getSession();
        if (sessionId != null && current != null && "codex".equals(current.getProvider())
                && sessionId.equals(current.getSessionId())) {
            notifyCodexHistoryPageError(sessionId, beforeTurn, "Codex history changed while loading. Retry the earlier page.");
        }
    }

    private void notifyCodexHistoryPageError(String sessionId, Integer beforeTurn, String errorMessage) {
        JsonObject error = new JsonObject();
        if (sessionId != null) {
            error.addProperty("sessionId", sessionId);
        }
        if (beforeTurn != null) {
            error.addProperty("beforeTurn", beforeTurn);
        }
        error.addProperty("message", errorMessage != null ? errorMessage : "Unknown error");
        context.callJavaScript("codexHistoryPageError", context.escapeJs(new Gson().toJson(error)));
    }

    private int sendCodexHistoryPageBatch(Gson gson, String pageId, List<JsonObject> batch, int batchIndex) {
        String batchJson = gson.toJson(batch);
        String escapedBatch = JsUtils.escapeJs(batchJson);
        if (escapedBatch.length() <= HistoryPayloadSplitter.HISTORY_BATCH_TARGET_CHAR_LIMIT) {
            context.callJavaScript("appendCodexHistoryPageBatch", pageId, escapedBatch, String.valueOf(batchIndex));
            return escapedBatch.length();
        }

        String transferId = UUID.randomUUID().toString();
        int largestChunkChars = 0;
        List<String> chunks = HistoryPayloadSplitter.splitHistoryPayload(batchJson);
        for (int i = 0; i < chunks.size(); i++) {
            String escapedChunk = JsUtils.escapeJs(chunks.get(i));
            context.callJavaScript(
                    "appendCodexHistoryPageChunk",
                    pageId,
                    escapedChunk,
                    transferId,
                    String.valueOf(i == chunks.size() - 1), String.valueOf(batchIndex),
                    String.valueOf(i), String.valueOf(chunks.size()));
            largestChunkChars = Math.max(largestChunkChars, escapedChunk.length());
        }
        return largestChunkChars;
    }
}
