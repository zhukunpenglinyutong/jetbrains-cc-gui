package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.service.CodexSubscriptionQuotaService;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;

import java.util.concurrent.CompletableFuture;
import java.util.function.Supplier;

/**
 * Answers Codex subscription quota requests from the provider menu and the input bar.
 *
 * <p>Replies are queued for the page that asked, so an asynchronous probe that
 * finishes after a reload cannot deliver one page's quota to another.
 */
public class CodexSubscriptionQuotaHandler {

    private static final Logger LOG = Logger.getInstance(CodexSubscriptionQuotaHandler.class);

    private final HandlerContext context;
    private final Supplier<CompletableFuture<JsonObject>> fetchQuota;

    /** Creates the quota handler for a Webview. */
    public CodexSubscriptionQuotaHandler(HandlerContext context) {
        this(context, () -> ApplicationManager.getApplication().getService(CodexSubscriptionQuotaService.class).getQuotaSnapshot());
    }

    CodexSubscriptionQuotaHandler(HandlerContext context, Supplier<CompletableFuture<JsonObject>> fetchQuota) {
        this.context = context;
        this.fetchQuota = fetchQuota;
    }

    /**
     * Sends the snapshot to the requesting page.
     *
     * <p>The request ID rides back on the reply so a poll that expires cannot
     * overwrite a binding that has since been replaced. A request without an ID
     * keeps the untagged form.
     *
     * @param requestId opaque ID echoed from the WebView request; may be empty
     */
    public void handleGetCodexSubscriptionQuota(String requestId) {
        HandlerContext.JsSender reply = this.context.captureJavaScriptExecutor();
        this.fetchQuota.get()
                .thenAccept(payload -> sendPayload(reply, payload, requestId))
                .exceptionally(e -> {
                    // Keep the original failure reason when the asynchronous probe wraps it.
                    Throwable cause = e.getCause() != null ? e.getCause() : e;
                    LOG.warn("[CodexSubscriptionQuotaHandler] Failed to load quota: " + cause.getMessage());
                    sendPayload(reply, CodexSubscriptionQuotaService.buildUnavailablePayload(cause.getMessage(), System.currentTimeMillis()), requestId);
                    return null;
                });
    }

    private static void sendPayload(HandlerContext.JsSender reply, JsonObject payload, String requestId) {
        // The payload travels as a JSON string literal so quotes and newlines survive JS parsing.
        String payloadArgument = new JsonPrimitive(payload.toString()).toString();
        String idArgument = requestId == null || requestId.isEmpty() ? "" : ", " + new JsonPrimitive(requestId);
        reply.send("window.updateCodexSubscriptionQuota?.(" + payloadArgument + idArgument + ");");
    }
}
