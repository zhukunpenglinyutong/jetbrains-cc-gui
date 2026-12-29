package com.github.claudecodegui.ui;

import com.github.claudecodegui.session.QuickFixTarget;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.session.SessionExecutionState;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.settings.SessionSupplierCatalog;
import com.github.claudecodegui.handler.AgentHandler;
import com.github.claudecodegui.handler.ClipboardHandler;
import com.github.claudecodegui.handler.ContextHandler;
import com.github.claudecodegui.handler.SideQuestionHandler;
import com.github.claudecodegui.handler.CodexInteractionHandler;
import com.github.claudecodegui.handler.CodexNativeDataHandler;
import com.github.claudecodegui.handler.CodexWorkspaceDiffHandler;
import com.github.claudecodegui.handler.CodexMcpServerHandler;
import com.github.claudecodegui.handler.CodexPetHandler;
import com.github.claudecodegui.handler.CliModelsHandler;
import com.github.claudecodegui.handler.CliStatusHandler;
import com.github.claudecodegui.handler.DshHostHandler;
import com.github.claudecodegui.handler.DependencyHandler;
import com.github.claudecodegui.handler.DiffHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.history.HistoryHandler;
import com.github.claudecodegui.handler.McpServerHandler;
import com.github.claudecodegui.handler.marketplace.McpMarketplaceHandler;
import com.github.claudecodegui.handler.importer.McpServerImportHandler;
import com.github.claudecodegui.handler.core.MessageDispatcher;
import com.github.claudecodegui.handler.NodeProcessHandler;
import com.github.claudecodegui.handler.PermissionHandler;
import com.github.claudecodegui.handler.PromptEnhancerHandler;
import com.github.claudecodegui.handler.PromptHandler;
import com.github.claudecodegui.handler.provider.CustomModelPricingHandler;
import com.github.claudecodegui.handler.provider.ModelProviderHandler;
import com.github.claudecodegui.handler.provider.ProviderHandler;
import com.github.claudecodegui.handler.provider.claude.ClaudePlanUsageHandler;
import com.github.claudecodegui.handler.provider.gemini.GeminiPlanUsageHandler;
import com.github.claudecodegui.handler.provider.grok.GrokPlanUsageHandler;
import com.github.claudecodegui.handler.provider.omp.OmpApprovalModeHandler;
import com.github.claudecodegui.handler.provider.omp.OmpPlanUsageHandler;
import com.github.claudecodegui.handler.QueueRecoveryHandler;
import com.github.claudecodegui.handler.RewindHandler;
import com.github.claudecodegui.handler.SessionHandler;
import com.github.claudecodegui.handler.SettingsHandler;
import com.github.claudecodegui.handler.HookHandler;
import com.github.claudecodegui.handler.SkillHandler;
import com.github.claudecodegui.handler.TabHandler;
import com.github.claudecodegui.handler.UsagePushService;
import com.github.claudecodegui.handler.WindowEventHandler;
import com.github.claudecodegui.handler.file.FileExportHandler;
import com.github.claudecodegui.handler.file.FileHandler;
import com.github.claudecodegui.handler.file.OpenClassHandler;
import com.github.claudecodegui.handler.file.UndoFileHandler;
import com.github.claudecodegui.permission.PermissionService;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.common.MarkerCliBridge;
import com.github.claudecodegui.provider.gemini.GeminiCliBridge;
import java.util.Map;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.github.claudecodegui.session.SessionLifecycleManager;
import com.github.claudecodegui.session.StreamMessageCoalescer;
import com.github.claudecodegui.util.JBCefBrowserFactory;
import com.github.claudecodegui.util.JsUtils;
import com.github.claudecodegui.util.MessageJsonConverter;
import com.google.gson.JsonObject;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.IconLoader;
import com.intellij.openapi.wm.ToolWindow;
import com.intellij.ui.content.Content;
import com.intellij.ui.jcef.JBCefBrowser;
import com.intellij.util.concurrency.AppExecutorUtil;

import javax.swing.*;
import java.util.EnumMap;
import java.util.List;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;

/**
 * Delegates for initialization setup and runtime operations:
 * handler registration, permission setup, tab status, QuickFix, and frontend ready handling.
 */
public class ChatWindowDelegate {

    private static final Logger LOG = Logger.getInstance(ChatWindowDelegate.class);
    private static final String NODE_PATH_PROPERTY_KEY = "claude.code.node.path";
    private static final String PERMISSION_MODE_PROPERTY_KEY = "claude.code.permission.mode";
    private static final int STATUS_RESET_DELAY_SECONDS = 5;

    public enum TabAnswerStatus {
        IDLE,
        ANSWERING,
        COMPLETED,
        /** The turn ended with an error: the tab strip shows a red dot. */
        ERROR
    }

    public interface DelegateHost {
        Project getProject();
        ClaudeSDKBridge getClaudeSDKBridge();
        CodexSDKBridge getCodexSDKBridge();
        default com.github.claudecodegui.provider.grok.GrokSDKBridge getGrokSDKBridge() {
            return null;
        }
        default com.github.claudecodegui.provider.zcode.ZcodeSDKBridge getZcodeSDKBridge() {
            return null;
        }
        Map<String, MarkerCliBridge> getCliBridges();
        ClaudeSession getSession();
        CodemossSettingsService getSettingsService();
        JPanel getMainPanel();
        JBCefBrowser getBrowser();
        boolean isDisposed();
        void callJavaScript(String fn, String... args);
        void executeJavaScriptCode(String jsCode);

        /**
         * Capture an ordered script sender for the current browser page.
         */
        HandlerContext.JsSender captureJavaScriptExecutor();

        Content getParentContent();
        String getOriginalTabName();
        void setOriginalTabName(String name);
        String getSessionId();
        boolean isActiveContent();
        void activateContent();
        HandlerContext getHandlerContext();
        void setHandlerContext(HandlerContext ctx);
        void setMessageDispatcher(MessageDispatcher d);
        void setPermissionHandler(PermissionHandler h);
        void setHistoryHandler(HistoryHandler h);
        HistoryHandler getHistoryHandler();
        SessionLifecycleManager getSessionLifecycleManager();
        StreamMessageCoalescer getStreamCoalescer();
        /** Drain pre-replay deltas and report a reset awaiting the next block's first delta. */
        boolean flushPendingStreamingDeltasForReplay();
        /** Read the thinking status from the current session callback. */
        boolean isStreamingThinking();
        WebviewWatchdog getWebviewWatchdog();
        PermissionHandler getPermissionHandler();
        void interruptDueToPermissionDenial();
        default void interruptDueToPermissionDenial(ClaudeSession owner) {
            if (getSession() == owner) {
                interruptDueToPermissionDenial();
            }
        }
        boolean isFrontendReady();
        boolean isRuntimeRecoveryPage();
        void setFrontendReady(boolean ready);
        void onHistoryRenderComplete(long commitEpoch);
        void onSurfaceDamageApplied(String token, String phase, boolean applied);
        void setSlashCommandsFetched(boolean fetched);
        void setFetchedSlashCommandsCount(int count);
        void persistTabSessionState();
        void loadRestoredHistoryManually();
        void cancelRestoredHistoryLoad(String requestId);
        void retireRestoredHistory();

        /**
         * Soft-reload the currently active session's transcript without interrupting
         * any in-flight turn.
         * <p>Invoked when the user re-opens the session that is already active —
         * refreshes the transcript from the server instead of tearing the session
         * down (interrupt + recreate). Safe to call while a turn is streaming: the
         * reload is deferred to stream end.</p>
         */
        void reloadActiveSessionMessages();

        /**
         * Push a full snapshot of the current in-memory transcript to realign a drifted webview.
         *
         * @param reason diagnostic label for logging
         */
        default void replayCurrentSessionSnapshot(String reason) {
        }
    }

    private final DelegateHost host;
    private final Consumer<Runnable> uiScheduler;
    private final AtomicReference<SessionExecutionState> pendingActivity = new AtomicReference<>();
    private final AtomicBoolean executionUpdateQueued = new AtomicBoolean();
    private SessionState observedExecutionOwner;
    private boolean executionObserverDisposed;
    private Content tooltipContent;
    private String previousTooltip;
    private String appliedTooltip;
    private volatile boolean unread;
    /** Content currently painted with a status dot, and what it looked like before. */
    private Content indicatorContent;
    private Icon indicatorBaseIcon;
    private Boolean indicatorBaseVisibility;
    private Icon indicatorAppliedIcon;
    private final Map<TabIndicator, Icon> indicatorIcons = new EnumMap<>(TabIndicator.class);
    private volatile TabAnswerStatus currentTabStatus = TabAnswerStatus.IDLE;
    /** A finished turn failed and its tab has not been looked at yet; red outlives the timer. */
    private volatile boolean failedTurn;

    /**
     * The single dot in the tab strip, in precedence order: a running turn is
     * blue, a failed turn is red, a finished turn (read or not) is green.
     * The tab name is never rewritten; the dot carries the state.
     */
    enum TabIndicator {
        WAITING("/icons/tab-status-waiting.svg"),
        ANSWERING("/icons/tab-status-streaming.svg"),
        ERROR("/icons/tab-status-error.svg"),
        COMPLETED("/icons/tab-status-completed.svg");

        private final String iconPath;

        TabIndicator(String iconPath) {
            this.iconPath = iconPath;
        }
    }
    private ScheduledFuture<?> statusResetTask;
    private record QuickFixRequest(ClaudeSession session, String prompt, QuickFixTarget target, MessageCallback callback) { }
    private final AtomicReference<QuickFixRequest> pendingQuickFix = new AtomicReference<>();
    // Reference to the SettingsHandler for clean theme-callback unregistration on dispose.
    private com.github.claudecodegui.handler.SettingsHandler settingsHandler;
    private volatile ClipboardHandler clipboardHandler;
    private QueueRecoveryHandler queueRecoveryHandler;
    private CodexInteractionHandler codexInteractionHandler;

    public ChatWindowDelegate(DelegateHost host) {
        this(host, runnable -> ApplicationManager.getApplication().invokeLater(runnable));
    }

    ChatWindowDelegate(DelegateHost host, Consumer<Runnable> uiScheduler) {
        this.host = host;
        this.uiScheduler = uiScheduler;
    }

    public boolean hasUnread() {
        return unread;
    }

    public synchronized void bindExecutionState() {
        if (executionObserverDisposed || host.isDisposed()) {
            return;
        }
        ClaudeSession session = host.getSession();
        SessionState owner = session == null ? null : session.getState();
        if (owner != observedExecutionOwner) {
            if (observedExecutionOwner != null) {
                observedExecutionOwner.setExecutionChangeListener(null);
            }
            observedExecutionOwner = owner;
            if (owner != null) {
                owner.setExecutionChangeListener(this::queueExecutionRefresh);
            }
        }
        queueExecutionRefresh();
    }

    private void queueExecutionRefresh() {
        if (!host.isDisposed() && executionUpdateQueued.compareAndSet(false, true)) {
            uiScheduler.accept(() -> {
                executionUpdateQueued.set(false);
                if (!host.isDisposed()) {
                    renderTabIndicator();
                }
            });
        }
    }

    // Rebinding a provider, runtime or history replaces this object. An ID assigned
    // during a live turn preserves it, so a pending reply still belongs to the tab.
    private SessionExecutionState currentExecution() {
        ClaudeSession session = host.getSession();
        return session == null ? null : session.getState().getExecutionState();
    }

    public void onAssistantActivity() {
        onAssistantActivity(host.getSession());
    }

    /** Coalesce streaming notifications per binding, even when the EDT is behind. */
    public void onAssistantActivity(ClaudeSession source) {
        if (source == null || host.isDisposed() || unread) {
            return;
        }
        SessionExecutionState owner = source.getState().getExecutionState();
        SessionExecutionState pending;
        do {
            pending = pendingActivity.get();
            if (pending == owner || currentExecution() != owner) {
                return;
            }
        } while (!pendingActivity.compareAndSet(pending, owner));
        uiScheduler.accept(() -> {
            if (!pendingActivity.compareAndSet(owner, null) || host.isDisposed()
                    || currentExecution() != owner || isChatVisibleForReading() || unread) {
                return;
            }
            unread = true;
            renderTabIndicator();
            host.persistTabSessionState();
        });
    }

    private boolean isChatVisibleForReading() {
        return host.isFrontendReady() && host.isActiveContent() && host.getMainPanel().isShowing();
    }

    /** Selection alone is insufficient while a hidden or reloading page cannot show the reply. */
    public void markTabReadIfVisible() {
        if (!unread && !failedTurn) {
            return;
        }
        SessionExecutionState owner = currentExecution();
        uiScheduler.accept(() -> {
            if (!host.isDisposed() && currentExecution() == owner
                    && (unread || failedTurn) && isChatVisibleForReading()) {
                unread = false;
                failedTurn = false;
                renderTabIndicator();
                host.persistTabSessionState();
            }
        });
    }

    public void restoreUnread(boolean savedUnread) {
        unread = savedUnread;
        failedTurn = false;
        refreshTabIndicator();
    }

    /**
     * A turn ended with an error: paint the tab red. A visible tab holds the red dot
     * for the same short window as a completed turn; a hidden tab keeps it until the
     * failure is read, so it does not disappear before the user looks at the tab.
     */
    public void onTurnFailed() {
        onTurnFailed(host.getSession());
    }

    public void onTurnFailed(ClaudeSession source) {
        if (source == null || host.isDisposed()) {
            return;
        }
        // A newer turn on the same binding also supersedes a queued failure.
        Object turn = source.getState().getTurnOwner();
        uiScheduler.accept(() -> {
            if (host.isDisposed() || host.getSession() != source || !source.getState().isCurrentTurn(turn)) {
                return;
            }
            if (isChatVisibleForReading()) {
                updateTabStatus(TabAnswerStatus.ERROR);
                return;
            }
            if (failedTurn) {
                return;
            }
            failedTurn = true;
            // A failed turn is not an unread reply; red is the only state worth keeping.
            unread = false;
            currentTabStatus = TabAnswerStatus.IDLE;
            if (statusResetTask != null && !statusResetTask.isDone()) {
                statusResetTask.cancel(false);
                statusResetTask = null;
            }
            renderTabIndicator();
            host.persistTabSessionState();
        });
    }

    public void refreshTabIndicator() {
        uiScheduler.accept(() -> {
            if (!host.isDisposed()) {
                renderTabIndicator();
            }
        });
    }

    /**
     * Paint the highest-priority status dot and restore the original icon when none applies.
     * The tab label repaints on setIcon and reads SHOW_CONTENT_ICON only then, so the flag is
     * always written first. Content is compared by identity because a detached and reattached
     * tab reads as a different Content, and the old one must get its icon back.
     */
    private void renderTabIndicator() {
        Content content = host.getParentContent();
        TabIndicator indicator = resolveTabIndicator();
        if (tooltipContent != null && (tooltipContent != content || indicator != TabIndicator.WAITING)) {
            if (java.util.Objects.equals(tooltipContent.getDescription(), appliedTooltip)) {
                tooltipContent.setDescription(previousTooltip);
            }
            tooltipContent = null;
        }
        if (content != null && indicator == TabIndicator.WAITING && tooltipContent == null) {
            tooltipContent = content;
            previousTooltip = content.getDescription();
            appliedTooltip = ClaudeCodeGuiBundle.message("tab.status.waitingForResponse");
            content.setDescription(appliedTooltip);
        }
        if (indicatorContent != null && (indicator == null || indicatorContent != content)) {
            restoreIndicatorIcon();
        }
        if (indicator == null || content == null) {
            return;
        }
        Icon target = iconFor(indicator);
        if (indicatorContent == null) {
            indicatorContent = content;
            indicatorBaseIcon = content.getIcon();
            indicatorBaseVisibility = content.getUserData(ToolWindow.SHOW_CONTENT_ICON);
            content.putUserData(ToolWindow.SHOW_CONTENT_ICON, true);
            content.setIcon(target);
            indicatorAppliedIcon = target;
        } else if (indicatorAppliedIcon != target) {
            content.setIcon(target);
            indicatorAppliedIcon = target;
        }
    }

    private void restoreIndicatorIcon() {
        Content content = indicatorContent;
        Icon applied = indicatorAppliedIcon;
        Icon base = indicatorBaseIcon;
        Boolean visibility = indicatorBaseVisibility;
        indicatorContent = null;
        indicatorAppliedIcon = null;
        indicatorBaseIcon = null;
        indicatorBaseVisibility = null;
        // Another party may have replaced the icon; only undo our own paint.
        if (content != null && content.getIcon() == applied) {
            content.putUserData(ToolWindow.SHOW_CONTENT_ICON, visibility);
            content.setIcon(base);
        }
    }

    private TabIndicator resolveTabIndicator() {
        ClaudeSession session = host.getSession();
        boolean waiting = session != null && session.getState().getExecutionSnapshot().phase()
                == SessionExecutionState.Phase.WAITING_USER;
        return resolveTabIndicator(currentTabStatus, unread, failedTurn, waiting);
    }

    static TabIndicator resolveTabIndicator(TabAnswerStatus status, boolean unread, boolean failed) {
        return resolveTabIndicator(status, unread, failed, false);
    }

    static TabIndicator resolveTabIndicator(TabAnswerStatus status, boolean unread, boolean failed, boolean waiting) {
        if (waiting) {
            return TabIndicator.WAITING;
        }
        if (status == TabAnswerStatus.ANSWERING) {
            return TabIndicator.ANSWERING;
        }
        if (failed || status == TabAnswerStatus.ERROR) {
            return TabIndicator.ERROR;
        }
        return unread || status == TabAnswerStatus.COMPLETED ? TabIndicator.COMPLETED : null;
    }

    private Icon iconFor(TabIndicator indicator) {
        return indicatorIcons.computeIfAbsent(
                indicator, key -> IconLoader.getIcon(key.iconPath, ChatWindowDelegate.class));
    }

    private void applyNodePathToBridges(String path) {
        ClaudeSDKBridge claudeSDKBridge = host.getClaudeSDKBridge();
        CodexSDKBridge codexSDKBridge = host.getCodexSDKBridge();
        if (claudeSDKBridge != null) {
            claudeSDKBridge.setNodeExecutable(path);
        }
        if (codexSDKBridge != null) {
            codexSDKBridge.setNodeExecutable(path);
        }
        Map<String, MarkerCliBridge> cliBridges = host.getCliBridges();
        if (cliBridges != null) {
            for (MarkerCliBridge bridge : cliBridges.values()) {
                if (bridge != null) {
                    bridge.setNodeExecutable(path);
                }
            }
        }
    }

    private void applySessionIdToBridges(String sessionId) {
        ClaudeSDKBridge claudeSDKBridge = host.getClaudeSDKBridge();
        CodexSDKBridge codexSDKBridge = host.getCodexSDKBridge();
        if (claudeSDKBridge != null) {
            claudeSDKBridge.setSessionId(sessionId);
        }
        if (codexSDKBridge != null) {
            codexSDKBridge.setSessionId(sessionId);
        }
        Map<String, MarkerCliBridge> cliBridges = host.getCliBridges();
        if (cliBridges != null) {
            for (MarkerCliBridge bridge : cliBridges.values()) {
                if (bridge != null) {
                    bridge.setSessionId(sessionId);
                }
            }
        }
        // Grok is not a MarkerCliBridge. Its daemon reads CLAUDE_SESSION_ID once at
        // launch; PermissionService only sees files under this same id.
        com.github.claudecodegui.provider.grok.GrokSDKBridge grokSDKBridge = host.getGrokSDKBridge();
        if (grokSDKBridge != null) {
            grokSDKBridge.setSessionId(sessionId);
        }
    }

    public void loadNodePathFromSettings() {
        ClaudeSDKBridge claudeSDKBridge = host.getClaudeSDKBridge();
        try {
            PropertiesComponent props = PropertiesComponent.getInstance();
            String savedNodePath = props.getValue(NODE_PATH_PROPERTY_KEY);

            if (savedNodePath != null && !savedNodePath.trim().isEmpty()) {
                String path = savedNodePath.trim();
                applyNodePathToBridges(path);
                // The webview initializer performs the authoritative verification on its
                // preparation worker before creating the browser. Avoid starting a duplicate
                // subprocess here; this constructor path must remain non-blocking.
                LOG.info("Using manually configured Node.js path: " + path
                        + " (verification deferred to webview preparation)");
            } else {
                // WebviewInitializer owns the startup preparation and performs the single
                // background detection there. Keeping construction free of a second probe
                // avoids duplicate shell processes and competing writes to the shared cache.
                LOG.info("No saved Node.js path; deferring detection to webview preparation...");
            }
        } catch (Exception e) {
            LOG.error("Failed to load Node.js path: " + e.getMessage(), e);
        }
    }

    public void loadPermissionModeFromSettings() {
        try {
            PropertiesComponent props = PropertiesComponent.getInstance();
            String savedMode = props.getValue(PERMISSION_MODE_PROPERTY_KEY);
            if (savedMode != null && !savedMode.trim().isEmpty()) {
                String mode = savedMode.trim();
                ClaudeSession session = host.getSession();
                if (session != null) {
                    session.setPermissionMode(mode);
                    host.persistTabSessionState();
                    LOG.info("Loaded permission mode from settings: " + mode);
                    com.github.claudecodegui.notifications.ClaudeNotifier.setMode(host.getProject(), mode);
                }
            }
        } catch (Exception e) {
            LOG.warn("Failed to load permission mode: " + e.getMessage());
        }
    }

    public void savePermissionModeToSettings(String mode) {
        try {
            PropertiesComponent props = PropertiesComponent.getInstance();
            props.setValue(PERMISSION_MODE_PROPERTY_KEY, mode);
            LOG.info("Saved permission mode to settings: " + mode);
        } catch (Exception e) {
            LOG.warn("Failed to save permission mode: " + e.getMessage());
        }
    }

    /**
     * Intentionally a no-op for startup.
     * <p>
     * vscode-cc-gui only writes {@code ~/.claude/settings.json} when the user
     * switches/saves a provider — never when the chat window opens. Auto-sync on
     * open risked overwriting user/cc-switch credentials with an incomplete
     * (empty env) provider payload. Provider switch still calls
     * {@link CodemossSettingsService#applyActiveProviderToClaudeSettings()}.
     */
    public void syncActiveProvider() {
        try {
            // Repair-only pass: fills in provider-managed fields that are missing
            // from ~/.claude/settings.json, never overwrites existing values.
            // Local / CLI Login modes are skipped inside the manager.
            boolean repaired = host.getSettingsService().repairActiveProviderToClaudeSettings();
            if (repaired) {
                LOG.info("[ClaudeSDKToolWindow] Repaired missing provider fields in global settings");
            } else {
                LOG.info("[ClaudeSDKToolWindow] No missing provider fields to repair");
            }
        } catch (Exception e) {
            LOG.warn("Failed to sync active provider on startup: " + e.getMessage());
        }
    }

    public String setupPermissionService() {
        ClaudeSDKBridge claudeSDKBridge = host.getClaudeSDKBridge();
        CodexSDKBridge codexSDKBridge = host.getCodexSDKBridge();
        Project project = host.getProject();
        String sessionId = claudeSDKBridge.getSessionId();

        if ((sessionId == null || sessionId.isEmpty()) && codexSDKBridge != null) {
            sessionId = codexSDKBridge.getSessionId();
        }
        if (sessionId == null || sessionId.isEmpty()) {
            Map<String, MarkerCliBridge> cliBridges = host.getCliBridges();
            if (cliBridges != null) {
                for (MarkerCliBridge bridge : cliBridges.values()) {
                    if (bridge == null) {
                        continue;
                    }
                    String candidate = bridge.getSessionId();
                    if (candidate != null && !candidate.isEmpty()) {
                        sessionId = candidate;
                        break;
                    }
                }
            }
        }

        if (sessionId == null || sessionId.isEmpty()) {
            LOG.warn("Failed to get session ID from bridges, generating fallback UUID");
            sessionId = java.util.UUID.randomUUID().toString();
        }

        applySessionIdToBridges(sessionId);
        LOG.info("Unified bridge sessionId for PermissionService routing: " + sessionId);

        PermissionService permissionService = PermissionService.getInstance(project, sessionId);
        permissionService.start();
        permissionService.registerDialogShower(project, (toolName, inputs, toolUseId) ->
            host.getPermissionHandler().showFrontendPermissionDialog(toolName, inputs, toolUseId));
        permissionService.registerAskUserQuestionDialogShower(project, (requestId, questionsData) ->
            host.getPermissionHandler().showAskUserQuestionDialog(requestId, questionsData));
        permissionService.registerPlanApprovalDialogShower(project, new PermissionService.PlanApprovalDialogShower() {
            @Override
            public java.util.concurrent.CompletableFuture<JsonObject> showPlanApprovalDialog(String requestId, JsonObject planData) {
                return host.getPermissionHandler().showPlanApprovalDialog(requestId, planData);
            }

            @Override
            public Consumer<String> captureModeChange() {
                return captureApprovedPlanMode();
            }
        });
        LOG.info("Started permission service with frontend dialog, AskUserQuestion dialog, and PlanApproval dialog for project: " + project.getName());
        return sessionId;
    }

    // Node has already changed the live runtime. Only mirror an acknowledged
    // mode into the tab that opened the dialog, without sending another set_mode.
    private Consumer<String> captureApprovedPlanMode() {
        ClaudeSession session = host.getSession();
        if (session == null || !"claude".equals(session.getProvider())) {
            return mode -> { };
        }
        Object owner = session.getState().getTurnOwner();
        String originalMode = session.getPermissionMode();
        return mode -> ApplicationManager.getApplication().invokeLater(() -> {
            if (host.isDisposed() || host.getSession() != session || !session.getState().isCurrentTurn(owner)
                    || !"claude".equals(session.getProvider()) || !java.util.Objects.equals(originalMode, session.getPermissionMode())) {
                return;
            }
            switch (session.getState().getExecutionSnapshot().phase()) {
                case STOPPING, CANCELLED, FAILED -> { return; }
                default -> { }
            }
            session.setPermissionMode(mode);
            savePermissionModeToSettings(mode);
            host.persistTabSessionState();
            com.github.claudecodegui.notifications.ClaudeNotifier.setMode(host.getProject(), mode);
            host.callJavaScript("window.onModeReceived", mode, "claude");
        });
    }

    public void initializeHandlers() {
        Project project = host.getProject();
        ClaudeSDKBridge claudeSDKBridge = host.getClaudeSDKBridge();
        CodexSDKBridge codexSDKBridge = host.getCodexSDKBridge();
        CodemossSettingsService settingsService = host.getSettingsService();

        HandlerContext.JsCallback jsCallback = new HandlerContext.JsCallback() {
            @Override
            public void callJavaScript(String functionName, String... args) {
                host.callJavaScript(functionName, args);
            }
            @Override
            public void executeJavaScript(String jsCode) {
                host.executeJavaScriptCode(jsCode);
            }
            @Override
            public HandlerContext.JsSender captureJavaScriptExecutor() {
                return host.captureJavaScriptExecutor();
            }
            @Override
            public String escapeJs(String str) {
                return JsUtils.escapeJs(str);
            }
        };

        HandlerContext handlerContext = new HandlerContext(
                project,
                claudeSDKBridge,
                codexSDKBridge,
                host.getGrokSDKBridge(),
                host.getZcodeSDKBridge(),
                settingsService,
                jsCallback,
                host::isActiveContent,
                () -> {
                    String originalTabName = host.getOriginalTabName();
                    if (originalTabName != null && !originalTabName.isBlank()) {
                        return originalTabName;
                    }
                    Content content = host.getParentContent();
                    return content == null ? null : content.getDisplayName();
                });
        handlerContext.setContentActivator(host::activateContent);
        handlerContext.setSession(host.getSession());
        host.setHandlerContext(handlerContext);

        MessageDispatcher messageDispatcher = new MessageDispatcher();
        host.setMessageDispatcher(messageDispatcher);

        messageDispatcher.registerHandler(new ProviderHandler(handlerContext));
        messageDispatcher.registerHandler(new ClaudePlanUsageHandler(handlerContext));
        messageDispatcher.registerHandler(new GeminiPlanUsageHandler(handlerContext));
        messageDispatcher.registerHandler(new GrokPlanUsageHandler(handlerContext));
        messageDispatcher.registerHandler(new OmpPlanUsageHandler(handlerContext));
        messageDispatcher.registerHandler(new OmpApprovalModeHandler(handlerContext, host::persistTabSessionState));
        messageDispatcher.registerHandler(new CustomModelPricingHandler(handlerContext, settingsService));
        messageDispatcher.registerHandler(new McpServerHandler(handlerContext));
        messageDispatcher.registerHandler(new McpMarketplaceHandler(handlerContext));
        messageDispatcher.registerHandler(new McpServerImportHandler(handlerContext));
        messageDispatcher.registerHandler(new CodexMcpServerHandler(handlerContext, settingsService.getCodexMcpServerManager()));
        messageDispatcher.registerHandler(new CodexPetHandler(handlerContext));
        messageDispatcher.registerHandler(new SkillHandler(handlerContext));
        messageDispatcher.registerHandler(new HookHandler(handlerContext));
        messageDispatcher.registerHandler(new FileHandler(handlerContext));
        this.settingsHandler = new SettingsHandler(handlerContext);
        messageDispatcher.registerHandler(this.settingsHandler);
        messageDispatcher.registerHandler(new SessionHandler(handlerContext,
                () -> host.getPermissionHandler().clearPendingRequests()));
        messageDispatcher.registerHandler(new ContextHandler(handlerContext));
        messageDispatcher.registerHandler(new SideQuestionHandler(handlerContext));
        queueRecoveryHandler = new QueueRecoveryHandler(handlerContext);
        messageDispatcher.registerHandler(queueRecoveryHandler);
        messageDispatcher.registerHandler(new FileExportHandler(handlerContext));
        messageDispatcher.registerHandler(new DiffHandler(handlerContext));
        messageDispatcher.registerHandler(new PromptEnhancerHandler(handlerContext));
        messageDispatcher.registerHandler(new AgentHandler(handlerContext));
        messageDispatcher.registerHandler(new PromptHandler(handlerContext));
        messageDispatcher.registerHandler(new TabHandler(handlerContext));
        messageDispatcher.registerHandler(new RewindHandler(handlerContext));
        messageDispatcher.registerHandler(new UndoFileHandler(handlerContext));
        messageDispatcher.registerHandler(new DependencyHandler(handlerContext));
        messageDispatcher.registerHandler(new CliModelsHandler(handlerContext));
        messageDispatcher.registerHandler(new CliStatusHandler(handlerContext));
        messageDispatcher.registerHandler(new DshHostHandler(handlerContext));
        this.clipboardHandler = new ClipboardHandler(handlerContext);
        messageDispatcher.registerHandler(this.clipboardHandler);
        messageDispatcher.registerHandler(new NodeProcessHandler(handlerContext));
        this.codexInteractionHandler = new CodexInteractionHandler(handlerContext);
        messageDispatcher.registerHandler(this.codexInteractionHandler);
        messageDispatcher.registerHandler(new CodexNativeDataHandler(handlerContext));
        messageDispatcher.registerHandler(new CodexWorkspaceDiffHandler(handlerContext));

        messageDispatcher.registerHandler(new WindowEventHandler(handlerContext, new WindowEventHandler.Callback() {
            @Override public void onHeartbeat(String content) { handleHeartbeat(content); }
            @Override public void onTabLoadingChanged(boolean loading) { updateTabLoadingState(loading); }
            @Override public void onTabStatusChanged(String statusStr) {
                TabAnswerStatus status;
                switch (statusStr) {
                    case "answering":
                        status = TabAnswerStatus.ANSWERING;
                        break;
                    case "completed":
                        status = TabAnswerStatus.COMPLETED;
                        break;
                    default:
                        status = TabAnswerStatus.IDLE;
                        break;
                }
                updateTabStatus(status);
            }
            @Override public void onCreateNewSession() {
                host.getSessionLifecycleManager().createNewSession();
            }
            @Override public void onCreateNewSession(String transitionToken) {
                if (transitionToken == null) {
                    onCreateNewSession();
                } else {
                    host.getSessionLifecycleManager().createNewSession(transitionToken);
                }
            }
            @Override public void onCreateNewSession(String transitionToken, String provider) {
                if (provider == null) {
                    onCreateNewSession(transitionToken);
                } else {
                    host.getSessionLifecycleManager().createNewSession(transitionToken, provider);
                }
            }
            @Override public void onFrontendReady() { handleFrontendReady(); }
            @Override public void onHistoryRenderComplete(long commitEpoch) {
                host.onHistoryRenderComplete(commitEpoch);
            }
            @Override public void onSurfaceDamageApplied(
                    String token,
                    String phase,
                    boolean applied
            ) {
                host.onSurfaceDamageApplied(token, phase, applied);
            }
            @Override public void onRefreshSlashCommands() {
                host.getSessionLifecycleManager().fetchSlashCommandsOnStartup(true);
            }
            @Override public void onRequestTranscriptReplay() {
                ChatWindowDelegate.this.host.replayCurrentSessionSnapshot("tail_misaligned");
            }
        }));

        PermissionHandler permissionHandler = new PermissionHandler(handlerContext);
        permissionHandler.setSessionPermissionDeniedCallback(host::interruptDueToPermissionDenial);
        host.setPermissionHandler(permissionHandler);
        messageDispatcher.registerHandler(permissionHandler);

        HistoryHandler historyHandler = new HistoryHandler(handlerContext);
        historyHandler.setSessionLoadCallback(new HistoryHandler.SessionLoadCallback() {
            @Override public void onLoadSession(String sessionId, String projectPath, String provider, String model) {
                onLoadSession(sessionId, projectPath, provider, model, null);
            }

            @Override public void onLoadSession(String sessionId, String projectPath, String provider, String model, String transitionToken) {
            ClaudeSession current = host.getSession();
            boolean sameSession = current != null
                    && sessionId != null
                    && sessionId.equals(current.getSessionId())
                    && (provider == null || provider.trim().isEmpty()
                                || provider.equals(current.getProvider()));
            if (sameSession && transitionToken == null) {
                // Re-opening the very session already active: soft-reload its transcript
                // instead of interrupting the in-flight turn.
                LOG.info("[HistoryHandler] Same-session resume, soft-reloading transcript: " + sessionId);
                if (model != null && !model.trim().isEmpty()) {
                    // The payload model is webview-normalized (custom ids kept
                    // verbatim, retired built-ins already migrated there).
                    current.setModelVerbatim(model.trim());
                }
                host.reloadActiveSessionMessages();
            } else {
                if (transitionToken == null) {
                    host.getSessionLifecycleManager().loadHistorySession(sessionId, projectPath, provider, model);
                } else {
                    host.getSessionLifecycleManager().loadHistorySession(sessionId, projectPath, provider, model, transitionToken);
                }
            }
            }
        });
        historyHandler.setRestoredHistoryCallback(new HistoryHandler.RestoredHistoryCallback() {
            @Override
            public void onLoad() {
                host.loadRestoredHistoryManually();
            }

            @Override
            public void onCancel(String requestId) {
                host.cancelRestoredHistoryLoad(requestId);
            }

            @Override
            public void onCodexSessionSelected() {
                host.getSessionLifecycleManager().invalidatePendingTransition();
                host.retireRestoredHistory();
            }
        });
        host.setHistoryHandler(historyHandler);
        messageDispatcher.registerHandler(historyHandler);

        LOG.info("Registered " + messageDispatcher.getHandlerCount() + " message handlers");
    }

    public void initializeStatusBar() {
        ApplicationManager.getApplication().invokeLater(() -> {
            Project project = host.getProject();
            if (project == null || host.isDisposed()) { return; }

            ClaudeSession session = host.getSession();
            String mode = session != null ? session.getPermissionMode() : "default";
            com.github.claudecodegui.notifications.ClaudeNotifier.setMode(project, mode);

            String model = session != null ? session.getModel() : SessionState.DEFAULT_CLAUDE_MODEL_ID;
            com.github.claudecodegui.notifications.ClaudeNotifier.setModel(project, model);

            try {
                CodemossSettingsService settingsService = host.getSettingsService();
                String selectedId = settingsService.getSelectedAgentId();
                if (selectedId != null) {
                    JsonObject agent = settingsService.getAgent(selectedId);
                    if (agent != null) {
                        String agentName = agent.has("name") ? agent.get("name").getAsString() : "Agent";
                        com.github.claudecodegui.notifications.ClaudeNotifier.setAgent(project, agentName);
                    }
                }
            } catch (Exception e) {
                LOG.warn("Failed to set initial agent in status bar: " + e.getMessage());
            }
        });
    }

    /**
     * Paint the tab's status dot; the display name is never rewritten, so a turn no longer
     * renames the tab to "AI1..." while streaming or appends a localized completion word.
     */
    public void updateTabStatus(TabAnswerStatus status) {
        Content parentContent = host.getParentContent();
        if (parentContent == null) {
            LOG.warn("[TabStatus] Cannot update - parentContent is null");
            return;
        }

        // A new turn supersedes the previous turn's outcome.
        if (status == TabAnswerStatus.ANSWERING) {
            failedTurn = false;
        }

        // A failure owns the dot until the tab is read or a new turn starts: the
        // frontend's late completion echo must not repaint an errored turn green.
        if (failedTurn && (status == TabAnswerStatus.IDLE || status == TabAnswerStatus.COMPLETED)) {
            LOG.debug("[TabStatus] Keeping failed indicator instead of " + status);
            return;
        }
        if (status == TabAnswerStatus.COMPLETED && currentTabStatus == TabAnswerStatus.ERROR) {
            LOG.debug("[TabStatus] Keeping error indicator instead of completed");
            return;
        }

        // Loading stopping is not newer information than the turn finishing: keep the
        // terminal dot until its timer fires so a late showLoading(false) cannot erase it.
        if (status == TabAnswerStatus.IDLE
                && (currentTabStatus == TabAnswerStatus.COMPLETED
                        || currentTabStatus == TabAnswerStatus.ERROR)) {
            LOG.debug("[TabStatus] Keeping terminal indicator instead of idle");
            return;
        }

        if (status == currentTabStatus) {
            LOG.debug("[TabStatus] Skipping redundant update for tab: " + parentContent.getDisplayName());
            return;
        }

        currentTabStatus = status;

        if (statusResetTask != null && !statusResetTask.isDone()) {
            statusResetTask.cancel(false);
            statusResetTask = null;
        }

        if (status == TabAnswerStatus.COMPLETED || status == TabAnswerStatus.ERROR) {
            statusResetTask = AppExecutorUtil.getAppScheduledExecutorService().schedule(
                    () -> ApplicationManager.getApplication().invokeLater(this::clearStatusIndicator),
                    STATUS_RESET_DELAY_SECONDS, TimeUnit.SECONDS);
        }

        uiScheduler.accept(() -> {
            if (!host.isDisposed()) {
                renderTabIndicator();
            }
        });
    }

    /** A terminal dot owns its own deadline; a new ANSWERING already replaced it. */
    private void clearStatusIndicator() {
        if (host.isDisposed()
                || (currentTabStatus != TabAnswerStatus.COMPLETED
                        && currentTabStatus != TabAnswerStatus.ERROR)) {
            return;
        }
        currentTabStatus = TabAnswerStatus.IDLE;
        statusResetTask = null;
        renderTabIndicator();
    }

    @Deprecated
    public void updateTabLoadingState(boolean loading) {
        updateTabStatus(loading ? TabAnswerStatus.ANSWERING : TabAnswerStatus.IDLE);
    }

    public void sendQuickFixMessage(String prompt, QuickFixTarget target, MessageCallback callback) {
        ClaudeSession session = host.getSession();
        if (session == null) {
            LOG.warn("QuickFix: Session is null, cannot send message");
            ApplicationManager.getApplication().invokeLater(() -> {
                callback.onError("Session not initialized. Please wait for the tool window to fully load.");
            });
            return;
        }

        pendingQuickFix.set(new QuickFixRequest(session, prompt, target, callback));
        if (host.isFrontendReady()) {
            dispatchPendingQuickFix();
        }
    }

    private void dispatchPendingQuickFix() {
        QuickFixRequest request = pendingQuickFix.getAndSet(null);
        if (request != null) {
            ApplicationManager.getApplication().executeOnPooledThread(() -> executeQuickFixInternal(request));
        }
    }

    private void executeQuickFixInternal(QuickFixRequest request) {
        ClaudeSession session = request.session();
        MessageCallback callback = request.callback();
        if (host.isDisposed() || host.getSession() != session) {
            request.target().dispose();
            return;
        }
        host.callJavaScript("addUserMessage", JsUtils.escapeJs(request.prompt()));
        host.callJavaScript("showLoading", "true");

        var send = session.sendQuickFix(request.prompt(), request.target());
        Object owner = session.getState().getTurnOwner();
        send.whenComplete((ignored, failure) -> uiScheduler.accept(() -> {
            if (host.isDisposed() || host.getSession() != session || !session.getState().isCurrentTurn(owner)
                    || session.isManuallyInterrupted()) {
                request.target().dispose();
                return;
            }
            if (failure != null) {
                callback.onError(failure.getMessage());
                return;
            }
            if (session.getError() != null) {
                // The session already notified the user about the failure.
                request.target().dispose();
                return;
            }
            if (!request.target().isCurrent()) {
                callback.onError(ClaudeCodeGuiBundle.message("quickfix.targetUnavailable"));
                return;
            }
            List<ClaudeSession.Message> messages = session.getMessages();
            ClaudeSession.Message last = messages.isEmpty() ? null : messages.get(messages.size() - 1);
            if (last != null && last.type == ClaudeSession.Message.Type.ASSISTANT && last.content != null) {
                // QuickFixService releases the marker once the user applies or cancels.
                callback.onComplete(SDKResult.success(last.content));
            } else {
                request.target().dispose();
            }
        }));
    }

    /** A resumed Gateway transport may have lost its last transcript or turn-terminal event. */
    void handleHeartbeat(String content) {
        boolean resumed = host.getWebviewWatchdog().handleHeartbeat(content);
        if (!resumed || host.isDisposed() || !host.isFrontendReady()) {
            return;
        }
        JBCefBrowser browser = host.getBrowser();
        if (browser != null && JBCefBrowserFactory.isRemoteDevelopmentBrowser(browser.getCefBrowser())) {
            handleRemoteTransportResumed();
        }
    }

    /** Reconcile backend state in the existing page so focus, IME composition and drafts survive. */
    void handleRemoteTransportResumed() {
        if (host.isDisposed() || !host.isFrontendReady()) {
            return;
        }
        LOG.info("[WebviewTransport] Remote heartbeats resumed; replaying current session state");
        pushCurrentTabStateToFrontend();
        host.getPermissionHandler().replayPendingDialogsToWebview();
        this.replayCurrentSessionStateToFrontend(true);
        host.callJavaScript("window.onTabActivated", "true");
    }

    public void handleFrontendReady() {
        LOG.info("Received frontend_ready signal, frontend is now ready to receive data");
        // The webview sends frontend_ready once per document. A repeat while Java still holds
        // the ready flag means the page was replaced without a load Java observed, so the new
        // document booted from the tab's original HTML snapshot and needs the Session state.
        boolean runtimeRecovery = host.isRuntimeRecoveryPage() || host.isFrontendReady();
        host.setFrontendReady(true);
        host.getWebviewWatchdog().markFrontendReady();
        markTabReadIfVisible();

        host.callJavaScript(
            "window.updateLinkifyCapabilities",
            JsUtils.escapeJs(OpenClassHandler.buildCapabilitiesJson())
        );
        if (runtimeRecovery) {
            pushCurrentTabStateToFrontend();
        }
        host.getSessionLifecycleManager().sendCurrentPermissionMode();
        host.getSessionLifecycleManager().sendCurrentOmpApprovalMode();
        // A page (re)load can silently drop the one-shot dialog-show injection,
        // leaving the future blocked until the safety net fires with the dialog
        // never shown. The webview is now ready, so replay whatever is pending.
        host.getPermissionHandler().replayPendingDialogsToWebview();
        this.replayCurrentSessionStateToFrontend(false);
        if (runtimeRecovery) {
            if (codexInteractionHandler != null) {
                codexInteractionHandler.replayPendingPlan();
            }
            refreshFrontendDerivedState();
        }
        host.persistTabSessionState();

        dispatchPendingQuickFix();

        // replayCurrentSessionStateToFrontend already force-fulls the live transcript
        // through the coalescer. A second flush would serialize the same snapshot
        // again and discard the first. Only the no-session path still flushes:
        // replay is a no-op then, and the coalescer may still hold a parked snapshot
        // from the previous page.
        if (this.host.getSession() == null) {
            this.host.getStreamCoalescer().flush(null);
        }
    }

    /**
     * Pushes the current Java session configuration before replaying its transcript.
     * A native JCEF reload reuses the tab's original HTML snapshot, so Java remains
     * authoritative for provider and model selection during watchdog recovery.
     */
    public void pushCurrentTabStateToFrontend() {
        String snapshot = currentTabStateJson();
        if (snapshot != null) {
            host.callJavaScript("window.applyBackendTabState", JsUtils.escapeJs(snapshot));
        }
    }

    public String currentTabStateJson() {
        ClaudeSession session = host.getSession();
        if (session == null || host.isDisposed()) {
            return null;
        }

        String snapshot = buildBackendTabStateJson(
                session.getProvider(),
                session.getModel(),
                session.getPermissionMode(),
                session.getReasoningEffort(),
                session.getCodexServiceTier(),
                session.isClaudeUltracode(),
                session.getGeminiSandbox()
        );
        if ("codex".equals(session.getProvider())) {
            JsonObject payload = com.google.gson.JsonParser.parseString(snapshot).getAsJsonObject();
            payload.addProperty("supplierId", session.getState().getSupplierId("codex"));
            snapshot = payload.toString();
        }
        return snapshot;
    }

    /**
     * Builds the authoritative tab-state snapshot consumed by the frontend recovery callback.
     * Package-private visibility keeps serialization independently testable without JCEF.
     */
    static String buildBackendTabStateJson(
            String provider,
            String model,
            String permissionMode,
            String reasoningEffort,
            String codexServiceTier
    ) {
        return buildBackendTabStateJson(provider, model, permissionMode, reasoningEffort,
                codexServiceTier, false, null);
    }

    static String buildBackendTabStateJson(
            String provider,
            String model,
            String permissionMode,
            String reasoningEffort,
            String codexServiceTier,
            boolean claudeUltracode,
            Boolean geminiSandbox
    ) {
        JsonObject state = new JsonObject();
        state.addProperty("provider", provider);
        state.addProperty("model", model);
        state.addProperty("permissionMode", permissionMode);
        state.addProperty("reasoningEffort", reasoningEffort);
        state.addProperty("claudeUltracode", claudeUltracode);
        if (geminiSandbox != null) {
            state.addProperty("geminiSandbox", geminiSandbox);
        }
        state.addProperty("codexFastMode", "fast".equals(codexServiceTier) ? "fast" : "normal");
        return state.toString();
    }

    /**
     * Replays the non-mutating UI refreshes formerly triggered by boot-time provider/model sync.
     * Usage is restored only from an existing provider snapshot. Empty sessions may still be
     * loading history and must not overwrite a valid frontend value with a synthetic zero.
     */
    private void refreshFrontendDerivedState() {
        ClaudeSession session = host.getSession();
        HandlerContext context = host.getHandlerContext();
        if (session == null || context == null || host.isDisposed()) {
            return;
        }

        UsagePushService usagePushService = new UsagePushService(context);
        usagePushService.pushCurrentUsageIfAvailable(() -> resolveModelContextLimitForRecovery(
                session.getProvider(),
                session.getModel(),
                session.getCwd(),
                context.getSettingsService(),
                session.getState().getRuntimeSupplierId(session.getProvider())
        ));
        usagePushService.refreshContextBar();
    }

    /**
     * Resolves the same configured Claude model mapping used by an explicit model selection
     * (from the conversation's supplier), while retaining v0.5's provider-aware Codex
     * behavior and the per-provider resolvers (OMP, OpenCode, Grok, Gemini, custom windows).
     */
    static int resolveModelContextLimitForRecovery(
            String provider,
            String model,
            String cwd,
            CodemossSettingsService settingsService,
            String supplierId
    ) {
        if ("codex".equalsIgnoreCase(provider)) {
            return SettingsHandler.getModelContextLimit(provider, model);
        }
        if (!"claude".equalsIgnoreCase(provider)) {
            return ModelProviderHandler.resolveContextLimit(provider, model, cwd);
        }

        String resolvedModel = model;
        if (settingsService != null) {
            try {
                JsonObject settings = SessionSupplierCatalog.claudeSettings(settingsService, supplierId);
                if (settings != null && settings.has("env") && settings.get("env").isJsonObject()) {
                    resolvedModel = ModelProviderHandler.resolveConfiguredClaudeModel(
                            model,
                            settings.getAsJsonObject("env")
                    );
                }
            } catch (Exception e) {
                LOG.warn("Failed to resolve configured Claude model during WebView recovery: "
                        + e.getMessage());
            }
        }
        return ModelProviderHandler.getClaudeContextLimit(resolvedModel, cwd);
    }

    private void replayCurrentSessionStateToFrontend(boolean endSettledStream) {
        ClaudeSession session = this.host.getSession();
        if (session == null || this.host.isDisposed()) {
            return;
        }

        try {
            String sessionId = session.getSessionId();
            if (sessionId != null && !sessionId.trim().isEmpty()) {
                host.callJavaScript("setSessionId", JsUtils.escapeJs(sessionId));
                // Transcript replay only restores the CLI-derived title. Re-apply
                // the user-set title saved in session-titles.json so a webview
                // restart or watchdog reload does not fall back to the AI title.
                HistoryHandler historyHandler = host.getHistoryHandler();
                if (historyHandler != null) {
                    historyHandler.pushCustomTitleToWebview(sessionId);
                }
            }

            StreamMessageCoalescer coalescer = this.host.getStreamCoalescer();
            final boolean streamActive;
            final boolean replayLoading;
            final int messageCount;
            // Provider callbacks materialize their deltas under this lock. Capture the
            // transcript and publish the boundary before any later delta can be queued.
            synchronized (session.getState().getMessageStateLock()) {
                streamActive = coalescer.isStreamActive();
                // The frontend stop button renders from loading, not streaming. A reloaded
                // page whose turn lost its loading flag must still be able to abort.
                replayLoading = session.isLoading() || streamActive;
                // An existing remote page may have missed the terminal event. Check
                // the captured state under the same lock as stream start and replay.
                if (endSettledStream && !replayLoading) {
                    this.host.callJavaScript("onStreamEnd");
                }
                boolean usesDeltas = streamActive && StreamMessageCoalescer.hasDeltaChannel(session.getProvider());
                boolean awaitingBlockDelta = usesDeltas && this.host.flushPendingStreamingDeltasForReplay();
                List<ClaudeSession.Message> messages = session.getMessagesSnapshot();
                messageCount = messages.size();
                coalescer.resetDeliveryBaseline();
                // Providers only announce thinking on state changes, so another
                // event may not arrive until the current reasoning block closes.
                this.host.callJavaScript("showThinkingStatus", String.valueOf(replayLoading && this.host.isStreamingThinking()));
                if (streamActive) {
                    String streamId = String.valueOf(coalescer.getStreamId());
                    String baseline = usesDeltas
                            ? JsUtils.escapeJs(MessageJsonConverter.buildStreamingReplayBaseline(messages, awaitingBlockDelta).toString())
                            : "";
                    // Later snapshots may coalesce with this one. The boundary uses its
                    // own delta buffers and excludes work captured before the replay.
                    coalescer.replayLatestSnapshot(messages, sequence -> {
                        this.host.callJavaScript("onStreamStart", "replay", baseline, String.valueOf(sequence), streamId);
                        this.host.callJavaScript("showLoading", String.valueOf(replayLoading));
                    });
                } else {
                    this.host.callJavaScript("showLoading", String.valueOf(replayLoading));
                    coalescer.replayLatestSnapshot(messages);
                }
            }

            String summary = session.getSummary();
            if (summary != null && !summary.trim().isEmpty()) {
                this.host.callJavaScript("showSummary", JsUtils.escapeJs(summary));
            }

            if (sessionId != null && !sessionId.isBlank() && "claude".equals(session.getProvider())) {
                this.host.getClaudeSDKBridge().replayFollowUpActivity(sessionId, session.getRuntimeSessionEpoch(), active ->
                        this.host.callJavaScript("onClaudeFollowUpActivity", JsUtils.escapeJs(sessionId), active.toString()));
            } else if (sessionId != null && !sessionId.isBlank() && "gemini".equals(session.getProvider())
                    && session.getCliBridge("gemini") instanceof GeminiCliBridge gemini) {
                gemini.replayBackgroundTasks(sessionId, session.getRuntimeSessionEpoch());
            }

            LOG.info("Replayed current session state to frontend: sessionId="
                    + (sessionId != null ? sessionId : "(none)")
                    + ", messages=" + messageCount
                    + ", loading=" + session.isLoading()
                    + ", streaming=" + streamActive);
        } catch (Exception e) {
            LOG.warn("Failed to replay current session state to frontend: " + e.getMessage(), e);
        }
    }

    /** Preserve the action's gesture-time image through the shared clipboard handler. */
    public void offerClipboardImage(java.awt.Image image) {
        ClipboardHandler handler = this.clipboardHandler;
        if (handler != null) {
            handler.offerImagePaste(image);
        }
    }

    /** Read an intercepted macOS paste before asking the webview to claim its draft. */
    public void captureClipboardPaste() {
        ClipboardHandler handler = this.clipboardHandler;
        if (handler != null) {
            handler.captureClipboardPaste();
        }
    }

    /** Release clipboard snapshots and window-scoped callbacks during teardown. */
    public void dispose() {
        synchronized (this) {
            executionObserverDisposed = true;
            if (observedExecutionOwner != null) {
                observedExecutionOwner.setExecutionChangeListener(null);
                observedExecutionOwner = null;
            }
        }
        if (queueRecoveryHandler != null) {
            queueRecoveryHandler.dispose();
            queueRecoveryHandler = null;
        }
        ClipboardHandler handler = this.clipboardHandler;
        this.clipboardHandler = null;
        if (handler != null) {
            handler.dispose();
        }
        if (statusResetTask != null && !statusResetTask.isDone()) {
            statusResetTask.cancel(false);
            statusResetTask = null;
            LOG.debug("[TabStatus] Cancelled pending status reset task");
        }
        // Unregister the theme-change callback to prevent notifications to the disposed webview.
        // This fixes the "Cannot call JS function window.onIdeThemeChanged: disposed=true" warning
        // and ensures stale sessions don't interfere with theme updates for remaining windows.
        if (settingsHandler != null) {
            settingsHandler.dispose();
            settingsHandler = null;
        }
    }
}
