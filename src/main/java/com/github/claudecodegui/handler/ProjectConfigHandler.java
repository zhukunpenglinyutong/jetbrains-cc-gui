package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;

import com.github.claudecodegui.skill.OmpSlashCommandService;
import com.github.claudecodegui.skill.SlashCommandRegistry;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.ui.editor.SelectionFloatingToolbarController;
import com.github.claudecodegui.action.SendShortcutSync;
import com.github.claudecodegui.util.FontConfigService;
import com.github.claudecodegui.util.ThemeConfigService;
import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.fileChooser.FileChooser;
import com.intellij.openapi.fileChooser.FileChooserDescriptor;
import com.intellij.openapi.vfs.LocalFileSystem;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.ui.jcef.JBCefBrowser;
import com.intellij.util.messages.MessageBusConnection;
import org.cef.browser.CefBrowser;

import java.io.IOException;
import java.lang.reflect.Method;
import java.util.concurrent.CompletableFuture;
import java.util.function.DoubleConsumer;
import java.util.function.DoubleSupplier;

/**
 * Handles project-level configuration: working directory, streaming, sandbox mode,
 * auto-open file, send shortcut, commit prompt, IDE theme, editor font config, and usage statistics.
 */
public class ProjectConfigHandler {

    private static final Logger LOG = Logger.getInstance(ProjectConfigHandler.class);
    static final String SEND_SHORTCUT_PROPERTY_KEY = "claude.code.send.shortcut";
    // CEF zoom levels are logarithmic; anything this small is indistinguishable from 100%.
    private static final double PAGE_ZOOM_EPSILON = 0.0001;

    private final HandlerContext context;
    private final CodemossSettingsService settingsService;
    private final Gson gson = new Gson();
    private final java.util.function.Consumer<Runnable> uiDispatcher;
    private MessageBusConnection toolbarConnection;
    private boolean disposed;

    public ProjectConfigHandler(HandlerContext context) {
        this(context, callback -> ApplicationManager.getApplication().invokeLater(callback));
    }

    ProjectConfigHandler(HandlerContext context, java.util.function.Consumer<Runnable> uiDispatcher) {
        this.context = context;
        this.settingsService = context.getSettingsService();
        this.uiDispatcher = uiDispatcher;
    }

    synchronized void dispose() {
        disposed = true;
        if (toolbarConnection != null) {
            toolbarConnection.disconnect();
            toolbarConnection = null;
        }
    }

    // ---- Internal helpers --------------------------------------------------

    @FunctionalInterface
    private interface ThrowingJsonSupplier { JsonElement get() throws Exception; }

    @FunctionalInterface
    private interface ThrowingBooleanConsumer { void accept(boolean value) throws Exception; }

    @FunctionalInterface
    private interface ThrowingProjectBooleanConsumer { void accept(String projectPath, boolean value) throws Exception; }

    private void pushJson(String jsCallback, JsonElement payload) {
        String json = gson.toJson(payload);
        Runnable callback = () -> context.callJavaScript(jsCallback, context.escapeJs(json));
        uiDispatcher.accept(callback);
    }

    private void showError(String message) {
        ApplicationManager.getApplication().invokeLater(() ->
            context.callJavaScript("window.showError", context.escapeJs(message)));
    }

    private void showSuccess(String message) {
        ApplicationManager.getApplication().invokeLater(() ->
            context.callJavaScript("window.showSuccess", context.escapeJs(message)));
    }

    private static JsonObject jsonOf(String key, boolean value) {
        JsonObject obj = new JsonObject();
        obj.addProperty(key, value);
        return obj;
    }

    private static JsonObject jsonOf(String key, String value) {
        JsonObject obj = new JsonObject();
        obj.addProperty(key, value);
        return obj;
    }

    private static JsonObject jsonOf(String key, int value) {
        JsonObject obj = new JsonObject();
        obj.addProperty(key, value);
        return obj;
    }

    /** Run a getter and push the JSON payload; on error, push {@code fallback} so the UI always gets a response. */
    private void respondWithJson(String jsCallback, ThrowingJsonSupplier producer, JsonElement fallback,
                                 String errorLogMessage) {
        try {
            pushJson(jsCallback, producer.get());
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] " + errorLogMessage + "; errorClass="
                    + e.getClass().getSimpleName(), e);
            if (fallback != null) {
                pushJson(jsCallback, fallback);
            }
        }
    }

    private boolean readBoolean(JsonObject json, String field, boolean defaultValue) {
        if (json == null || !json.has(field) || json.get(field).isJsonNull()) { return defaultValue; }
        return json.get(field).getAsBoolean();
    }

    private String readString(JsonObject json, String field, String defaultValue) {
        if (json == null || !json.has(field) || json.get(field).isJsonNull()) { return defaultValue; }
        return json.get(field).getAsString();
    }

    /** Standard boolean-toggle setter: parse one field, apply mutation, log, echo back via {@code jsCallback}. */
    private void handleBooleanToggle(String content, String field, boolean defaultValue,
                                     String logLabel, ThrowingBooleanConsumer mutation,
                                     String jsCallback, String errorMessage) {
        try {
            JsonObject json = gson.fromJson(content, JsonObject.class);
            boolean enabled = readBoolean(json, field, defaultValue);
            mutation.accept(enabled);
            LOG.info("[ProjectConfigHandler] Set " + logLabel + ": " + enabled);
            pushJson(jsCallback, jsonOf(field, enabled));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set " + logLabel + ": " + e.getMessage(), e);
            showError(errorMessage);
        }
    }

    /** Project-scoped variant of {@link #handleBooleanToggle}; validates project path first. */
    private void handleProjectBooleanToggle(String content, String field, boolean defaultValue,
                                            String logLabel, ThrowingProjectBooleanConsumer mutation,
                                            String jsCallback, String errorMessage) {
        try {
            String projectPath = context.getProject().getBasePath();
            if (projectPath == null) {
                showError("Unable to resolve project path");
                return;
            }
            JsonObject json = gson.fromJson(content, JsonObject.class);
            boolean enabled = readBoolean(json, field, defaultValue);
            mutation.accept(projectPath, enabled);
            LOG.info("[ProjectConfigHandler] Set " + logLabel + ": " + enabled);
            pushJson(jsCallback, jsonOf(field, enabled));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set " + logLabel + ": " + e.getMessage(), e);
            showError(errorMessage + ": " + e.getMessage());
        }
    }

    // ---- Working Directory -------------------------------------------------

    public void handleGetMarkdownReviewConfig() {
        JsonObject config = gson.toJsonTree(
                com.github.claudecodegui.markdown.MarkdownReviewService.getInstance(context.getProject()).getConfig()).getAsJsonObject();
        config.addProperty("versionSupported",
                com.intellij.openapi.application.ApplicationInfo.getInstance().getBuild().getBaselineVersion() >= 243);
        pushJson("window.setMarkdownReviewConfig", config);
    }

    public void handleSetMarkdownReviewConfig(String content) {
        try {
            JsonObject patch = gson.fromJson(content, JsonObject.class);
            if (patch == null || patch.size() != 1) {
                throw new IllegalArgumentException("Expected one Markdown review preference");
            }
            var service = com.github.claudecodegui.markdown.MarkdownReviewService.getInstance(context.getProject());
            var config = service.getConfig();
            for (var entry : patch.entrySet()) {
                if ("submitShortcut".equals(entry.getKey())) {
                    if (!entry.getValue().isJsonPrimitive() || !entry.getValue().getAsJsonPrimitive().isString()
                            || !java.util.Set.of("enter", "ctrlEnter").contains(entry.getValue().getAsString())) {
                        throw new IllegalArgumentException("Expected a valid Markdown review submit shortcut");
                    }
                    config.submitShortcut = entry.getValue().getAsString();
                    continue;
                }
                if (!entry.getValue().isJsonPrimitive() || !entry.getValue().getAsJsonPrimitive().isBoolean()) {
                    throw new IllegalArgumentException("Expected a boolean preference");
                }
                switch (entry.getKey()) {
                    case "enabled":
                        config.enabled = entry.getValue().getAsBoolean();
                        break;
                    case "autoAddToChat":
                        config.autoAddToChat = entry.getValue().getAsBoolean();
                        break;
                    case "autoDeleteAffected":
                        config.autoDeleteAffected = entry.getValue().getAsBoolean();
                        break;
                    case "persist":
                        config.persist = entry.getValue().getAsBoolean();
                        break;
                    default:
                        throw new IllegalArgumentException("Unknown Markdown review preference");
                }
            }
            service.configure(config);
            handleGetMarkdownReviewConfig();
        } catch (RuntimeException error) {
            JsonObject response = gson.toJsonTree(
                    com.github.claudecodegui.markdown.MarkdownReviewService.getInstance(context.getProject()).getConfig()).getAsJsonObject();
            response.addProperty("error", "Unable to update Markdown review preferences");
            pushJson("window.setMarkdownReviewConfig", response);
            LOG.warn("Unable to update Markdown review preferences", error);
        }
    }

    public void handleGetWorkingDirectory() {
        try {
            String projectPath = context.getProject().getBasePath();
            if (projectPath == null) {
                ApplicationManager.getApplication().invokeLater(() ->
                    context.callJavaScript("window.updateWorkingDirectory", "{}"));
                return;
            }
            String customWorkingDir = settingsService.getCustomWorkingDirectory(projectPath);
            JsonObject response = new JsonObject();
            response.addProperty("projectPath", projectPath);
            response.addProperty("customWorkingDir", customWorkingDir != null ? customWorkingDir : "");
            pushJson("window.updateWorkingDirectory", response);
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to get working directory: " + e.getMessage(), e);
            showError("Failed to get working directory config: " + e.getMessage());
        }
    }

    /** Saves an explicit directory choice and retargets the active Codex thread at its next turn. */
    public void handleSetWorkingDirectory(String content) {
        try {
            String projectPath = this.context.getProject().getBasePath();
            if (projectPath == null) {
                showError("Unable to resolve project path");
                return;
            }
            JsonObject json = this.gson.fromJson(content, JsonObject.class);
            String customWorkingDir = readString(json, "customWorkingDir", null);
            if (customWorkingDir != null && !customWorkingDir.trim().isEmpty()) {
                java.io.File workingDirFile = new java.io.File(customWorkingDir);
                if (!workingDirFile.isAbsolute()) {
                    workingDirFile = new java.io.File(projectPath, customWorkingDir);
                }
                if (!workingDirFile.exists() || !workingDirFile.isDirectory()) {
                    showError("Working directory does not exist: " + workingDirFile.getAbsolutePath());
                    return;
                }
            }
            this.settingsService.setCustomWorkingDirectory(projectPath, customWorkingDir);
            String effectiveWorkingDir = this.settingsService.getEffectiveWorkingDirectory(projectPath);
            if (this.context.getSession() != null && "codex".equals(this.context.getSession().getProvider())) {
                this.context.getSession().setCwd(effectiveWorkingDir);
                this.context.getSession().getState().setCodexCwdExplicit(true);
            }
            if (this.context.getSession() != null
                    && OmpSlashCommandService.isOmp(this.context.getSession().getProvider())) {
                this.refreshOmpSlashCommandsForWorkingDirectory(effectiveWorkingDir);
            }
            JsonObject response = new JsonObject();
            response.addProperty("projectPath", projectPath);
            response.addProperty("customWorkingDir", customWorkingDir == null ? "" : customWorkingDir);
            response.addProperty("effectiveWorkingDir", effectiveWorkingDir);
            response.addProperty("saved", true);
            this.pushJson("window.updateWorkingDirectory", response);
            LOG.info("[ProjectConfigHandler] Set custom working directory: " + customWorkingDir);
            showSuccess("Working directory config saved");
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set working directory: " + e.getMessage(), e);
            showError("Failed to save working directory config: " + e.getMessage());
        }
    }

    /**
     * OMP resolves skills and custom commands relative to its working directory, so a
     * directory change needs a new catalog. The session adopts the directory now (the
     * next send would do it anyway) so later refreshes target the same one.
     */
    private void refreshOmpSlashCommandsForWorkingDirectory(String workingDirectory) {
        this.context.getSession().setCwd(workingDirectory);
        String cachedJson = SlashCommandRegistry.toJson(OmpSlashCommandService.getCached(workingDirectory));
        this.uiDispatcher.accept(() -> this.context.callJavaScript("updateSlashCommands", this.context.escapeJs(cachedJson)));
        OmpSlashCommandService.refreshAndPush(
                workingDirectory,
                () -> this.context.getSession() != null
                        && OmpSlashCommandService.isOmp(this.context.getSession().getProvider())
                        && OmpSlashCommandService.cacheKey(workingDirectory)
                                .equals(OmpSlashCommandService.cacheKey(this.context.getSession().getCwd())),
                fetchedJson -> this.uiDispatcher.accept(
                        () -> this.context.callJavaScript("updateSlashCommands", this.context.escapeJs(fetchedJson))));
    }

    public void handleGetStreamingEnabled() {
        respondWithJson("window.updateStreamingEnabled",
            () -> {
                String projectPath = context.getProject().getBasePath();
                boolean enabled = projectPath == null || settingsService.getStreamingEnabled(projectPath);
                return jsonOf("streamingEnabled", enabled);
            },
            jsonOf("streamingEnabled", true),
            "Failed to get streaming enabled");
    }

    public void handleSetStreamingEnabled(String content) {
        handleProjectBooleanToggle(content, "streamingEnabled", true, "streaming enabled",
            settingsService::setStreamingEnabled,
            "window.updateStreamingEnabled",
            "Failed to save streaming config");
    }

    public void handleGetCodexSandboxMode() {
        respondWithJson("window.updateCodexSandboxMode",
            () ->
                // Legacy project-level record only. It never takes part in a turn,
                // so it must not be reported as the desired or effective policy:
                // the live scope travels with each send, and the app-server echoes
                // the confirmed policy back through thread/settings/updated.
                sandboxPayload(settingsService.getCodexSandboxMode(context.getProject().getBasePath()), "legacy"),
            sandboxPayload("workspace-write", "default"),
            "Failed to get Codex sandbox mode");
    }

    public void handleSetCodexSandboxMode(String content) {
        try {
            String projectPath = context.getProject().getBasePath();
            JsonObject json = gson.fromJson(content, JsonObject.class);
            String sandboxMode = readString(json, "sandboxMode", "workspace-write");
            settingsService.setCodexSandboxMode(projectPath, sandboxMode);
            LOG.info("[ProjectConfigHandler] Set Codex sandbox mode: " + sandboxMode);
            ApplicationManager.getApplication().invokeLater(() -> {
                context.callJavaScript("window.updateCodexSandboxMode",
                    context.escapeJs(gson.toJson(sandboxPayload(sandboxMode, "user"))));
                context.callJavaScript("window.showSuccessI18n", "toast.saveSuccess");
            });
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set Codex sandbox mode: " + e.getMessage(), e);
            showError("Failed to save Codex sandbox mode: " + e.getMessage());
        }
    }

    private static JsonObject sandboxPayload(String mode, String source) {
        JsonObject result = jsonOf("sandboxMode", mode);
        result.addProperty("sandboxSource", source);
        return result;
    }

    public void handleGetAutoOpenFileEnabled() {
        respondWithJson("window.updateAutoOpenFileEnabled",
            () -> {
                String projectPath = context.getProject().getBasePath();
                boolean enabled = projectPath != null && settingsService.getAutoOpenFileEnabled(projectPath);
                return jsonOf("autoOpenFileEnabled", enabled);
            },
            jsonOf("autoOpenFileEnabled", false),
            "Failed to get auto open file enabled");
    }

    public void handleSetAutoOpenFileEnabled(String content) {
        handleProjectBooleanToggle(content, "autoOpenFileEnabled", false, "auto open file enabled",
            settingsService::setAutoOpenFileEnabled,
            "window.updateAutoOpenFileEnabled",
            "Failed to save auto open file config");
    }

    public void handleGetSelectionFloatingToolbar() {
        uiDispatcher.accept(() -> syncSelectionToolbar(null));
    }

    public void handleSetSelectionFloatingToolbar(String content) {
        if ("true".equals(content) || "false".equals(content)) {
            uiDispatcher.accept(() -> syncSelectionToolbar(Boolean.valueOf(content)));
        }
    }

    /** Subscribe on the first request so menu changes also reach open settings in other tabs. */
    private synchronized void syncSelectionToolbar(Boolean choice) {
        var project = context.getProject();
        if (disposed || context.isDisposed() || project == null || project.isDisposed()) {
            return;
        }
        var toolbar = project.getService(SelectionFloatingToolbarController.class);
        if (toolbarConnection == null) {
            toolbarConnection = project.getMessageBus().connect();
            toolbarConnection.subscribe(SelectionFloatingToolbarController.ENABLED_CHANGED,
                    () -> publishSelectionToolbar(toolbar));
        }
        if (choice == null || choice == toolbar.isEnabled()) {
            publishSelectionToolbar(toolbar);
        } else {
            toolbar.setEnabled(choice);
        }
    }

    private void publishSelectionToolbar(SelectionFloatingToolbarController toolbar) {
        context.executeJavaScriptQueued("window.onSelectionFloatingToolbarChanged?.(" + toolbar.isEnabled() + ");");
    }

    public void handleGetLoadHistoryOnStartup() {
        respondWithJson("window.updateLoadHistoryOnStartup",
            () -> jsonOf("loadHistoryOnStartup", settingsService.isLoadHistoryOnStartup()),
            jsonOf("loadHistoryOnStartup", true),
            "Failed to get load history on startup");
    }

    public void handleSetLoadHistoryOnStartup(String content) {
        handleBooleanToggle(content, "loadHistoryOnStartup", true, "load history on startup",
            settingsService::setLoadHistoryOnStartup,
            "window.updateLoadHistoryOnStartup",
            "Failed to save load history on startup config");
    }

    public void handleGetHistoryLoadTimeout() {
        respondWithJson("window.updateHistoryLoadTimeout",
            () -> jsonOf("historyLoadTimeoutSeconds", settingsService.getHistoryLoadTimeoutSeconds()),
            jsonOf("historyLoadTimeoutSeconds", CodemossSettingsService.DEFAULT_HISTORY_LOAD_TIMEOUT_SECONDS),
            "Failed to get history load timeout");
    }

    public void handleSetHistoryLoadTimeout(String content) {
        try {
            JsonObject json = gson.fromJson(content, JsonObject.class);
            JsonElement element = json != null ? json.get("historyLoadTimeoutSeconds") : null;
            if (element == null || !element.isJsonPrimitive() || !element.getAsJsonPrimitive().isNumber()) {
                LOG.warn("[ProjectConfigHandler] Ignoring invalid history load timeout payload");
                pushJson("window.updateHistoryLoadTimeout",
                        jsonOf("historyLoadTimeoutSeconds", settingsService.getHistoryLoadTimeoutSeconds()));
                return;
            }
            settingsService.setHistoryLoadTimeoutSeconds(element.getAsInt());
            pushJson("window.updateHistoryLoadTimeout",
                    jsonOf("historyLoadTimeoutSeconds", settingsService.getHistoryLoadTimeoutSeconds()));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set history load timeout", e);
            showError("Failed to save history load timeout. See IDE log for details.");
        }
    }

    public void handleGetPermissionDialogTimeout() {
        respondWithJson("window.updatePermissionDialogTimeout",
            () -> jsonOf("permissionDialogTimeoutSeconds", settingsService.getPermissionDialogTimeoutSeconds()),
            jsonOf("permissionDialogTimeoutSeconds", CodemossSettingsService.DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS),
            "Failed to get permission dialog timeout");
    }

    public void handleSetPermissionDialogTimeout(String content) {
        try {
            JsonObject response = setPermissionDialogTimeoutAndCreateResponse(content);
            LOG.info("[ProjectConfigHandler] Set permission dialog timeout: "
                    + response.get("permissionDialogTimeoutSeconds").getAsInt() + "s");
            pushJson("window.updatePermissionDialogTimeout", response);
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set permission dialog timeout; errorClass="
                    + e.getClass().getSimpleName(), e);
            showError("Failed to save permission dialog timeout. See IDE log for details.");
        }
    }

    JsonObject setPermissionDialogTimeoutAndCreateResponse(String content) throws Exception {
        JsonObject json = gson.fromJson(content, JsonObject.class);
        // Strict type check: only accept a JSON numeric primitive. Anything else
        // (string, boolean, array, object, null, missing) falls back to default.
        int seconds = CodemossSettingsService.DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS;
        if (json != null && json.has("permissionDialogTimeoutSeconds")) {
            JsonElement element = json.get("permissionDialogTimeoutSeconds");
            if (element != null
                    && element.isJsonPrimitive()
                    && element.getAsJsonPrimitive().isNumber()) {
                seconds = element.getAsInt();
            }
        }
        settingsService.setPermissionDialogTimeoutSeconds(seconds);
        int effectiveSeconds = settingsService.getPermissionDialogTimeoutSeconds();
        return jsonOf("permissionDialogTimeoutSeconds", effectiveSeconds);
    }

    public void handleGetGeminiIdleReapMinutes() {
        respondWithJson("window.updateGeminiIdleReapMinutes",
            () -> jsonOf("geminiIdleReapMinutes", settingsService.getGeminiIdleReapMinutes()),
            jsonOf("geminiIdleReapMinutes", CodemossSettingsService.DEFAULT_GEMINI_IDLE_REAP_MINUTES),
            "Failed to get Gemini idle reap window");
    }

    /**
     * Parses, clamps to {@code [0, 1440]} (rounding fractions in {@code (0, 1)} up to {@code 1}),
     * persists, and echoes the Gemini idle reap silence window.
     *
     * @param content JSON payload containing {@code geminiIdleReapMinutes}
     */
    public void handleSetGeminiIdleReapMinutes(String content) {
        try {
            JsonObject json = gson.fromJson(content, JsonObject.class);
            // Strict type check like the permission-dialog timeout: only a JSON
            // numeric primitive is accepted; anything else keeps the default.
            int minutes = CodemossSettingsService.DEFAULT_GEMINI_IDLE_REAP_MINUTES;
            if (json != null && json.has("geminiIdleReapMinutes")) {
                JsonElement element = json.get("geminiIdleReapMinutes");
                if (element != null
                        && element.isJsonPrimitive()
                        && element.getAsJsonPrimitive().isNumber()) {
                    minutes = CodemossSettingsService.clampGeminiIdleReapMinutes(element.getAsDouble());
                }
            }
            settingsService.setGeminiIdleReapMinutes(minutes);
            LOG.info("[ProjectConfigHandler] Set Gemini idle reap window: "
                    + settingsService.getGeminiIdleReapMinutes() + " min");
            pushJson("window.updateGeminiIdleReapMinutes",
                    jsonOf("geminiIdleReapMinutes", settingsService.getGeminiIdleReapMinutes()));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set Gemini idle reap window; errorClass="
                    + e.getClass().getSimpleName(), e);
            showError("Failed to save Gemini idle reap window. See IDE log for details.");
        }
    }

    public void handleGetSendShortcut() {
        try {
            String sendShortcut = PropertiesComponent.getInstance().getValue(SEND_SHORTCUT_PROPERTY_KEY, "enter");
            pushJson("window.updateSendShortcut", jsonOf("sendShortcut", sendShortcut));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to get send shortcut: " + e.getMessage(), e);
        }
    }

    public void handleSetSendShortcut(String content) {
        try {
            JsonObject json = gson.fromJson(content, JsonObject.class);
            String sendShortcut = readString(json, "sendShortcut", "enter");
            if (!"enter".equals(sendShortcut) && !"cmdEnter".equals(sendShortcut)) {
                sendShortcut = "enter";
            }
            PropertiesComponent.getInstance().setValue(SEND_SHORTCUT_PROPERTY_KEY, sendShortcut);
            SendShortcutSync.sync(sendShortcut);
            LOG.info("[ProjectConfigHandler] Set send shortcut: " + sendShortcut);
            pushJson("window.updateSendShortcut", jsonOf("sendShortcut", sendShortcut));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set send shortcut: " + e.getMessage(), e);
            showError("Failed to save send shortcut setting: " + e.getMessage());
        }
    }

    public void handleGetCommitPrompt() {
        try {
            String commitPrompt = settingsService.getCommitPrompt();
            String projectPath = context.getProject().getBasePath();
            String projectCommitPrompt = projectPath != null
                    ? settingsService.getProjectCommitPrompt(projectPath)
                    : "";
            JsonObject payload = new JsonObject();
            payload.addProperty("commitPrompt", commitPrompt);
            payload.addProperty("projectCommitPrompt", projectCommitPrompt);
            pushJson("window.updateCommitPrompt", payload);
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to get commit prompt: " + e.getMessage(), e);
        }
    }

    public void handleSetCommitPrompt(String content) {
        try {
            JsonObject json = gson.fromJson(content, JsonObject.class);
            if (json == null || !json.has("prompt")) {
                LOG.warn("[ProjectConfigHandler] Invalid commit prompt request: missing prompt field");
                return;
            }
            String prompt = json.get("prompt").getAsString();
            if (prompt == null) {
                showError("Prompt cannot be empty");
                return;
            }
            prompt = prompt.trim();
            final int MAX_PROMPT_LENGTH = 10000;
            if (prompt.length() > MAX_PROMPT_LENGTH) {
                LOG.warn("[ProjectConfigHandler] Commit prompt too long: " + prompt.length() + " characters");
                showError("Prompt length must not exceed " + MAX_PROMPT_LENGTH + " characters");
                return;
            }
            final String validatedPrompt = prompt;
            settingsService.setCommitPrompt(validatedPrompt);
            LOG.info("[ProjectConfigHandler] Set commit prompt, length: " + validatedPrompt.length());
            JsonObject response = new JsonObject();
            response.addProperty("commitPrompt", validatedPrompt);
            response.addProperty("saved", true);
            pushJson("window.updateCommitPrompt", response);
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set commit prompt: " + e.getMessage(), e);
            showError("Failed to save commit prompt: " + e.getMessage());
        }
    }

    public void handleGetPromptEnhancerConfig() {
        // Availability probes spawn CLI processes; never do that on the JCEF UI thread
        // (handleJavaScriptMessage → MessageDispatcher), or Settings freezes on open.
        final String preferredProvider = context.getCurrentProvider();
        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            try {
                // Auto mode display follows the current chat provider.
                pushJson("window.updatePromptEnhancerConfig",
                        settingsService.getPromptEnhancerConfig(preferredProvider));
            } catch (Exception e) {
                LOG.error("[ProjectConfigHandler] Failed to get prompt enhancer config: " + e.getMessage(), e);
                showError(ClaudeCodeGuiBundle.message("projectConfig.promptEnhancer.getFailed", e.getMessage()));
            }
        });
    }

    public void handleSetPromptEnhancerConfig(String content) {
        applyAiProviderConfig(content,
            settingsService::setPromptEnhancerConfig,
            () -> settingsService.getPromptEnhancerConfig(context.getCurrentProvider()),
            "window.updatePromptEnhancerConfig",
            "Failed to set prompt enhancer config",
            "projectConfig.promptEnhancer.saveFailed");
    }

    public void handleGetCommitAiConfig() {
        // Same as prompt enhancer: CLI availability detection must not block JCEF UI.
        final String preferredProvider = context.getCurrentProvider();
        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            try {
                // Auto mode display follows the current chat provider (same as prompt enhancer).
                pushJson("window.updateCommitAiConfig",
                        settingsService.getCommitAiConfig(preferredProvider));
            } catch (Exception e) {
                LOG.error("[ProjectConfigHandler] Failed to get commit AI config: " + e.getMessage(), e);
                showError(ClaudeCodeGuiBundle.message("projectConfig.commitAi.getFailed", e.getMessage()));
            }
        });
    }

    public void handleSetCommitAiConfig(String content) {
        applyAiProviderConfig(content,
            settingsService::setCommitAiConfig,
            () -> settingsService.getCommitAiConfig(context.getCurrentProvider()),
            "window.updateCommitAiConfig",
            "Failed to set commit AI config",
            "projectConfig.commitAi.saveFailed");
    }

    @FunctionalInterface
    private interface AiProviderSetter {
        void apply(String provider, JsonObject models) throws Exception;
    }

    @FunctionalInterface
    private interface ThrowingJsonObjectSupplier { JsonObject get() throws Exception; }

    /** Shared logic for AI provider+models configs (prompt enhancer, commit AI, etc.). */
    private void applyAiProviderConfig(String content, AiProviderSetter setter,
                                       ThrowingJsonObjectSupplier getter,
                                       String jsCallback, String errorLogMessage, String errorBundleKey) {
        try {
            JsonObject json = gson.fromJson(content, JsonObject.class);
            String provider = readString(json, "provider", null);
            JsonObject models = json != null && json.has("models") && json.get("models").isJsonObject()
                    ? json.getAsJsonObject("models")
                    : new JsonObject();
            // Full models map (claude/codex/grok/kimi/opencode/pi) — matches chat CLI list.
            setter.apply(provider, models);
            pushJson(jsCallback, getter.get());
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] " + errorLogMessage + ": " + e.getMessage(), e);
            showError(ClaudeCodeGuiBundle.message(errorBundleKey, e.getMessage()));
        }
    }

    public void handleGetProjectCommitPrompt() {
        try {
            String projectPath = context.getProject().getBasePath();
            String projectCommitPrompt = projectPath != null
                    ? settingsService.getProjectCommitPrompt(projectPath)
                    : "";
            pushJson("window.updateProjectCommitPrompt", jsonOf("projectCommitPrompt", projectCommitPrompt));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to get project commit prompt: " + e.getMessage(), e);
        }
    }

    public void handleSetProjectCommitPrompt(String content) {
        try {
            String projectPath = context.getProject().getBasePath();
            if (projectPath == null) {
                showError("Cannot resolve project path");
                return;
            }
            JsonObject json = gson.fromJson(content, JsonObject.class);
            if (json == null || !json.has("prompt")) {
                LOG.warn("[ProjectConfigHandler] Invalid project commit prompt request: missing prompt field");
                return;
            }
            String prompt = json.get("prompt").getAsString();
            if (prompt == null) {
                showError("Prompt cannot be empty");
                return;
            }
            prompt = prompt.trim();
            final int MAX_PROMPT_LENGTH = 10000;
            if (prompt.length() > MAX_PROMPT_LENGTH) {
                LOG.warn("[ProjectConfigHandler] Project commit prompt too long: " + prompt.length() + " characters");
                showError("Prompt length must not exceed " + MAX_PROMPT_LENGTH + " characters");
                return;
            }
            final String validatedPrompt = prompt;
            settingsService.setProjectCommitPrompt(projectPath, validatedPrompt);
            LOG.info("[ProjectConfigHandler] Set project commit prompt, length: " + validatedPrompt.length() + ", project: " + projectPath);
            JsonObject response = new JsonObject();
            response.addProperty("projectCommitPrompt", validatedPrompt);
            response.addProperty("saved", true);
            pushJson("window.updateProjectCommitPrompt", response);
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set project commit prompt: " + e.getMessage(), e);
            showError("Failed to save project commit prompt: " + e.getMessage());
        }
    }

    public void handleGetIdeTheme() {
        try {
            String themeConfigJson = ThemeConfigService.getIdeThemeConfig().toString();
            ApplicationManager.getApplication().invokeLater(() ->
                context.callJavaScript("window.onIdeThemeReceived", context.escapeJs(themeConfigJson)));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to get IDE theme: " + e.getMessage(), e);
        }
    }

    public void handleGetEditorFontConfig() {
        try {
            String fontConfigJson = FontConfigService.getEditorFontConfig().toString();
            ApplicationManager.getApplication().invokeLater(() ->
                context.callJavaScript("window.onEditorFontConfigReceived", context.escapeJs(fontConfigJson)));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to get editor font config: " + e.getMessage(), e);
        }
    }

    public void handleGetUiFontConfig() {
        dispatchUiFontConfigUpdate();
    }

    /**
     * Save an explicit scale choice and acknowledge it through the existing font configuration channel.
     *
     * @param content JSON payload containing an integer fontSizeLevel from 1 to 6 and an optional fontSizeRequestId
     */
    public void handleSetFontSizeLevel(String content) {
        try {
            this.dispatchUiFontConfigUpdate(this.setFontSizeLevelAndCreateResponse(content));
        } catch (Exception e) {
            LOG.warn("[ProjectConfigHandler] Failed to save font size level", e);
            this.showError("Failed to save font size level: " + e.getMessage());
        }
    }

    JsonObject setFontSizeLevelAndCreateResponse(String content) throws IOException {
        JsonObject json = this.gson.fromJson(content, JsonObject.class);
        JsonElement value = json == null ? null : json.get("fontSizeLevel");
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber()) {
            throw new IllegalArgumentException("Font size level must be a number");
        }
        int level;
        try {
            level = value.getAsBigDecimal().intValueExact();
        } catch (ArithmeticException e) {
            // Gson's "Rounding necessary" is not a readable rejection for the user.
            throw new IllegalArgumentException("Font size level must be an integer between 1 and 6");
        }
        if (level < 1 || level > 6) {
            throw new IllegalArgumentException("Font size level must be an integer between 1 and 6");
        }
        JsonElement requestId = json.get("fontSizeRequestId");
        if (requestId != null && (!requestId.isJsonPrimitive() || !requestId.getAsJsonPrimitive().isString())) {
            throw new IllegalArgumentException("Font size request ID must be a string");
        }
        this.settingsService.setFontSizeLevel(level);
        JsonObject response = FontConfigService.getResolvedUiFontConfig(this.settingsService);
        if (requestId != null) {
            response.add("fontSizeRequestId", requestId.deepCopy());
        }
        return response;
    }

    /**
     * Save the conversation zoom and acknowledge it through the existing font configuration channel.
     *
     * @param content JSON payload containing a chatZoom from 0.5 to 2 and an optional chatZoomRequestId
     */
    public void handleSetChatZoom(String content) {
        try {
            this.dispatchUiFontConfigUpdate(this.setChatZoomAndCreateResponse(content));
        } catch (Exception e) {
            LOG.warn("[ProjectConfigHandler] Failed to save chat zoom", e);
            this.showError("Failed to save chat zoom: " + e.getMessage());
        }
    }

    JsonObject setChatZoomAndCreateResponse(String content) throws IOException {
        JsonObject json = this.gson.fromJson(content, JsonObject.class);
        JsonElement value = json == null ? null : json.get("chatZoom");
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber()) {
            throw new IllegalArgumentException("Chat zoom must be a number");
        }
        double zoom;
        try {
            zoom = value.getAsBigDecimal().doubleValue();
        } catch (NumberFormatException e) {
            throw new IllegalArgumentException("Chat zoom must be a number between 0.5 and 2");
        }
        if (!Double.isFinite(zoom)
                || zoom < FontConfigService.MIN_CHAT_ZOOM
                || zoom > FontConfigService.MAX_CHAT_ZOOM) {
            throw new IllegalArgumentException("Chat zoom must be a number between 0.5 and 2");
        }
        JsonElement requestId = json.get("chatZoomRequestId");
        if (requestId != null && (!requestId.isJsonPrimitive() || !requestId.getAsJsonPrimitive().isString())) {
            throw new IllegalArgumentException("Chat zoom request ID must be a string");
        }
        this.settingsService.setChatZoom(zoom);
        JsonObject response = FontConfigService.getResolvedUiFontConfig(this.settingsService);
        if (requestId != null) {
            response.add("chatZoomRequestId", requestId.deepCopy());
        }
        return response;
    }

    /**
     * Put the browser page zoom back to 100%. A zoom gesture that slipped past the webview's own
     * interception would otherwise rescale the whole plugin; the webview replays the reported
     * level as a conversation zoom step.
     */
    public void handleResetPageZoom(String requestId) {
        this.uiDispatcher.accept(() -> {
            double previousZoomLevel = 0;
            try {
                JBCefBrowser browser = this.context.getBrowser();
                CefBrowser cefBrowser = browser == null || browser.isDisposed() ? null : browser.getCefBrowser();
                if (cefBrowser != null) {
                    previousZoomLevel = resetPageZoom(cefBrowser::getZoomLevel, cefBrowser::setZoomLevel);
                }
            } catch (RuntimeException | LinkageError e) {
                // A remote JCEF proxy may not support zoom control; the webview still handles the gesture itself.
                LOG.warn("[ProjectConfigHandler] Failed to reset the browser page zoom", e);
                return;
            }
            JsonObject payload = new JsonObject();
            payload.addProperty("requestId", requestId);
            payload.addProperty("previousZoomLevel", previousZoomLevel);
            this.pushJson("window.onPageZoomReset", payload);
        });
    }

    /** A trackpad pinch changes the visual viewport independently of CEF's page zoom level. */
    public void handleResetPinchZoom() {
        this.uiDispatcher.accept(() -> {
            try {
                JBCefBrowser browser = this.context.getBrowser();
                CefBrowser cefBrowser = browser == null || browser.isDisposed() ? null : browser.getCefBrowser();
                if (cefBrowser != null) {
                    resetPinchZoom(CefBrowser.class, cefBrowser);
                }
            } catch (RuntimeException | LinkageError e) {
                // Older or remote JCEF implementations may not expose the DevTools client.
                LOG.debug("Cannot reset the visual viewport in this JCEF runtime", e);
            }
        });
    }

    // Build 233 lacks both the getter and its return type. Resolve against the public
    // API because the concrete JCEF browser implementation can be package-private.
    static <T> void resetPinchZoom(Class<T> browserApi, T browser) {
        try {
            Method getter = browserApi.getMethod("getDevToolsClient");
            Object client = getter.invoke(browser);
            if (client == null) {
                return;
            }
            Method execute = getter.getReturnType().getMethod("executeDevToolsMethod", String.class, String.class);
            // Only this fixed command is exposed. Never wait for Chromium on the EDT.
            Object result = execute.invoke(client, "Emulation.setPageScaleFactor", "{\"pageScaleFactor\":1}");
            if (result instanceof CompletableFuture<?> pending) {
                pending.exceptionally(error -> {
                    LOG.debug("Could not restore the visual viewport scale", error);
                    return null;
                });
            }
        } catch (NoSuchMethodException ignored) {
            // The webview still handles the gesture on runtimes without DevTools.
        } catch (ReflectiveOperationException e) {
            LOG.debug("Could not invoke the JCEF DevTools client", e);
        }
    }

    /** Returns the zoom level the page had before, or 0 when it was already at 100%. */
    static double resetPageZoom(DoubleSupplier readZoomLevel, DoubleConsumer writeZoomLevel) {
        double previousZoomLevel = readZoomLevel.getAsDouble();
        if (Math.abs(previousZoomLevel) <= PAGE_ZOOM_EPSILON) {
            return 0;
        }
        writeZoomLevel.accept(0);
        return previousZoomLevel;
    }

    public void handleSetUiFontConfig(String content) {
        try {
            JsonObject json = gson.fromJson(content, JsonObject.class);
            String mode = readString(json, "mode", FontConfigService.UI_FONT_MODE_FOLLOW_EDITOR);
            String customFontPath = readString(json, "customFontPath", null);

            if (FontConfigService.UI_FONT_MODE_CUSTOM_FILE.equals(mode)) {
                FontConfigService.ValidationResult validation = FontConfigService.validateCustomUiFontFile(customFontPath);
                if (!validation.valid()) {
                    showError("Invalid font file: " + validation.errorMessage());
                    return;
                }
            }

            settingsService.setUiFontConfig(mode, customFontPath);
            dispatchUiFontConfigUpdate();
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set UI font config: " + e.getMessage(), e);
            showError("Failed to save font config: " + e.getMessage());
        }
    }

    public void handleGetCodeFontConfig() {
        dispatchCodeFontConfigUpdate();
    }

    public void handleSetCodeFontConfig(String content) {
        try {
            JsonObject json = gson.fromJson(content, JsonObject.class);
            String mode = readString(json, "mode", FontConfigService.UI_FONT_MODE_FOLLOW_EDITOR);
            String customFontPath = readString(json, "customFontPath", null);

            if (FontConfigService.UI_FONT_MODE_CUSTOM_FILE.equals(mode)) {
                FontConfigService.ValidationResult validation = FontConfigService.validateCustomUiFontFile(customFontPath);
                if (!validation.valid()) {
                    showError("Invalid font file: " + validation.errorMessage());
                    return;
                }
            }

            settingsService.setCodeFontConfig(mode, customFontPath);
            dispatchCodeFontConfigUpdate();
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to set code font config: " + e.getMessage(), e);
            showError("Failed to save code font config: " + e.getMessage());
        }
    }

    public void handleBrowseUiFontFile() {
        ApplicationManager.getApplication().invokeLater(() -> {
            try {
                FileChooserDescriptor descriptor = new FileChooserDescriptor(true, false, false, false, false, false)
                    .withFileFilter(file -> {
                        String ext = file.getExtension();
                        return ext != null && (ext.equalsIgnoreCase("ttf") || ext.equalsIgnoreCase("otf"));
                    })
                    .withTitle("Select Font File")
                    .withDescription("Select a TTF or OTF font file");

                FileChooser.chooseFile(descriptor, context.getProject(), resolveCurrentCustomFontFile(), this::saveSelectedCustomFont);
            } catch (Exception e) {
                LOG.error("[ProjectConfigHandler] Failed to open font file chooser: " + e.getMessage(), e);
            }
        });
    }

    public void handleBrowseCodeFontFile() {
        ApplicationManager.getApplication().invokeLater(() -> {
            try {
                FileChooserDescriptor descriptor = new FileChooserDescriptor(true, false, false, false, false, false)
                    .withFileFilter(file -> {
                        String ext = file.getExtension();
                        return ext != null && (ext.equalsIgnoreCase("ttf") || ext.equalsIgnoreCase("otf"));
                    })
                    .withTitle("Select Font File")
                    .withDescription("Select a TTF or OTF font file");

                FileChooser.chooseFile(descriptor, context.getProject(), resolveCurrentCustomCodeFontFile(), this::saveSelectedCodeFont);
            } catch (Exception e) {
                LOG.error("[ProjectConfigHandler] Failed to open code font file chooser: " + e.getMessage(), e);
            }
        });
    }

    private VirtualFile resolveCurrentCustomFontFile() {
        try {
            JsonObject persistedUiFont = settingsService.getUiFontConfig();
            if (persistedUiFont.has("customFontPath") && !persistedUiFont.get("customFontPath").isJsonNull()) {
                return LocalFileSystem.getInstance().findFileByPath(persistedUiFont.get("customFontPath").getAsString());
            }
        } catch (Exception e) {
            LOG.warn("[ProjectConfigHandler] Failed to resolve current custom font path: " + e.getMessage());
        }
        return null;
    }

    private VirtualFile resolveCurrentCustomCodeFontFile() {
        try {
            JsonObject persistedCodeFont = settingsService.getCodeFontConfig();
            if (persistedCodeFont.has("customFontPath") && !persistedCodeFont.get("customFontPath").isJsonNull()) {
                return LocalFileSystem.getInstance().findFileByPath(persistedCodeFont.get("customFontPath").getAsString());
            }
        } catch (Exception e) {
            LOG.warn("[ProjectConfigHandler] Failed to resolve current custom code font path: " + e.getMessage());
        }
        return null;
    }

    private void saveSelectedCustomFont(VirtualFile file) {
        if (file == null) { return; }
        String path = file.getPath();
        FontConfigService.ValidationResult validation = FontConfigService.validateCustomUiFontFile(path);
        if (!validation.valid()) {
            context.callJavaScript("window.showError", context.escapeJs("Invalid font file: " + validation.errorMessage()));
            return;
        }
        try {
            settingsService.setUiFontConfig(FontConfigService.UI_FONT_MODE_CUSTOM_FILE, path);
            dispatchUiFontConfigUpdate();
            context.callJavaScript("window.showSuccessI18n", context.escapeJs("toast.saveSuccess"));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to save selected font file: " + e.getMessage(), e);
            context.callJavaScript("window.showError", context.escapeJs("Failed to save font config: " + e.getMessage()));
        }
    }

    private void saveSelectedCodeFont(VirtualFile file) {
        if (file == null) { return; }
        String path = file.getPath();
        FontConfigService.ValidationResult validation = FontConfigService.validateCustomUiFontFile(path);
        if (!validation.valid()) {
            context.callJavaScript("window.showError", context.escapeJs("Invalid font file: " + validation.errorMessage()));
            return;
        }
        try {
            settingsService.setCodeFontConfig(FontConfigService.UI_FONT_MODE_CUSTOM_FILE, path);
            dispatchCodeFontConfigUpdate();
            context.callJavaScript("window.showSuccessI18n", context.escapeJs("toast.saveSuccess"));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to save selected code font file: " + e.getMessage(), e);
            context.callJavaScript("window.showError", context.escapeJs("Failed to save code font config: " + e.getMessage()));
        }
    }

    public void handleGetCommitGenerationEnabled() {
        respondWithJson("window.updateCommitGenerationEnabled",
            () -> jsonOf("commitGenerationEnabled", settingsService.getCommitGenerationEnabled()),
            jsonOf("commitGenerationEnabled", true),
            "Failed to get commit generation enabled");
    }

    public void handleSetCommitGenerationEnabled(String content) {
        handleBooleanToggle(content, "commitGenerationEnabled", true, "commit generation enabled",
            settingsService::setCommitGenerationEnabled,
            "window.updateCommitGenerationEnabled",
            "Failed to save AI commit generation config");
    }

    public void handleGetAiTitleGenerationEnabled() {
        respondWithJson("window.updateAiTitleGenerationEnabled",
            () -> jsonOf("aiTitleGenerationEnabled", settingsService.getAiTitleGenerationEnabled()),
            jsonOf("aiTitleGenerationEnabled", true),
            "Failed to get AI title generation enabled");
    }

    public void handleSetAiTitleGenerationEnabled(String content) {
        handleBooleanToggle(content, "aiTitleGenerationEnabled", true, "AI title generation enabled",
            settingsService::setAiTitleGenerationEnabled,
            "window.updateAiTitleGenerationEnabled",
            "Failed to save AI title generation config");
    }

    public void handleGetSessionGitRepositoryMatchingEnabled() {
        respondWithJson("window.updateSessionGitRepositoryMatchingEnabled",
            () -> jsonOf("sessionGitRepositoryMatchingEnabled", settingsService.getSessionGitRepositoryMatchingEnabled()),
            jsonOf("sessionGitRepositoryMatchingEnabled", false),
            "Failed to get session repository matching config");
    }

    public void handleSetSessionGitRepositoryMatchingEnabled(String content) {
        handleBooleanToggle(content, "sessionGitRepositoryMatchingEnabled", false, "session repository matching",
            settingsService::setSessionGitRepositoryMatchingEnabled,
            "window.updateSessionGitRepositoryMatchingEnabled",
            "Failed to save session repository matching config");
    }

    public void handleGetStatusBarWidgetEnabled() {
        respondWithJson("window.updateStatusBarWidgetEnabled",
            () -> jsonOf("statusBarWidgetEnabled", settingsService.getStatusBarWidgetEnabled()),
            jsonOf("statusBarWidgetEnabled", true),
            "Failed to get status bar widget enabled");
    }

    public void handleSetStatusBarWidgetEnabled(String content) {
        handleBooleanToggle(content, "statusBarWidgetEnabled", true, "status bar widget enabled",
            settingsService::setStatusBarWidgetEnabled,
            "window.updateStatusBarWidgetEnabled",
            "Failed to save status bar config");
    }

    public void handleGetTaskCompletionNotificationEnabled() {
        respondWithJson("window.updateTaskCompletionNotificationEnabled",
            () -> jsonOf("taskCompletionNotificationEnabled", settingsService.getTaskCompletionNotificationEnabled()),
            jsonOf("taskCompletionNotificationEnabled", false),
            "Failed to get task completion notification enabled");
    }

    public void handleSetTaskCompletionNotificationEnabled(String content) {
        // Default to disabled when payload is missing or the field is absent/null (opt-in feature).
        handleBooleanToggle(content, "taskCompletionNotificationEnabled", false, "task completion notification enabled",
            settingsService::setTaskCompletionNotificationEnabled,
            "window.updateTaskCompletionNotificationEnabled",
            "Failed to save task completion notification setting");
    }

    public void handleGetAskUserQuestionNotificationEnabled() {
        respondWithJson("window.updateAskUserQuestionNotificationEnabled",
            () -> jsonOf("askUserQuestionNotificationEnabled", settingsService.getAskUserQuestionNotificationEnabled()),
            jsonOf("askUserQuestionNotificationEnabled", false),
            "Failed to get ask user question notification enabled");
    }

    public void handleSetAskUserQuestionNotificationEnabled(String content) {
        // Default to disabled when payload is missing or the field is absent/null (opt-in feature).
        handleBooleanToggle(content, "askUserQuestionNotificationEnabled", false, "ask user question notification enabled",
            settingsService::setAskUserQuestionNotificationEnabled,
            "window.updateAskUserQuestionNotificationEnabled",
            "Failed to save ask user question notification setting");
    }

    public void handleGetSystemNotificationOnlyWhenUnfocused() {
        respondWithJson("window.updateSystemNotificationOnlyWhenUnfocused",
            () -> jsonOf("systemNotificationOnlyWhenUnfocused", settingsService.getSystemNotificationOnlyWhenUnfocused()),
            jsonOf("systemNotificationOnlyWhenUnfocused", false),
            "Failed to get system notification only-when-unfocused");
    }

    public void handleSetSystemNotificationOnlyWhenUnfocused(String content) {
        handleBooleanToggle(content, "systemNotificationOnlyWhenUnfocused", false,
            "system notification only when unfocused",
            settingsService::setSystemNotificationOnlyWhenUnfocused,
            "window.updateSystemNotificationOnlyWhenUnfocused",
            "Failed to save system notification focus setting");
    }

    public void handleGetAskUserQuestionSoundNotificationEnabled() {
        respondWithJson("window.updateAskUserQuestionSoundNotificationEnabled",
            () -> jsonOf("askUserQuestionSoundNotificationEnabled",
                    settingsService.getAskUserQuestionSoundNotificationEnabled()),
            jsonOf("askUserQuestionSoundNotificationEnabled", false),
            "Failed to get ask user question sound notification enabled");
    }

    public void handleSetAskUserQuestionSoundNotificationEnabled(String content) {
        // Default to disabled when payload is missing or the field is absent/null (opt-in feature).
        handleBooleanToggle(content, "askUserQuestionSoundNotificationEnabled", false,
            "ask user question sound notification enabled",
            settingsService::setAskUserQuestionSoundNotificationEnabled,
            "window.updateAskUserQuestionSoundNotificationEnabled",
            "Failed to save ask user question sound notification setting");
    }

    private void dispatchUiFontConfigUpdate() {
        try {
            this.dispatchUiFontConfigUpdate(FontConfigService.getResolvedUiFontConfig(this.settingsService));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to dispatch UI font config: " + e.getMessage(), e);
        }
    }

    private void dispatchUiFontConfigUpdate(JsonObject uiFontConfig) {
        try {
            String uiFontConfigJson = uiFontConfig.toString();
            // The queue schedules EDT delivery and must capture this page before the handler returns.
            this.context.callJavaScript("window.onUiFontConfigReceived", this.context.escapeJs(uiFontConfigJson));
            this.context.callJavaScript("window.applyUiFontConfig", this.context.escapeJs(uiFontConfigJson));
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to dispatch UI font config: " + e.getMessage(), e);
        }
    }

    private void dispatchCodeFontConfigUpdate() {
        try {
            String codeFontConfigJson = FontConfigService.getResolvedCodeFontConfigJson(settingsService);
            ApplicationManager.getApplication().invokeLater(() -> {
                context.callJavaScript("window.onCodeFontConfigReceived", context.escapeJs(codeFontConfigJson));
                context.callJavaScript("window.applyCodeFontConfig", context.escapeJs(codeFontConfigJson));
            });
        } catch (Exception e) {
            LOG.error("[ProjectConfigHandler] Failed to dispatch code font config: " + e.getMessage(), e);
        }
    }
}
