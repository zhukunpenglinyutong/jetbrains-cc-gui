package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.history.CodexHistoryActivity;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.skill.SlashCommandRegistry;
import com.github.claudecodegui.util.JsUtils;
import com.github.claudecodegui.provider.common.GitRepositorySessionMatcher;
import com.google.gson.JsonArray;
import com.intellij.util.concurrency.AppExecutorUtil;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.stream.Stream;

/** Routes native Codex history and catalog reads through app-server. */
public class CodexNativeDataHandler extends BaseMessageHandler {

    private static final Logger LOG = Logger.getInstance(CodexNativeDataHandler.class);
    private static final Gson GSON = new Gson();
    private static final String SCAN_SKILLS = "codex_scan_skills";
    private static final Map<String, String> METHODS = Map.of(
            "codex_native_list_threads", "codex.listThreads",
            "codex_native_list_threads_page", "codex.listThreads",
            "codex_native_count_thread_messages", "codex.countThreadMessages",
            "codex_native_read_thread", "codex.readThread",
            "codex_native_list_models", "codex.listModels",
            "codex_native_list_skills", "codex.listSkills",
            "codex_native_mcp_status", "codex.getMcpStatus",
            "codex_native_mcp_reload", "codex.reloadMcp"
    );

    /** Creates a native data handler for one chat window. */
    public CodexNativeDataHandler(HandlerContext context) {
        super(context);
    }

    @Override
    public String[] getSupportedTypes() {
        return Stream.concat(METHODS.keySet().stream(), Stream.of(SCAN_SKILLS)).toArray(String[]::new);
    }

    @Override
    public boolean handle(String type, String content) {
        if (SCAN_SKILLS.equals(type)) {
            scanSkills(stringValue(parseObject(content), "requestId"));
            return true;
        }
        String method = METHODS.get(type);
        if (method == null) {
            return false;
        }
        JsonObject payload = parseObject(content);
        ClaudeSession session = this.context.getSession();
        String channelId = nonEmpty(stringValue(payload, "channelId"),
                session == null ? null : session.getChannelId());
        String cwd = nonEmpty(stringValue(payload, "cwd"),
                session == null ? null : session.getCwd());
        boolean cwdExplicit = session != null && session.getState().isCodexCwdExplicit();
        String threadId = nonEmpty(stringValue(payload, "threadId"),
                session == null ? null : session.getSessionId());
        JsonObject params = payload != null && payload.has("params") && payload.get("params").isJsonObject()
                ? payload.getAsJsonObject("params") : payload == null ? new JsonObject() : payload.deepCopy();
        if (payload != null) {
            params.remove("channelId");
            params.remove("cwd");
            params.remove("threadId");
            params.remove("append");
            params.remove("requestId");
        }
        CodexSDKBridge bridge = this.context.getCodexSDKBridge();
        if (bridge == null) {
            JsonObject failure = error("Codex bridge is unavailable");
            if (payload != null && payload.has("requestId")) {
                failure.add("requestId", payload.get("requestId").deepCopy());
            }
            this.publish(type, failure);
            return true;
        }
        boolean matchRepository = "codex.listThreads".equals(method)
                && GitRepositorySessionMatcher.isEnabled(this.context.getSettingsService());
        String projectPath = this.context.getProject() == null ? cwd : this.context.getProject().getBasePath();
        String historyRoot = nonEmpty(this.context.resolveEffectiveWorkingDirectory(), projectPath);
        if (matchRepository) {
            params.add("projectPath", new JsonArray());
        }
        CompletableFuture<JsonObject> result = bridge.readCodexNative(
                method, channelId, cwd, threadId, params);
        if (matchRepository) {
            result = result.thenApplyAsync(response -> new GitRepositorySessionMatcher(projectPath)
                    .filterNativeThreads(response, historyRoot), AppExecutorUtil.getAppExecutorService());
        }
        result.whenComplete((response, failure) -> {
            JsonObject output = response == null ? new JsonObject() : response.deepCopy();
            if (payload != null && payload.has("requestId")) {
                output.add("requestId", payload.get("requestId").deepCopy());
            }
            output.addProperty("cwd", cwd);
            if ("codex.listSkills".equals(method)) {
                output.addProperty("cwdExplicit", cwdExplicit);
            }
            if (failure != null) {
                output.addProperty("error", failure.getMessage() == null
                        ? "Native Codex request failed" : failure.getMessage());
            }
            if ("codex.listThreads".equals(method)) {
                this.markThreadActivity(output, bridge);
            }
            publish(type, output);
        });
        return true;
    }

    /** Local fallback only. Never use a page-supplied directory for the filesystem scan. */
    private void scanSkills(String requestId) {
        ClaudeSession session = context.getSession();
        if (requestId == null || requestId.isBlank() || session == null || !"codex".equals(session.getProvider())) {
            return;
        }
        HandlerContext.JsSender sender = context.captureJavaScriptExecutor();
        SkillScan scan = new SkillScan(session);
        CompletableFuture.runAsync(() -> {
            if (context.isDisposed() || !scan.isCurrent(context.getSession())) {
                return;
            }
            String cwd = scan.cwd() != null ? scan.cwd() : context.resolveEffectiveWorkingDirectory();
            var commands = SlashCommandRegistry.getCodexSkills(cwd);
            if (context.isDisposed() || !scan.isCurrent(context.getSession())) {
                return;
            }
            JsonObject reply = new JsonObject();
            reply.addProperty("requestId", requestId);
            reply.add("commands", GSON.toJsonTree(commands));
            sender.send(JsUtils.buildJsCall("window.updateDollarCommands", JsUtils.escapeJs(GSON.toJson(reply))));
        }, AppExecutorUtil.getAppExecutorService()).exceptionally(error -> {
            LOG.warn("Failed to scan Codex skills", error);
            return null;
        });
    }

    record SkillScan(ClaudeSession session, String cwd, String epoch) {
        SkillScan(ClaudeSession session) {
            this(session, session.getCwd(), session.getRuntimeSessionEpoch());
        }

        boolean isCurrent(ClaudeSession current) {
            return current == session && "codex".equals(current.getProvider())
                    && Objects.equals(cwd, current.getCwd()) && Objects.equals(epoch, current.getRuntimeSessionEpoch());
        }
    }

    /**
     * Native thread status only covers this window's app-server. Writers held by
     * other windows come from the shared owner registry, as in legacy history.
     */
    private void markThreadActivity(JsonObject output, CodexSDKBridge bridge) {
        if (!output.has("data") || !output.get("data").isJsonArray()) {
            return;
        }
        try {
            CodexHistoryActivity.markRows(output.getAsJsonArray("data"), "id", this.context.getSession(), bridge);
        } catch (Exception e) {
            // Activity is only a UI hint; the deletion guard still refuses protected rows.
            LOG.debug("[CodexNativeData] Failed to mark thread activity: " + e.getMessage());
        }
    }

    private void publish(String requestType, JsonObject response) {
        JsonObject envelope = response == null ? new JsonObject() : response.deepCopy();
        envelope.addProperty("requestType", requestType);
        envelope.addProperty("source", "native");
        callJavaScript("onCodexNativeData", escapeJs(GSON.toJson(envelope)));
    }

    private static JsonObject parseObject(String content) {
        try {
            return content == null || content.trim().isEmpty()
                    ? new JsonObject() : GSON.fromJson(content, JsonObject.class);
        } catch (Exception exception) {
            LOG.debug("[CodexNativeData] Invalid request: " + exception.getMessage());
            return null;
        }
    }

    private static String stringValue(JsonObject object, String name) {
        return object != null && object.has(name) && !object.get(name).isJsonNull()
                ? object.get(name).getAsString() : null;
    }

    private static String nonEmpty(String preferred, String fallback) {
        return preferred == null || preferred.trim().isEmpty() ? fallback : preferred;
    }

    private static JsonObject error(String message) {
        JsonObject result = new JsonObject();
        result.addProperty("error", message);
        return result;
    }
}
