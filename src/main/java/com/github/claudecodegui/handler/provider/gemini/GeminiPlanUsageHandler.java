package com.github.claudecodegui.handler.provider.gemini;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.gemini.GeminiPlanUsageService;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import java.util.concurrent.CompletableFuture;
import java.util.function.Function;
import java.util.regex.Pattern;

/** Delivers the Antigravity quota snapshot to the page that requested it. */
public class GeminiPlanUsageHandler extends BaseMessageHandler {

    static final String DISPATCH_TYPE = "get_gemini_plan_usage";
    static final String RETRY_TYPE = "retry_gemini_plan_usage";
    static final String GEMINI_PLAN_USAGE_CALLBACK = "window.updateGeminiPlanUsage";
    private static final Pattern REQUEST_ID = Pattern.compile("[0-9]{1,16}");
    private final Function<Boolean, CompletableFuture<JsonObject>> fetchQuota;

    /** Creates the quota request handler for the given chat window. */
    public GeminiPlanUsageHandler(HandlerContext context) {
        this(context, GeminiPlanUsageService::requestPlanUsage);
    }

    GeminiPlanUsageHandler(HandlerContext context, Function<Boolean, CompletableFuture<JsonObject>> fetchQuota) {
        super(context);
        this.fetchQuota = fetchQuota;
    }

    /** Returns the dispatch types used by the Antigravity quota panel. */
    @Override
    public String[] getSupportedTypes() {
        return new String[]{DISPATCH_TYPE, RETRY_TYPE};
    }

    /** Schedules a quota query and echoes the request ID so a reopened panel cannot accept an old reply. */
    @Override
    public boolean handle(String type, String content) {
        boolean manualRetry = RETRY_TYPE.equals(type);
        if (!manualRetry && !DISPATCH_TYPE.equals(type)) {
            return false;
        }
        if (this.isContextDisposed() || content == null || !REQUEST_ID.matcher(content).matches()) {
            return true;
        }
        HandlerContext.JsSender reply = this.context.captureJavaScriptExecutor();
        // A hidden IDE tab can keep a visible JCEF document. Defer its read
        // without caching a failure for the active tab.
        if (!manualRetry && !this.context.isActiveContent()) {
            sendQuota(reply, content, unavailable("inactive"));
            return true;
        }
        this.fetchQuota.apply(manualRetry).whenComplete((quota, error) -> {
            if (this.isContextDisposed()) {
                return;
            }
            sendQuota(reply, content, error != null || quota == null ? unavailable("query_failed") : quota);
        });
        return true;
    }

    private static void sendQuota(HandlerContext.JsSender reply, String id, JsonObject quota) {
        reply.send(GEMINI_PLAN_USAGE_CALLBACK + "?.(" + new JsonPrimitive(id) + ", " + new JsonPrimitive(quota.toString()) + ");");
    }

    private static JsonObject unavailable(String reason) {
        JsonObject quota = new JsonObject();
        quota.addProperty("status", "unavailable");
        quota.addProperty("reasonCode", reason);
        return quota;
    }

    private boolean isContextDisposed() {
        return this.context == null
                || this.context.isDisposed()
                || (this.context.getProject() != null && this.context.getProject().isDisposed());
    }
}
