package com.github.claudecodegui.handler.history;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.handler.NodeJsServiceCaller;
import com.github.claudecodegui.handler.core.HandlerContext;

import com.github.claudecodegui.cache.SessionIndexCache;
import com.github.claudecodegui.cache.SessionIndexManager;
import com.github.claudecodegui.provider.common.GitRepositorySessionMatcher;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.concurrent.CompletableFuture;

/**
 * Service for loading and enhancing history data.
 * Handles loading history records, deep search (cache clear + reload),
 * and enriching data with favorites and custom titles.
 */
class HistoryLoadService {

    private static final Logger LOG = Logger.getInstance(HistoryLoadService.class);

    private final HandlerContext context;
    private final NodeJsServiceCaller nodeJsServiceCaller;

    private final HistoryReaders readers;

    HistoryLoadService(HandlerContext context, NodeJsServiceCaller nodeJsServiceCaller) {
        this(context, nodeJsServiceCaller, new HistoryReaders());
    }

    HistoryLoadService(HandlerContext context, NodeJsServiceCaller nodeJsServiceCaller, HistoryReaders readers) {
        this.readers = readers;
        this.context = context;
        this.nodeJsServiceCaller = nodeJsServiceCaller;
    }

    /**
     * Load and inject history data into the frontend (including favorite info).
     *
     * @param provider the provider identifier ("claude" or "codex")
     */
    void handleLoadHistoryData(String provider) {
        CompletableFuture.runAsync(() -> {
            LOG.info("[HistoryHandler] ========== 开始加载历史数据 ========== provider=" + provider);

            try {
                GitRepositorySessionMatcher repositoryMatcher = new GitRepositorySessionMatcher(
                        ("claude".equals(provider) || "codex".equals(provider))
                                && GitRepositorySessionMatcher.isEnabled(context.getSettingsService())
                                ? context.getProject().getBasePath() : null);
                java.util.function.Predicate<String> additionalMatch = repositoryMatcher.hasRepository() ? repositoryMatcher : null;
                // Get current project path
                String rawPath = context.resolveEffectiveWorkingDirectory();
                String nodePath = NodeDetector.getInstance().getCachedNodePath();
                String projectPath = NodeDetector.isWslPath(nodePath) ? NodeDetector.convertToWslPath(rawPath) : rawPath;
                if (projectPath == null) {
                    LOG.warn("[HistoryHandler] Project base path is null");
                    return;
                }

                String historyJson = listSessions(provider, projectPath, additionalMatch);

                // Load favorite data and merge into history data
                String activityJson = enhanceHistoryWithActivity(historyJson, provider, context.getSession(), context.getCodexSDKBridge());
                String enhancedJson = enhanceHistoryWithFavorites(activityJson, provider);
                LOG.info("[HistoryHandler] enhanceHistoryWithFavorites 完成，JSON 长度: " + enhancedJson.length());

                // Load custom titles and merge into history data
                String finalJson = enhanceHistoryWithTitles(enhancedJson);
                LOG.info("[HistoryHandler] enhanceHistoryWithTitles 完成，JSON 长度: " + finalJson.length());

                // Use Base64 encoding to avoid JavaScript string escaping issues
                JsonObject historyPayload = new Gson().fromJson(finalJson, JsonObject.class);
                historyPayload.addProperty("provider", provider);
                String base64Json = Base64.getEncoder().encodeToString(historyPayload.toString().getBytes(StandardCharsets.UTF_8));
                LOG.info("[HistoryHandler] Base64 编码完成，长度: " + base64Json.length());

                ApplicationManager.getApplication().invokeLater(() -> {
                    String jsCode = "console.log('[Backend->Frontend] Starting to inject history data');" +
                                            "if (window.setHistoryData) { " +
                                            "  try { " +
                                            "    var base64Str = '" + base64Json + "'; " +
                                            "    console.log('[Backend->Frontend] Base64 length:', base64Str.length); " +
                                            // Use TextDecoder to properly decode UTF-8 Base64 strings (avoid garbled non-ASCII characters)
                                            "    var binaryStr = atob(base64Str); " +
                                            "    var bytes = new Uint8Array(binaryStr.length); " +
                                            "    for (var i = 0; i < binaryStr.length; i++) { bytes[i] = binaryStr.charCodeAt(i); } " +
                                            "    var jsonStr = new TextDecoder('utf-8').decode(bytes); " +
                                            "    console.log('[Backend->Frontend] Decoded JSON length:', jsonStr.length); " +
                                            "    var data = JSON.parse(jsonStr); " +
                                            "    console.log('[Backend->Frontend] Parsed data, sessions:', data.sessions ? data.sessions.length : 0); " +
                                            "    window.setHistoryData(data); " +
                                            "    console.log('[Backend->Frontend] setHistoryData called successfully'); " +
                                            "  } catch(e) { " +
                                            "    console.error('[Backend->Frontend] Failed to parse/set history data:', e); " +
                                            "    window.setHistoryData({ success: false, error: '解析历史数据失败: ' + e.message }); " +
                                            "  } " +
                                            "} else { " +
                                            "  console.error('[Backend->Frontend] setHistoryData not available!'); " +
                                            "}";

                    context.executeJavaScriptQueued(jsCode);
                    LOG.info("[HistoryHandler] JavaScript 代码已注入");
                });

            } catch (Exception e) {
                LOG.error("[HistoryHandler] 加载历史数据失败: " + e.getMessage(), e);

                ApplicationManager.getApplication().invokeLater(() -> {
                    String errorMsg = context.escapeJs(e.getMessage() != null ? e.getMessage() : "未知错误");
                    String jsCode = "if (window.setHistoryData) { " +
                                            "  window.setHistoryData({ success: false, error: '" + errorMsg + "' }); " +
                                            "}";
                    context.executeJavaScriptQueued(jsCode);
                });
            }
        });
    }

    String listSessions(String provider, String projectPath, java.util.function.Predicate<String> additionalMatch) {
        var cli = HistoryReaders.resolveCli(provider);
        if (cli == null) {
            return readers.claude().getProjectDataAsJson(projectPath, additionalMatch);
        }
        return switch (cli) {
            case CODEX -> readers.codex().getSessionsForProjectAsJson(projectPath, additionalMatch);
            case DEVIN -> readers.devin().getSessionsForProjectAsJson(projectPath);
            case DSH -> readers.dsh().getSessionsForProjectAsJson(projectPath);
            case GEMINI -> readers.gemini().getSessionsForProjectAsJson(projectPath);
            case GROK -> readers.grok().getSessionsForProjectAsJson(projectPath);
            case KIMI -> readers.kimi().getSessionsForProjectAsJson(projectPath);
            case MINIMAX -> readers.minimax().getSessionsForProjectAsJson(projectPath);
            case OMP -> readers.omp().getSessionsForProjectAsJson(projectPath);
            case OPENCODE -> readers.opencode().getSessionsForProjectAsJson(projectPath);
            case PI -> readers.pi().getSessionsForProjectAsJson(projectPath);
            case ZCODE -> readers.zcode().getSessionsForProjectAsJson(projectPath);
        };
    }

    /**
     * Deep search history records.
     * Clears cache and reloads complete history from the file system.
     *
     * @param provider the provider identifier ("claude" or "codex")
     */
    void handleDeepSearchHistory(String provider) {
        String rawPath = context.resolveEffectiveWorkingDirectory();
        String nodePath = NodeDetector.getInstance().getCachedNodePath();
        String projectPath = NodeDetector.isWslPath(nodePath) ? NodeDetector.convertToWslPath(rawPath) : rawPath;
        LOG.info("[HistoryHandler] ========== 开始深度搜索 ========== provider=" + provider);

        try {
            if ("codex".equals(provider)) {
                SessionIndexCache.getInstance().clearAllCodexCache();
                SessionIndexManager.getInstance().clearAllCodexIndex();
            } else if ("grok".equals(provider)) {
                // Grok history is read live from disk; no dedicated index cache yet.
                LOG.info("[HistoryHandler] Grok deep search: reloading from ~/.grok/sessions");
            } else if ("pi".equals(provider) || "omp".equals(provider) || "opencode".equals(provider)
                    || "kimi".equals(provider) || "minimax".equals(provider) || "gemini".equals(provider)) {
                // Disk readers scan live filesystem; no dedicated index cache.
                LOG.info("[HistoryHandler] " + provider + " deep search: reloading from disk");
            } else if ("devin".equals(provider)) {
                LOG.info("[HistoryHandler] Devin deep search: reloading via ACP session/list");
            } else if ("zcode".equals(provider)) {
                // ZCode history is a live app-server query; no index cache to clear.
                LOG.info("[HistoryHandler] ZCode deep search: reloading via app-server query");
            } else if (projectPath != null) {
                SessionIndexCache.getInstance().clearProject(projectPath);
                SessionIndexManager.getInstance().clearProjectIndex("claude", projectPath);
            }

            LOG.info("[HistoryHandler] 缓存清理完成，开始重新加载历史数据...");

        } catch (Exception e) {
            LOG.warn("[HistoryHandler] 清理缓存时出错（继续加载）: " + e.getMessage());
        }

        // 3. Reload history data (using existing method)
        handleLoadHistoryData(provider);
    }

    /**
     * Mark live turns and foreign native writers before optional metadata enrichment.
     */
    static String enhanceHistoryWithActivity(String historyJson, String provider, ClaudeSession active, CodexSDKBridge bridge) {
        if (!"codex".equals(provider)) {
            return historyJson;
        }
        try {
            JsonObject history = new Gson().fromJson(historyJson, JsonObject.class);
            if (history == null) {
                return historyJson;
            }
            if (history.has("sessions") && history.get("sessions").isJsonArray()) {
                CodexHistoryActivity.markRows(history.getAsJsonArray("sessions"), "sessionId", active, bridge);
            }
            return new Gson().toJson(history);
        } catch (Exception e) {
            // Activity is only a UI hint; the deletion guard still refuses protected rows.
            LOG.warn("[HistoryHandler] Failed to mark Codex history activity: " + e.getMessage());
            return historyJson;
        }
    }

    private String enhanceHistoryWithFavorites(String historyJson, String currentProvider) {
        try {
            // Load favorite data
            String favoritesJson = nodeJsServiceCaller.callNodeJsFavoritesService("loadFavorites", "");

            // Parse history data and favorite data
            JsonObject history = new Gson().fromJson(historyJson, JsonObject.class);
            JsonObject favorites = new Gson().fromJson(favoritesJson, JsonObject.class);

            // Add favorite info and provider info to each session
            if (history.has("sessions") && history.get("sessions").isJsonArray()) {
                JsonArray sessions = history.getAsJsonArray("sessions");
                for (int i = 0; i < sessions.size(); i++) {
                    JsonObject session = sessions.get(i).getAsJsonObject();
                    String sessionId = session.get("sessionId").getAsString();

                    // Add provider info
                    session.addProperty("provider", currentProvider);

                    if (favorites.has(sessionId)) {
                        JsonObject favoriteInfo = favorites.getAsJsonObject(sessionId);
                        session.addProperty("isFavorited", true);
                        session.addProperty("favoritedAt", favoriteInfo.get("favoritedAt").getAsLong());
                    } else {
                        session.addProperty("isFavorited", false);
                    }
                }
            }

            // Also add favorite data to the history data
            history.add("favorites", favorites);

            return new Gson().toJson(history);

        } catch (Exception e) {
            LOG.warn("[HistoryHandler] 增强历史数据失败，返回原始数据: " + e.getMessage());
            return historyJson;
        }
    }

    /**
     * Enhance history data: add custom titles to each session.
     */
    private String enhanceHistoryWithTitles(String historyJson) {
        try {
            // Load title data
            String titlesJson = nodeJsServiceCaller.callNodeJsTitlesService("loadTitles");

            // Parse history data and title data
            JsonObject history = new Gson().fromJson(historyJson, JsonObject.class);
            JsonObject titles = new Gson().fromJson(titlesJson, JsonObject.class);

            // Add custom title to each session
            if (history.has("sessions") && history.get("sessions").isJsonArray()) {
                JsonArray sessions = history.getAsJsonArray("sessions");
                for (int i = 0; i < sessions.size(); i++) {
                    JsonObject session = sessions.get(i).getAsJsonObject();
                    String sessionId = session.get("sessionId").getAsString();

                    if (titles.has(sessionId)) {
                        JsonObject titleInfo = titles.getAsJsonObject(sessionId);
                        // If a custom title exists, override the original title
                        if (titleInfo.has("customTitle")) {
                            String customTitle = titleInfo.get("customTitle").getAsString();
                            session.addProperty("title", customTitle);
                            session.addProperty("hasCustomTitle", true);
                        }
                    }
                }
            }

            return new Gson().toJson(history);

        } catch (Exception e) {
            LOG.warn("[HistoryHandler] 增强标题数据失败，返回原始数据: " + e.getMessage());
            return historyJson;
        }
    }
}
