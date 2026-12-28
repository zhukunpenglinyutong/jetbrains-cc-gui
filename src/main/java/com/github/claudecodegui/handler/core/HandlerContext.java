package com.github.claudecodegui.handler.core;

import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.grok.GrokSDKBridge;
import com.github.claudecodegui.provider.zcode.ZcodeSDKBridge;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.ui.IdeBackground;
import com.github.claudecodegui.util.NotificationSource;
import com.intellij.openapi.project.Project;
import com.intellij.ui.jcef.JBCefBrowser;

import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

/**
 * Handler context.
 * Provides all shared resources and callbacks needed by handlers.
 */
public class HandlerContext {

    public static final String DEFAULT_MODEL = SessionState.DEFAULT_CLAUDE_MODEL_ID;
    public static final String DEFAULT_PROVIDER = "claude";

    private final Project project;
    private final ClaudeSDKBridge claudeSDKBridge;
    private final CodexSDKBridge codexSDKBridge;
    private final GrokSDKBridge grokSDKBridge;
    private final ZcodeSDKBridge zcodeSDKBridge;
    private final CodemossSettingsService settingsService;
    private final JsCallback jsCallback;
    private final BooleanSupplier activeContentSupplier;
    private final Supplier<String> contentTitleSupplier;
    private volatile Runnable contentActivator = () -> { };
    private volatile Runnable sessionPreferencesChanged = () -> { };
    private volatile Runnable sessionChanged = () -> { };

    public void setSessionPreferencesChanged(Runnable callback) {
        this.sessionPreferencesChanged = callback;
    }

    public void sessionPreferencesChanged() {
        sessionPreferencesChanged.run();
    }

    // Mutable state accessed via getters/setters — volatile for thread safety
    private volatile ClaudeSession session;
    private volatile JBCefBrowser browser;
    private volatile IdeBackground ideBackground;
    private volatile String currentModel = DEFAULT_MODEL;
    private volatile String currentProvider = DEFAULT_PROVIDER;
    private volatile boolean disposed = false;
    private volatile long sessionTransitionGeneration;
    private volatile boolean sessionTransitionPending;

    /** Both the session manager and in-place Codex thread switches own this tab's binding. */
    public synchronized long beginSessionTransition() {
        sessionTransitionPending = true;
        return ++sessionTransitionGeneration;
    }

    /** A delayed stop or history read must never release a newer selection. */
    public synchronized void finishSessionTransition(long generation) {
        if (sessionTransitionGeneration == generation) {
            sessionTransitionPending = false;
        }
    }

    /** Recovery must keep the page that owns the pending selection and its callbacks. */
    public boolean isSessionTransitionPending() {
        return sessionTransitionPending;
    }

    /** Detect even a rejected selection that started and finished during a draft handoff. */
    public long getSessionTransitionGeneration() {
        return sessionTransitionGeneration;
    }

    /**
     * JavaScript callback interface.
     */
    public interface JsCallback {
        void callJavaScript(String functionName, String... args);
        String escapeJs(String str);

        default void executeJavaScript(String jsCode) {
        }

        /**
         * Capture a queued script sender bound to the originating browser and page.
         * Implementations without lifecycle-aware delivery reject deferred replies.
         */
        default JsSender captureJavaScriptExecutor() {
            return ignored -> false;
        }
    }

    /**
     * A queued script sender bound to the originating browser and page. Reports
     * whether the page still accepted the script, so callers holding resources
     * for the reply (e.g. clipboard snapshots) can release them immediately when
     * delivery can no longer happen.
     */
    @FunctionalInterface
    public interface JsSender {
        /**
         * Queue a script only while the captured browser page still owns the reply.
         *
         * @param script JavaScript to deliver to the originating page
         * @return whether the page accepted the queued script
         */
        boolean send(String script);
    }

    public HandlerContext(
            Project project,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            CodemossSettingsService settingsService,
            JsCallback jsCallback
    ) {
        this(project, claudeSDKBridge, codexSDKBridge, null, settingsService, jsCallback, () -> true, () -> null);
    }

    public HandlerContext(
            Project project,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            CodemossSettingsService settingsService,
            JsCallback jsCallback,
            BooleanSupplier activeContentSupplier,
            Supplier<String> contentTitleSupplier
    ) {
        this(project, claudeSDKBridge, codexSDKBridge, null, settingsService, jsCallback,
                activeContentSupplier, contentTitleSupplier);
    }

    public HandlerContext(
            Project project,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            GrokSDKBridge grokSDKBridge,
            CodemossSettingsService settingsService,
            JsCallback jsCallback,
            BooleanSupplier activeContentSupplier,
            Supplier<String> contentTitleSupplier
    ) {
        this(project, claudeSDKBridge, codexSDKBridge, grokSDKBridge, null, settingsService, jsCallback,
                activeContentSupplier, contentTitleSupplier);
    }

    public HandlerContext(
            Project project,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            GrokSDKBridge grokSDKBridge,
            ZcodeSDKBridge zcodeSDKBridge,
            CodemossSettingsService settingsService,
            JsCallback jsCallback,
            BooleanSupplier activeContentSupplier,
            Supplier<String> contentTitleSupplier
    ) {
        this.project = project;
        this.claudeSDKBridge = claudeSDKBridge;
        this.codexSDKBridge = codexSDKBridge;
        this.grokSDKBridge = grokSDKBridge;
        this.zcodeSDKBridge = zcodeSDKBridge;
        this.settingsService = settingsService;
        this.jsCallback = jsCallback;
        this.activeContentSupplier = activeContentSupplier == null ? () -> true : activeContentSupplier;
        this.contentTitleSupplier = contentTitleSupplier == null ? () -> null : contentTitleSupplier;
    }

    // Getters
    public Project getProject() {
        return project;
    }

    public ClaudeSDKBridge getClaudeSDKBridge() {
        return claudeSDKBridge;
    }

    public CodexSDKBridge getCodexSDKBridge() {
        return codexSDKBridge;
    }

    public GrokSDKBridge getGrokSDKBridge() {
        return grokSDKBridge;
    }
    public ZcodeSDKBridge getZcodeSDKBridge() {
        return zcodeSDKBridge;
    }

    public CodemossSettingsService getSettingsService() {
        return settingsService;
    }

    /**
     * Resolve the normalized effective working directory for the current project —
     * the custom working directory when configured and valid, otherwise the project
     * base path. This is the directory Claude runs in and the key history is stored
     * under, so history readers must use this instead of the raw base path.
     *
     * <p>Null-safe: returns the raw base path when no settings service is wired.
     */
    public String resolveEffectiveWorkingDirectory() {
        String basePath = project != null ? project.getBasePath() : null;
        if (settingsService == null) {
            return basePath;
        }
        return settingsService.getEffectiveWorkingDirectory(basePath);
    }

    public ClaudeSession getSession() {
        return session;
    }

    public JBCefBrowser getBrowser() {
        return browser;
    }

    public IdeBackground getIdeBackground() {
        return ideBackground;
    }

    public void syncIdeBackground(Boolean choice) {
        IdeBackground background = ideBackground;
        if (!disposed && background != null) {
            background.sync(choice, captureJavaScriptExecutor());
        }
    }

    public String getCurrentModel() {
        return currentModel;
    }

    public String getCurrentProvider() {
        return currentProvider;
    }

    public boolean isDisposed() {
        return disposed;
    }

    public boolean isActiveContent() {
        try {
            return activeContentSupplier.getAsBoolean();
        } catch (RuntimeException e) {
            return true;
        }
    }

    public String getContentTitle() {
        try {
            return contentTitleSupplier.get();
        } catch (RuntimeException e) {
            return null;
        }
    }

    public void activateContent() {
        if (!disposed) {
            contentActivator.run();
        }
    }

    /**
     * Describe this chat tab for a toast notification: the tab name to show, and
     * {@link #activateContent()} to bring the tab to the front when the toast is clicked.
     */
    public NotificationSource notificationSource() {
        return new NotificationSource(getContentTitle(), this::activateContent);
    }

    // Setters
    public void setSession(ClaudeSession session) {
        synchronized (this) {
            if (this.session == session) {
                return;
            }
            this.session = session;
        }
        sessionChanged.run();
    }

    public void setSessionChanged(Runnable callback) {
        sessionChanged = callback == null ? () -> { } : callback;
    }

    public void setBrowser(JBCefBrowser browser) {
        if (this.browser == browser) {
            return;
        }
        if (ideBackground != null) {
            ideBackground.dispose();
        }
        ideBackground = browser == null ? null : new IdeBackground(project, browser.getComponent());
        this.browser = browser;
    }

    public void setCurrentModel(String currentModel) {
        this.currentModel = currentModel;
    }

    public void setCurrentProvider(String currentProvider) {
        this.currentProvider = currentProvider;
    }

    public void setDisposed(boolean disposed) {
        this.disposed = disposed;
    }

    public void setContentActivator(Runnable contentActivator) {
        this.contentActivator = contentActivator == null ? () -> { } : contentActivator;
    }

    // JavaScript callback proxy methods
    public void callJavaScript(String functionName, String... args) {
        jsCallback.callJavaScript(functionName, args);
    }

    public String escapeJs(String str) {
        return jsCallback.escapeJs(str);
    }

    /**
     * Capture a lifecycle-bound queued reply before scheduling asynchronous handler work.
     * The queue preserves the original browser/page rather than targeting whichever page is current later.
     */
    public JsSender captureJavaScriptExecutor() {
        if (this.disposed) {
            return ignored -> false;
        }
        JsSender reply = this.jsCallback.captureJavaScriptExecutor();
        return jsCode -> !this.disposed && reply.send(jsCode);
    }

    /**
     * Execute JavaScript through the window's ordered webview event queue.
     * The queue marshals to the EDT and batches with callback events.
     */
    public void executeJavaScriptQueued(String jsCode) {
        if (this.disposed || this.jsCallback == null) {
            return;
        }
        this.jsCallback.executeJavaScript(jsCode);
    }
}
