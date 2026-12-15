package com.github.claudecodegui.handler.provider;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import java.util.concurrent.CompletableFuture;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/** Delivers an asynchronous CLI quota snapshot only to the page that requested it. */
public class PlanUsageRequestHandler extends BaseMessageHandler {

    private static final Pattern REQUEST_ID = Pattern.compile("[0-9]{1,16}");
    private final String dispatchType;
    private final String callback;
    private final Supplier<CompletableFuture<JsonObject>> fetchQuota;

    /** Binds a fixed dispatch type and frontend callback to a quota reader. */
    public PlanUsageRequestHandler(HandlerContext context, String dispatchType, String callback, Supplier<CompletableFuture<JsonObject>> fetchQuota) {
        super(context);
        this.dispatchType = dispatchType;
        this.callback = callback;
        this.fetchQuota = fetchQuota;
    }

    @Override
    public String[] getSupportedTypes() {
        return new String[]{this.dispatchType};
    }

    /** Schedules a quota query and echoes the request ID so a reopened panel cannot accept an old reply. */
    @Override
    public boolean handle(String type, String content) {
        if (!this.dispatchType.equals(type)) {
            return false;
        }
        if (this.isContextDisposed() || content == null || !REQUEST_ID.matcher(content).matches()) {
            return true;
        }
        HandlerContext.JsSender reply = this.context.captureJavaScriptExecutor();
        this.fetchQuota.get().whenComplete((quota, error) -> {
            if (this.isContextDisposed()) {
                return;
            }
            if (error != null || quota == null) {
                quota = new JsonObject();
                quota.addProperty("status", "unavailable");
                quota.addProperty("reasonCode", "query_failed");
            }
            reply.send(this.callback + "?.(" + new JsonPrimitive(content) + ", " + new JsonPrimitive(quota.toString()) + ");");
        });
        return true;
    }

    private boolean isContextDisposed() {
        return this.context == null
                || this.context.isDisposed()
                || (this.context.getProject() != null && this.context.getProject().isDisposed());
    }
}
