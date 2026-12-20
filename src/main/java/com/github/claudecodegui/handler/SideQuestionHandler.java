package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionExecutionState;
import com.github.claudecodegui.session.SessionSendService;
import com.github.claudecodegui.session.SessionState;
import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BooleanSupplier;

/** Keeps /btw requests and replies bound to the originating session and browser page. */
public class SideQuestionHandler extends BaseMessageHandler {
    private static final Logger LOG = Logger.getInstance(SideQuestionHandler.class);
    private static final String[] SUPPORTED_TYPES = {"ask_side_question", "cancel_side_question"};
    private final Gson gson = new Gson();
    private final ConcurrentHashMap<String, CompletableFuture<Void>> pending = new ConcurrentHashMap<>();

    public SideQuestionHandler(HandlerContext context) {
        super(context);
    }

    @Override
    public String[] getSupportedTypes() {
        return SUPPORTED_TYPES.clone();
    }

    @Override
    public boolean handle(String type, String content) {
        if (!"ask_side_question".equals(type) && !"cancel_side_question".equals(type)) {
            return false;
        }
        JsonObject request;
        try {
            request = gson.fromJson(content, JsonObject.class);
        } catch (RuntimeException malformed) {
            return true;
        }
        String id = text(request, "requestId");
        if (id == null) {
            return true;
        }
        if ("cancel_side_question".equals(type)) {
            CompletableFuture<Void> cancellation = pending.get(id);
            if (cancellation != null) {
                cancellation.complete(null);
            }
            return true;
        }

        HandlerContext.JsSender sender = context.captureJavaScriptExecutor();
        ClaudeSession session = context.getSession();
        CompletableFuture<Void> cancelled = new CompletableFuture<>();
        if (pending.putIfAbsent(id, cancelled) != null) {
            return true;
        }
        SessionExecutionState execution = session == null ? null : session.getState().getExecutionState();
        BooleanSupplier current = () -> !cancelled.isDone() && matches(session, execution, request, false);
        // Starting a cold daemon can block for seconds. Never wait on the JCEF callback thread.
        CompletableFuture.completedFuture(request)
                .thenComposeAsync(json -> dispatch(session, json, current, cancelled), ClaudeSDKBridge.claudeExecutor())
                .whenComplete((result, error) -> {
                    pending.remove(id, cancelled);
                    if (cancelled.isDone() || context.isDisposed()) {
                        return;
                    }
                    JsonObject response = result != null ? result : failure("side_question_failed");
                    if (!matches(session, execution, request, true)) {
                        response = failure("side_question_stale");
                    }
                    response.addProperty("requestId", id);
                    sender.send("window.onSideQuestionResult?.(" + gson.toJson(gson.toJson(response)) + ");");
                });
        return true;
    }

    private boolean matches(ClaudeSession session, SessionExecutionState execution, JsonObject request,
                            boolean deliveringReply) {
        if (session == null || context.isDisposed()) {
            return false;
        }
        SessionState state = session.getState();
        synchronized (state.getMessageStateLock()) {
            String originalId = text(request, "sessionId");
            // A first live turn can assign an ID while the answer is in flight.
            // Only its reply may follow that promotion. A new send needs an exact ID.
            boolean firstId = deliveringReply && originalId == null && state.getSessionId() != null
                    && execution != null && execution.currentTurn() != null;
            return context.getSession() == session && state.getExecutionState() == execution
                    && "claude".equals(state.getProvider())
                    && state.getRuntimeSessionEpoch().equals(text(request, "runtimeSessionEpoch"))
                    && (firstId || Objects.equals(state.getSessionId(), originalId))
                    && Objects.equals(state.getRuntimeSupplierId("claude"), text(request, "supplierId"));
        }
    }

    private CompletableFuture<JsonObject> dispatch(ClaudeSession session, JsonObject request,
                                                    BooleanSupplier current, CompletableFuture<Void> cancelled) {
        String question = text(request, "question");
        if (question == null) {
            return CompletableFuture.completedFuture(failure("side_question_empty"));
        }
        if (!current.getAsBoolean()) {
            return CompletableFuture.completedFuture(failure("side_question_stale"));
        }

        Boolean streaming = null;
        try {
            String path = context.getProject() != null ? context.getProject().getBasePath() : null;
            if (path != null) {
                streaming = context.getSettingsService().getStreamingEnabled(path);
            }
        } catch (java.io.IOException | RuntimeException e) {
            LOG.warn("Could not read streaming settings for /btw", e);
        }

        ClaudeSDKBridge.SideQuestion params;
        SessionState state = session.getState();
        synchronized (state.getMessageStateLock()) {
            if (!current.getAsBoolean()) {
                return CompletableFuture.completedFuture(failure("side_question_stale"));
            }
            params = new ClaudeSDKBridge.SideQuestion(question.trim(),
                    request.has("history") && request.get("history").isJsonArray() ? request.getAsJsonArray("history") : null,
                    state.getSessionId(), state.getCwd(), text(request, "model"), state.getRuntimeSessionEpoch(),
                    state.getRuntimeSupplierId("claude"),
                    SessionSendService.resolveEffectivePermissionMode("claude", null, state.getPermissionMode()),
                    SessionSendService.resolveEffectiveReasoningEffort("claude", text(request, "reasoningEffort"),
                            state.getReasoningEffort()), streaming);
        }
        return context.getClaudeSDKBridge().askSideQuestion(params, current, cancelled);
    }

    private static String text(JsonObject request, String key) {
        JsonElement value = request == null ? null : request.get(key);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString()
                && !value.getAsString().isBlank() ? value.getAsString() : null;
    }

    private static JsonObject failure(String code) {
        JsonObject result = new JsonObject();
        result.addProperty("success", false);
        result.addProperty("code", code);
        return result;
    }
}
