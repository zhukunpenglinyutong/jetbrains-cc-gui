package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.file.FileExportHandler;
import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;

import java.io.IOException;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/**
 * Service for exporting session data.
 */
class HistoryExportService {

    private static final Logger LOG = Logger.getInstance(HistoryExportService.class);

    private final HandlerContext context;
    private final Gson gson = new GsonBuilder().disableHtmlEscaping().setPrettyPrinting().create();

    private final HistoryReaders readers;

    HistoryExportService(HandlerContext context) {
        this(context, new HistoryReaders());
    }

    HistoryExportService(HandlerContext context, HistoryReaders readers) {
        this.readers = readers;
        this.context = context;
    }

    void handleExportSession(String content, String currentProvider) {
        CompletableFuture.runAsync(() -> {
            try {
                String rawPath = context.resolveEffectiveWorkingDirectory();
                String nodePath = NodeDetector.getInstance().getCachedNodePath();
                String projectPath = NodeDetector.isWslPath(nodePath) ? NodeDetector.convertToWslPath(rawPath) : rawPath;
                if (projectPath == null) {
                    LOG.warn("[HistoryHandler] Project base path is null");
                    return;
                }
                exportSession(content, currentProvider, projectPath, new FileExportHandler(context));
            } catch (Exception e) {
                LOG.warn("[HistoryHandler] Session export failed", e);
                ApplicationManager.getApplication().invokeLater(() -> {
                    String message = com.github.claudecodegui.i18n.ClaudeCodeGuiBundle.message("file.saveFailed");
                    context.executeJavaScriptQueued("if (window.addToast) window.addToast('"
                            + context.escapeJs(message) + "', 'error');");
                });
            }
        });
    }

    void exportSession(String content, String currentProvider, String projectPath, FileExportHandler files)
            throws Exception {
        JsonObject request = gson.fromJson(content, JsonObject.class);
        String sessionId = request.get("sessionId").getAsString();
        if (sessionId.isEmpty()) {
            throw new IllegalArgumentException("Missing session ID");
        }
        String title = request.get("title").getAsString();
        JsonElement rowProvider = request.get("provider");
        String provider = rowProvider == null || rowProvider.isJsonNull() ? "" : rowProvider.getAsString().trim();
        if (provider.isEmpty()) {
            provider = currentProvider == null || currentProvider.isBlank() ? "claude" : currentProvider;
        }

        JsonObject data = new JsonObject();
        data.addProperty("sessionId", sessionId);
        data.addProperty("title", title);
        data.addProperty("provider", provider);
        JsonElement messages = loadMessagesForExport(provider, sessionId, projectPath);
        if (messages == null || messages.isJsonNull()) {
            throw new IllegalStateException("Missing session messages");
        }
        data.add("messages", messages);
        files.saveJson(exportFilename(title, sessionId), gson.toJson(data));
    }

    private static String exportFilename(String title, String sessionId) {
        String invalid = "[<>:\"/\\\\|?*\\x00]";
        String name = (title.isEmpty() ? "session" : title).replaceAll(invalid, "_")
                .replaceAll("[\\p{Z}\\t-\\r\\uFEFF]+", "_");
        String prefix = sessionId.substring(0, Math.min(8, sessionId.length())).replaceAll(invalid, "_");
        return name.substring(0, Math.min(50, name.length())) + "_" + prefix + ".json";
    }

    JsonElement loadMessagesForExport(String provider, String sessionId, String projectPath) throws Exception {
        var cli = HistoryReaders.resolveCli(provider);
        if (cli == null) {
            var reader = readers.claude();
            String projectRoot = context.getProject() == null ? projectPath : context.getProject().getBasePath();
            String cwd = reader.resolveRepositoryHistoryCwd(sessionId, projectPath, projectRoot, context.getSettingsService());
            return parseMessages(reader.getSessionMessagesAsJson(cwd, sessionId));
        }
        return switch (cli) {
            case CODEX -> {
                JsonArray messages = new JsonArray();
                readers.codex().forEachExportMessage(sessionId, messages::add);
                if (messages.asList().stream().noneMatch(HistoryExportService::isCodexConversationMessage)) {
                    throw new IOException("No conversation content in Codex transcript");
                }
                yield messages;
            }
            case DSH -> toJsonArray(readers.dsh().getSessionMessages(sessionId, projectPath, () -> false));
            case GEMINI -> toJsonArray(readers.gemini().getSessionMessages(sessionId, projectPath));
            case GROK -> toJsonArray(readers.grok().getSessionMessages(sessionId, projectPath));
            case KIMI -> toJsonArray(readers.kimi().getSessionMessages(sessionId, projectPath));
            case MINIMAX -> toJsonArray(readers.minimax().getSessionMessages(sessionId, projectPath));
            case OMP -> toJsonArray(readers.omp().getSessionMessages(sessionId, projectPath));
            case OPENCODE -> toJsonArray(readers.opencode().getSessionMessages(sessionId, projectPath));
            case PI -> toJsonArray(readers.pi().getSessionMessages(sessionId, projectPath));
            case ZCODE -> toJsonArray(readers.zcode().getSessionMessages(sessionId, projectPath));
        };
    }

    private static boolean isCodexConversationMessage(JsonElement entry) {
        JsonObject record = entry.getAsJsonObject();
        JsonObject payload = record.getAsJsonObject("payload");
        if (payload == null || !payload.has("type") || !payload.get("type").isJsonPrimitive()) {
            return false;
        }
        String type = payload.get("type").getAsString();
        String kind = record.get("type").getAsString();
        if ("event_msg".equals(kind) && ("user_message".equals(type) || "agent_message".equals(type))) {
            return hasContent(payload.get("message")) || hasContent(payload.get("images"));
        }
        if ("response_item".equals(kind) && "message".equals(type) && payload.has("role")) {
            String role = payload.get("role").getAsString();
            return ("user".equals(role) || "assistant".equals(role)) && hasContent(payload.get("content"));
        }
        return false;
    }

    private static boolean hasContent(JsonElement value) {
        if (value == null || value.isJsonNull()) {
            return false;
        }
        if (value.isJsonArray()) {
            return value.getAsJsonArray().asList().stream().anyMatch(HistoryExportService::hasContent);
        }
        if (value.isJsonObject()) {
            JsonObject block = value.getAsJsonObject();
            return hasContent(block.get("text")) || hasContent(block.get("image_url"));
        }
        return value.getAsJsonPrimitive().isString() && !value.getAsString().isBlank();
    }

    private static JsonElement parseMessages(String json) {
        return JsonParser.parseString(json != null ? json : "[]");
    }

    private JsonElement toJsonArray(List<JsonObject> messages) {
        if (messages == null || messages.isEmpty()) {
            return new JsonArray();
        }
        JsonArray array = new JsonArray();
        for (JsonObject message : messages) {
            if (message != null) {
                array.add(message);
            }
        }
        return array;
    }
}
