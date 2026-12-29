package com.github.claudecodegui.handler;

import com.github.claudecodegui.cli.CliStatusDetector;
import com.github.claudecodegui.cli.CliToolId;
import com.github.claudecodegui.cli.CliToolStatus;
import com.github.claudecodegui.dependency.CliUpdateChecker;
import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.codex.CodexCliNoticeHistory;
import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.util.concurrency.AppExecutorUtil;

import java.util.Collections;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.concurrent.CompletableFuture;

/**
 * Frontend bridge for CLI install/version detection (Settings → CLI tab).
 *
 * <p>Messages:
 * <ul>
 *   <li>{@code get_cli_status:} — probe all known CLIs, push {@code window.updateCliStatus}</li>
 *   <li>{@code check_cli_update:} — check one CLI, push {@code window.onCliUpdateCheck}</li>
 *   <li>{@code install_cli_update:} — apply a previously offered Codex cask update after a user action</li>
 *   <li>{@code codex_cli_notice_shown:} — remember a visible compatibility warning</li>
 * </ul>
 */
public class CliStatusHandler extends BaseMessageHandler {

    private static final Logger LOG = Logger.getInstance(CliStatusHandler.class);

    private static final CliUpdateChecker UPDATES = new CliUpdateChecker();

    private static final Set<HandlerContext> WINDOWS = Collections.newSetFromMap(new WeakHashMap<>());
    private volatile CliUpdateChecker.Result codexOffer;

    private record UpdateRequest(String id, String requestId, boolean manual, String currentVersion, String latestVersion) {}

    private static final String[] SUPPORTED_TYPES = {
            "get_cli_status", "check_cli_update", "install_cli_update", "codex_cli_notice_shown",
    };

    private final Gson gson = new Gson();

    public CliStatusHandler(HandlerContext context) {
        super(context);
        synchronized (WINDOWS) {
            WINDOWS.add(context);
        }
    }

    @Override
    public String[] getSupportedTypes() {
        return SUPPORTED_TYPES.clone();
    }

    @Override
    public boolean handle(String type, String content) {
        if ("codex_cli_notice_shown".equals(type)) {
            CodexCliNoticeHistory.record(content);
            return true;
        }
        if ("check_cli_update".equals(type) || "install_cli_update".equals(type)) {
            handleUpdate(content, "install_cli_update".equals(type));
            return true;
        }
        if (!"get_cli_status".equals(type)) {
            return false;
        }
        handleGetStatus();
        return true;
    }

    private void handleUpdate(String content, boolean install) {
        UpdateRequest request;
        try {
            request = gson.fromJson(content, UpdateRequest.class);
        } catch (RuntimeException ignored) {
            return;
        }
        if (request == null || request.requestId() == null || request.requestId().length() > 100) {
            return;
        }
        CliToolId tool = CliToolId.fromId(request.id());
        if (tool == null) {
            return;
        }
        if (install) {
            installUpdate(tool, request);
            return;
        }
        CompletableFuture.supplyAsync(() -> UPDATES.check(tool, request.manual()), AppExecutorUtil.getAppExecutorService())
                .whenComplete((result, error) -> {
                    if (error != null) {
                        LOG.debug("[CliStatusHandler] CLI update check failed", error);
                    }
                    if (tool == CliToolId.CODEX && result != null) {
                        codexOffer = result;
                    }
                    JsonObject reply = new JsonObject();
                    reply.addProperty("id", tool.getId());
                    reply.addProperty("requestId", request.requestId());
                    reply.add("result", gson.toJsonTree(result));
                    String json = gson.toJson(reply);
                    ApplicationManager.getApplication().invokeLater(() ->
                            callJavaScript("window.onCliUpdateCheck", escapeJs(json)));
                });
    }

    private boolean codexBusy() {
        if (context.isDisposed()) {
            return true;
        }
        synchronized (WINDOWS) {
            for (HandlerContext window : WINDOWS) {
                if (window.isDisposed()) {
                    continue;
                }
                var session = window.getSession();
                if (session != null && "codex".equals(session.getProvider())
                        && (session.isBusy() || session.isLoading() || session.getState().getExecutionState().hasLiveTurn())) {
                    return true;
                }
            }
        }
        return false;
    }

    private void installUpdate(CliToolId tool, UpdateRequest request) {
        CliUpdateChecker.Result offer = codexOffer;
        if (tool != CliToolId.CODEX || offer == null || !offer.currentVersion().equals(request.currentVersion())
                || !offer.latestVersion().equals(request.latestVersion())) {
            sendProgress(request, "changed", null);
            return;
        }
        CompletableFuture.supplyAsync(() -> UPDATES.installCodex(offer, this::codexBusy,
                        phase -> sendProgress(request, phase, null)), AppExecutorUtil.getAppExecutorService())
                .whenComplete((result, error) -> {
                    if (error != null) {
                        LOG.debug("[CliStatusHandler] CLI upgrade failed", error);
                        sendProgress(request, "failed", null);
                        return;
                    }
                    sendProgress(request, result.status(), result.version());
                });
    }

    private void sendProgress(UpdateRequest request, String status, String version) {
        JsonObject reply = new JsonObject();
        reply.addProperty("id", request.id());
        reply.addProperty("requestId", request.requestId());
        reply.addProperty("status", status);
        reply.addProperty("version", version);
        String json = gson.toJson(reply);
        ApplicationManager.getApplication().invokeLater(() -> {
            if (!context.isDisposed()) {
                callJavaScript("window.onCliUpdateInstall", escapeJs(json));
            }
        });
    }

    private void handleGetStatus() {
        CompletableFuture.runAsync(() -> {
            try {
                Map<String, CliToolStatus> statuses = CliStatusDetector.detectAll();
                JsonObject payload = new JsonObject();
                for (Map.Entry<String, CliToolStatus> entry : statuses.entrySet()) {
                    payload.add(entry.getKey(), toJson(entry.getValue()));
                }
                String json = gson.toJson(payload);
                ApplicationManager.getApplication().invokeLater(() ->
                        callJavaScript("window.updateCliStatus", escapeJs(json))
                );
            } catch (Exception e) {
                LOG.error("[CliStatusHandler] Failed to detect CLI status: " + e.getMessage(), e);
                JsonObject error = new JsonObject();
                error.addProperty("error", e.getMessage() != null ? e.getMessage() : "unknown error");
                String json = gson.toJson(error);
                ApplicationManager.getApplication().invokeLater(() ->
                        callJavaScript("window.updateCliStatus", escapeJs(json))
                );
            }
        }, AppExecutorUtil.getAppExecutorService()).exceptionally(ex -> {
            LOG.error("[CliStatusHandler] Unexpected error: " + ex.getMessage(), ex);
            return null;
        });
    }

    private JsonObject toJson(CliToolStatus status) {
        JsonObject obj = new JsonObject();
        obj.addProperty("id", status.getId());
        obj.addProperty("name", status.getName());
        obj.addProperty("binaryName", status.getBinaryName());
        obj.addProperty("installed", status.isInstalled());
        if (status.getVersion() != null) {
            obj.addProperty("version", status.getVersion());
        }
        if (status.getPath() != null) {
            obj.addProperty("path", status.getPath());
        }
        if (status.getError() != null) {
            obj.addProperty("error", status.getError());
        }
        return obj;
    }
}
