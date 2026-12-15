package com.github.claudecodegui.handler.provider.gemini;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.provider.PlanUsageRequestHandler;
import com.github.claudecodegui.provider.gemini.GeminiPlanUsageService;
import com.google.gson.JsonObject;

import java.util.concurrent.CompletableFuture;
import java.util.function.Supplier;

/** Delivers the Antigravity quota snapshot to the requesting chat window. */
public class GeminiPlanUsageHandler extends PlanUsageRequestHandler {

    /** Creates the quota request handler for the given chat window. */
    public GeminiPlanUsageHandler(HandlerContext context) {
        this(context, GeminiPlanUsageService::requestPlanUsage);
    }

    GeminiPlanUsageHandler(HandlerContext context, Supplier<CompletableFuture<JsonObject>> fetchQuota) {
        super(context, "get_gemini_plan_usage", "window.updateGeminiPlanUsage", fetchQuota);
    }
}
