package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.session.ClaudeSession;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;

/**
 * Side question (/btw) handler.
 * Forwards a side question to the active Claude runtime and returns the answer
 * to the floating panel without touching the main conversation transcript.
 */
public class SideQuestionHandler extends BaseMessageHandler {

    private static final Logger LOG = Logger.getInstance(SideQuestionHandler.class);
    private final Gson gson = new Gson();

    private static final String[] SUPPORTED_TYPES = {"ask_side_question"};

    public SideQuestionHandler(HandlerContext context) {
        super(context);
    }

    @Override
    public String[] getSupportedTypes() {
        return SUPPORTED_TYPES.clone();
    }

    @Override
    public boolean handle(String type, String content) {
        if ("ask_side_question".equals(type)) {
            handleAskSideQuestion(content);
            return true;
        }
        return false;
    }

    private void handleAskSideQuestion(String content) {
        String requestId = null;
        try {
            JsonObject request = content != null && !content.isEmpty()
                    ? gson.fromJson(content, JsonObject.class)
                    : null;
            if (request == null) {
                return;
            }
            requestId = getString(request, "requestId");
            final String finalRequestId = requestId;
            String question = getString(request, "question");
            if (question == null || question.trim().isEmpty()) {
                callSideQuestionError("Side question requires a non-empty question.", finalRequestId);
                return;
            }

            String sessionId = getString(request, "sessionId");
            String cwd = getString(request, "cwd");
            String model = getString(request, "model");
            String runtimeSessionEpoch = getString(request, "runtimeSessionEpoch");
            JsonArray history = request.has("history") && request.get("history").isJsonArray()
                    ? request.getAsJsonArray("history")
                    : null;

            ClaudeSession session = this.context.getSession();
            if (sessionId == null || sessionId.isEmpty()) {
                sessionId = session != null ? session.getSessionId() : null;
            }
            if (cwd == null || cwd.isEmpty()) {
                cwd = session != null ? session.getCwd() : null;
            }
            if (runtimeSessionEpoch == null || runtimeSessionEpoch.isEmpty()) {
                runtimeSessionEpoch = session != null ? session.getRuntimeSessionEpoch() : null;
            }

            this.context.getClaudeSDKBridge()
                    .askSideQuestion(question.trim(), history, sessionId, cwd, model, runtimeSessionEpoch)
                    .thenAccept(result -> ApplicationManager.getApplication().invokeLater(() -> {
                        try {
                            JsonObject response = result != null ? result.deepCopy() : new JsonObject();
                            if (!response.has("success")) {
                                response.addProperty("success", false);
                                response.addProperty("error", "No response received");
                            }
                            if (finalRequestId != null && !finalRequestId.isEmpty()) {
                                response.addProperty("requestId", finalRequestId);
                            }
                            callJavaScript("onSideQuestionResult", escapeJs(this.gson.toJson(response)));
                        } catch (Exception e) {
                            LOG.error("[SideQuestionHandler] Failed to send result to frontend", e);
                            callSideQuestionError("Failed to process side question result", finalRequestId);
                        }
                    }))
                    .exceptionally(ex -> {
                        LOG.error("[SideQuestionHandler] askSideQuestion failed", ex);
                        ApplicationManager.getApplication().invokeLater(() -> callSideQuestionError(
                                "Failed to ask side question: " + ex.getMessage(), finalRequestId));
                        return null;
                    });
        } catch (Exception e) {
            LOG.error("[SideQuestionHandler] Unexpected error", e);
            final String finalRequestId = requestId;
            ApplicationManager.getApplication().invokeLater(() -> callSideQuestionError(
                    "Unexpected error: " + e.getMessage(), finalRequestId));
        }
    }

    private static String getString(JsonObject object, String key) {
        if (object == null || !object.has(key)) {
            return null;
        }
        JsonElement element = object.get(key);
        if (element == null || element.isJsonNull() || !element.isJsonPrimitive()) {
            return null;
        }
        return element.getAsString();
    }

    private void callSideQuestionError(String message, String requestId) {
        JsonObject response = new JsonObject();
        response.addProperty("success", false);
        response.addProperty("error", message);
        if (requestId != null && !requestId.isEmpty()) {
            response.addProperty("requestId", requestId);
        }
        callJavaScript("onSideQuestionResult", escapeJs(this.gson.toJson(response)));
    }
}
