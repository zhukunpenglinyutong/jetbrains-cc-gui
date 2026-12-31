package com.github.claudecodegui.session;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.model.SessionTemplate;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.handler.UsagePushService;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.common.MarkerCliBridge;
import com.github.claudecodegui.skill.OmpSlashCommandService;
import com.github.claudecodegui.skill.SlashCommandRegistry;
import com.github.claudecodegui.util.JsUtils;
import com.intellij.ide.util.PropertiesComponent;
import com.github.claudecodegui.ssh.RemoteTargetState;
import com.github.claudecodegui.ssh.SshConnectionService;
import com.google.gson.Gson;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.Project;
import com.intellij.ui.jcef.JBCefBrowser;

import java.io.File;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.function.LongConsumer;

/**
 * Manages session lifecycle operations: creation, history loading,
 * working directory resolution, slash commands, and permission mode sync.
 */
public class SessionLifecycleManager {

    private static final Logger LOG = Logger.getInstance(SessionLifecycleManager.class);
    private static final String PERMISSION_MODE_PROPERTY_KEY = "claude.code.permission.mode";

    /**
     * Host interface providing access to window-level dependencies.
     */
    public interface SessionHost {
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

        void setSession(ClaudeSession session);

        HandlerContext getHandlerContext();

        StreamMessageCoalescer getStreamCoalescer();

        void clearPendingPermissionRequests();

        void clearPermissionDecisionMemory();

        void callJavaScript(String functionName, String... args);

        boolean isDisposed();

        JBCefBrowser getBrowser();

        void setupSessionCallbacks();

        /** Publish the installed session's settings before accepting a template transition. */
        default void pushCurrentTabStateToFrontend() { }

        void invalidateSessionCallbacks();

        /** Cancel pending history reads without invalidating the currently displayed session. */
        default void invalidatePendingHistoryLoads() { }

        /** Drop the replaced session's paged history state. */
        default void clearReplacedHistory() { }

        void setSlashCommandsFetched(boolean fetched);

        void setFetchedSlashCommandsCount(int count);
    }

    private final SessionHost host;
    private final Object transitionLock = new Object();
    // Written under transitionLock, read lock-free by isCurrentTransition.
    private volatile long transitionGeneration;

    private record Transition(long generation, String token, ClaudeSession previous) { }

    public SessionLifecycleManager(SessionHost host) {
        this.host = host;
    }

    /**
     * Create a new session, interrupting the old one first.
     */
    public void createNewSession() {
        createNewSession(null);
    }

    /** Starts a frontend-correlated transition, or creates a token for an IDE action. */
    public void createNewSession(String transitionToken) {
        createNewSession(transitionToken, null);
    }

    /** Applies a requested provider only after the old session has safely retired. */
    public void createNewSession(String transitionToken, String targetProvider) {
        LOG.info("Creating new session...");

        ClaudeSession defaultSession = createDefaultSession();
        Transition transition = beginTransition(transitionToken, "");
        ClaudeSession oldSession = transition.previous();
        String previousPermissionMode = (oldSession != null) ? oldSession.getPermissionMode() : defaultSession.getPermissionMode();
        String previousProvider = (oldSession != null) ? oldSession.getProvider() : defaultSession.getProvider();
        String previousModel = (oldSession != null) ? oldSession.getModel() : defaultSession.getModel();
        String previousEffort = oldSession != null ? oldSession.getReasoningEffort() : null;
        boolean previousUltracode = oldSession != null && oldSession.isClaudeUltracode();
        Boolean previousGeminiSandbox = oldSession != null ? oldSession.getGeminiSandbox() : null;
        LOG.info("Preserving session state: mode=" + previousPermissionMode
                         + ", provider=" + previousProvider + ", model=" + previousModel);

        CompletableFuture<Void> interruptFuture = interruptTransition(transition);

        interruptFuture.thenCompose(ignored -> this.releaseTransitionResources(transition, "new session"))
                .thenRun(() -> commitTransition(transition, clearBarrierSeq -> {
            LOG.info("Old session interrupted, creating new session");

            ClaudeSession newSession = createDefaultSession();
            // Provider first: SessionState drops "sandbox" while the provider is not gemini.
            newSession.setProvider(targetProvider != null && !targetProvider.isBlank() ? targetProvider : previousProvider);
            newSession.setPermissionMode(previousPermissionMode);
            // Verbatim copy: the live value was already sanitized when set (migrated
            // on restore, or an explicit custom id via set_model), so re-migrating
            // here could only rewrite a user's custom model behind their back.
            newSession.setModelVerbatim(previousModel);
            newSession.setReasoningEffort(previousEffort);
            newSession.setClaudeUltracode(previousUltracode);
            if (previousGeminiSandbox != null) {
                newSession.setGeminiSandbox(previousGeminiSandbox);
            }
            keepOmpApprovalMode(oldSession, newSession);
            keepRemoteTarget(oldSession, newSession);
            LOG.info("Restored session state to new session: mode=" + previousPermissionMode
                             + ", provider=" + newSession.getProvider() + ", model=" + previousModel);

            completeNewSessionBootstrap(newSession, determineWorkingDirectory(),
                    "New session created successfully, working directory: ", transition, clearBarrierSeq, false);
        })).exceptionally(ex -> {
            LOG.warn("Failed to create new session: " + ex.getMessage(), ex);
            reportTransitionFailure(transition, "Failed to create new session: " + ex.getMessage());
            return null;
        });
    }

    /**
     * Create a new session from a template, interrupting the old one first.
     */
    public void createNewSessionFromTemplate(SessionTemplate template) {
        createNewSessionFromTemplate(template, null);
    }

    /** Starts a template transition with the same acceptance and cancellation fences. */
    public void createNewSessionFromTemplate(SessionTemplate template, String transitionToken) {
        LOG.info("Creating new session from template: " + template.getName());

        Transition transition = beginTransition(transitionToken, "");
        ClaudeSession oldSession = transition.previous();

        CompletableFuture<Void> interruptFuture = interruptTransition(transition);

        interruptFuture.thenCompose(ignored -> this.releaseTransitionResources(transition, "new session from template"))
                .thenRun(() -> commitTransition(transition, clearBarrierSeq -> {
            LOG.info("Old session interrupted, creating new session from template");

            ClaudeSession newSession = createDefaultSession();

            // Apply template settings
            // Provider first: SessionState drops "sandbox" while the provider is not gemini.
            if (template.getProvider() != null) {
                newSession.setProvider(template.getProvider());
            }
            if (template.getPermissionMode() != null) {
                newSession.setPermissionMode(template.getPermissionMode());
            }
            // Older templates encode the toggle in their permission mode. Preserve that migration.
            if (template.getGeminiSandbox() != null) {
                newSession.setGeminiSandbox(template.getGeminiSandbox());
            }
            if (template.getModel() != null) {
                // Templates hold an explicit user choice (possibly a custom model id),
                // so keep it verbatim like any other explicit selection.
                newSession.setModelVerbatim(template.getModel());
            }
            if (template.getReasoningEffort() != null) {
                newSession.setReasoningEffort(template.getReasoningEffort());
            }
            newSession.setClaudeUltracode(template.isClaudeUltracode());
            newSession.getState().setPsiContextEnabled(template.isPsiContextEnabled());
            keepOmpApprovalMode(oldSession, newSession);
            keepRemoteTarget(oldSession, newSession);

            LOG.info("Applied template settings to new session: provider=" + template.getProvider()
                    + ", model=" + template.getModel() + ", mode=" + template.getPermissionMode());

            String workingDirectory = template.getCwd() != null && !template.getCwd().trim().isEmpty()
                    ? template.getCwd() : determineWorkingDirectory();
            completeNewSessionBootstrap(newSession, workingDirectory,
                    "New session created from template successfully, working directory: ", transition, clearBarrierSeq,
                    "gemini".equals(newSession.getProvider()));
        })).exceptionally(ex -> {
            LOG.warn("Failed to create new session from template: " + ex.getMessage(), ex);
            reportTransitionFailure(transition, "Failed to create new session from template: " + ex.getMessage());
            return null;
        });
    }

    /**
     * Load a history session by ID.
     */
    static String resolveClaudeHistoryWorkingDirectory(String sessionId, String fallbackCwd, String projectRoot,
            CodemossSettingsService settings, com.github.claudecodegui.provider.claude.ClaudeHistoryReader reader) {
        return reader.resolveRepositoryHistoryCwd(sessionId, fallbackCwd, projectRoot, settings);
    }

    public void loadHistorySession(String sessionId, String projectPath) {
        loadHistorySession(sessionId, projectPath, null, null);
    }

    /**
     * Load a history session by ID and provider.
     */
    public void loadHistorySession(String sessionId, String projectPath, String provider) {
        loadHistorySession(sessionId, projectPath, provider, null);
    }

    /**
     * Load a history session by ID, provider, and optional model from the history row.
     *
     * @param model when non-blank, restores that model instead of keeping the previous UI selection
     */
    public void loadHistorySession(String sessionId, String projectPath, String provider, String model) {
        loadHistorySession(sessionId, projectPath, provider, model, null);
    }

    /** Correlates a history selection with its frontend transition token. */
    public void loadHistorySession(String sessionId, String projectPath, String provider, String model, String transitionToken) {
        LOG.info("Loading history session: " + sessionId + " from project: " + projectPath);

        Transition transition = beginTransition(transitionToken, sessionId);
        ClaudeSession oldSession = transition.previous();
        String previousPermissionMode;
        String previousProvider;
        String previousModel;

        if (oldSession != null) {
            previousPermissionMode = oldSession.getPermissionMode();
            previousProvider = oldSession.getProvider();
            previousModel = oldSession.getModel();
        } else {
            PropertiesComponent props = PropertiesComponent.getInstance();
            String savedMode = props.getValue(PERMISSION_MODE_PROPERTY_KEY);
            ClaudeSession defaultSession = createDefaultSession();
            previousPermissionMode = (savedMode != null && !savedMode.trim().isEmpty())
                                             ? savedMode.trim() : defaultSession.getPermissionMode();
            previousProvider = defaultSession.getProvider();
            previousModel = defaultSession.getModel();
        }
        String modelToRestore = (model != null && !model.trim().isEmpty()) ? model.trim() : previousModel;
        LOG.info("Preserving session state when loading history: mode=" + previousPermissionMode
                         + ", provider=" + previousProvider + ", model=" + modelToRestore
                         + (model != null && !model.trim().isEmpty() ? " (from history)" : " (previous)"));

        CompletableFuture<Void> interruptFuture = interruptTransition(transition);

        interruptFuture.thenCompose(ignored -> this.releaseTransitionResources(transition, "history load"))
                .thenRun(() -> commitTransition(transition, clearBarrierSeq -> {
            host.clearPendingPermissionRequests();
            host.clearPermissionDecisionMemory();

            ClaudeSession newSession = createDefaultSession();
            // Provider first: SessionState drops "sandbox" while the provider is not gemini.
            newSession.setProvider(provider != null && !provider.trim().isEmpty() ? provider : previousProvider);
            newSession.setPermissionMode(previousPermissionMode);
            // Verbatim: a payload model comes from the webview, which is the authority
            // on custom ids and already applied retired-id migration where it is safe;
            // a fallback previousModel is a live value that was sanitized when set.
            newSession.setModelVerbatim(modelToRestore);
            if (oldSession != null) {
                newSession.setReasoningEffort(oldSession.getReasoningEffort());
                newSession.setClaudeUltracode(oldSession.isClaudeUltracode());
                newSession.setGeminiSandbox(oldSession.getGeminiSandbox());
            }
            keepOmpApprovalMode(oldSession, newSession);
            // History lists local transcripts only, so a loaded session ran on this machine.
            newSession.getState().setRemoteTargetId("");
            LOG.info("Restored session state to loaded session: mode=" + previousPermissionMode
                             + ", provider=" + newSession.getProvider() + ", model=" + modelToRestore);

            host.setSession(newSession);
            host.getHandlerContext().setSession(newSession);
            host.setupSessionCallbacks();
            sendRemoteTargetState();
            acceptTransition(transition, clearBarrierSeq);

            String workingDir = (projectPath != null && !projectPath.isEmpty())
                                    ? projectPath : NodeDetector.convertToWslPath(determineWorkingDirectory());
            if ("claude".equals(newSession.getProvider()) && host.getProject() != null) {
                workingDir = resolveClaudeHistoryWorkingDirectory(sessionId, workingDir, host.getProject().getBasePath(),
                        host.getHandlerContext().getSettingsService(), new com.github.claudecodegui.provider.claude.ClaudeHistoryReader());
            }
            newSession.setSessionInfo(sessionId, workingDir, transition.token());

            newSession.loadFromServer().whenComplete((result, error) ->
                    host.getHandlerContext().finishSessionTransition(transition.generation()))
                    .thenRun(() -> ApplicationManager.getApplication().invokeLater(() -> {
                // loadFromServer only enqueues updateMessages through the coalescer; if we
                // call historyLoadComplete immediately the frontend releases the transition
                // guard before the snapshot arrives (or a reordered clearMessages can wipe a
                // stashed snapshot). Flush the coalescer first so messages land before complete.
                completeHistoryLoadAfterCoalescerFlush(newSession, transition);
            })).exceptionally(ex -> {
                ApplicationManager.getApplication().invokeLater(() -> {
                    if (!isCurrentTransition(transition) || host.getSession() != newSession) { return; }
                    // Release the accepted transition without reviving a superseded selection.
                    host.callJavaScript("sessionTransitionFailed",
                            JsUtils.escapeJs("Failed to load session: " + ex.getMessage()), JsUtils.escapeJs(transition.token()));
                });
                return null;
            });
        })).exceptionally(ex -> {
            LOG.warn("Failed to load history session: " + ex.getMessage(), ex);
            reportTransitionFailure(transition, "Failed to load session: " + ex.getMessage());
            return null;
        });
    }

    private Transition beginTransition(String requestedToken, String targetSessionId) {
        synchronized (transitionLock) {
            String token = requestedToken == null || requestedToken.isBlank()
                    ? "backend:" + java.util.UUID.randomUUID() : requestedToken;
            transitionGeneration = host.getHandlerContext().beginSessionTransition();
            Transition transition = new Transition(transitionGeneration, token, host.getSession());
            try {
                host.invalidatePendingHistoryLoads();
                host.callJavaScript("sessionTransitionStarted", JsUtils.escapeJs(targetSessionId), "", JsUtils.escapeJs(token));
                return transition;
            } catch (RuntimeException | LinkageError error) {
                host.getHandlerContext().finishSessionTransition(transition.generation());
                throw error;
            }
        }
    }

    /** A provider-specific history loader supersedes any pending session replacement. */
    public void invalidatePendingTransition() {
        synchronized (transitionLock) {
            long previous = transitionGeneration;
            transitionGeneration = 0;
            host.getHandlerContext().finishSessionTransition(previous);
        }
    }

    /** Lock-free: EDT callbacks call this while a release may be shutting daemons down. */
    private boolean isCurrentTransition(Transition transition) {
        return transition.generation() == transitionGeneration && !host.isDisposed();
    }

    private CompletableFuture<Void> interruptTransition(Transition transition) {
        synchronized (transitionLock) {
            try {
                return isCurrentTransition(transition) && transition.previous() != null
                        ? transition.previous().interrupt() : CompletableFuture.completedFuture(null);
            } catch (RuntimeException | LinkageError error) {
                return CompletableFuture.failedFuture(error);
            }
        }
    }

    /** Daemon shutdown can block for seconds, so it runs outside transitionLock; commit re-checks the generation. */
    private CompletableFuture<Void> releaseTransitionResources(Transition transition, String reason) {
        if (!isCurrentTransition(transition) || host.getSession() != transition.previous()) {
            return CompletableFuture.completedFuture(null);
        }
        return releasePersistentProviderResources(transition.previous(), reason);
    }

    private void commitTransition(Transition transition, LongConsumer replacement) {
        synchronized (transitionLock) {
            if (!isCurrentTransition(transition) || host.getSession() != transition.previous()) {
                host.getHandlerContext().finishSessionTransition(transition.generation());
                return;
            }
            host.invalidateSessionCallbacks();
            host.clearReplacedHistory();
            long clearBarrierSeq = host.getStreamCoalescer().resetStreamState();
            replacement.accept(clearBarrierSeq);
        }
    }

    /** The frontend may immediately send settings from this acknowledgement. Bind the replacement first. */
    private void acceptTransition(Transition transition, long clearBarrierSeq) {
        host.callJavaScript("clearMessages", String.valueOf(clearBarrierSeq), JsUtils.escapeJs(transition.token()));
    }

    /** Release a refused transition with a fresh old-session snapshot, without discarding its binding. */
    private void reportTransitionFailure(Transition transition, String error) {
        // The coalescer can park a callback until the next page is ready. Release the
        // native binding here so a parked snapshot cannot itself prevent recovery.
        host.getHandlerContext().finishSessionTransition(transition.generation());
        ApplicationManager.getApplication().invokeLater(() -> {
            if (!isCurrentTransition(transition)) {
                return;
            }
            ClaudeSession oldSession = transition.previous();
            String escapedError = JsUtils.escapeJs(error);
            if (host.getSession() != oldSession) {
                // Bootstrap failed after acceptance; the old session no longer owns this page.
                host.callJavaScript("sessionTransitionFailed", escapedError, JsUtils.escapeJs(transition.token()));
                return;
            }
            LongConsumer failed = seq -> {
                if (isCurrentTransition(transition) && host.getSession() == oldSession) {
                    host.callJavaScript("sessionTransitionFailed", escapedError, JsUtils.escapeJs(transition.token()));
                }
            };
            StreamMessageCoalescer coalescer = host.getStreamCoalescer();
            if (oldSession != null && coalescer != null) {
                synchronized (oldSession.getState().getMessageStateLock()) {
                    coalescer.flush(oldSession.getMessages(), failed);
                }
            } else {
                failed.accept(0);
            }
        });
    }

    /**
     * Push any pending coalesced message snapshot to the webview, then signal
     * {@code historyLoadComplete} with the message count. Ensures the transcript
     * is not lost when the frontend holds {@code __sessionTransitioning} until complete.
     */
    private void completeHistoryLoadAfterCoalescerFlush(ClaudeSession loadedSession, Transition transition) {
        if (!isCurrentTransition(transition) || host.getSession() != loadedSession) {
            return;
        }
        int messageCount = loadedSession != null ? loadedSession.getMessages().size() : 0;
        StreamMessageCoalescer coalescer = host.getStreamCoalescer();
        if (coalescer == null) {
            host.callJavaScript("historyLoadComplete", String.valueOf(messageCount), JsUtils.escapeJs(transition.token()));
            return;
        }
        LongConsumer signalComplete = seq -> {
            if (isCurrentTransition(transition) && host.getSession() == loadedSession) {
                host.callJavaScript("historyLoadComplete", String.valueOf(messageCount), JsUtils.escapeJs(transition.token()));
            }
        };
        // Same lock contract as enqueue: the flush may deep-copy live messages, and
        // a loaded session is exactly the case where a writer can still exist. No
        // session means no live writer, so the lockless call is safe.
        if (loadedSession != null) {
            synchronized (loadedSession.getState().getMessageStateLock()) {
                coalescer.flush(signalComplete);
            }
        } else {
            coalescer.flush(signalComplete);
        }
    }

    /**
     * Determine the working directory for the session.
     */
    public String determineWorkingDirectory() {
        String projectPath = host.getProject().getBasePath();

        if (projectPath == null || !new File(projectPath).exists()) {
            String userHome = NodeDetector.resolveHomeForFileOps();
            LOG.warn("Using user home directory as fallback: " + userHome);
            return userHome;
        }

        try {
            CodemossSettingsService settingsService = new CodemossSettingsService();
            // Normalized effective working directory (custom dir if valid, else the
            // project path). Collapsing relative segments here keeps the launched cwd
            // consistent with the directory history is read from.
            String resolvedPath = settingsService.getEffectiveWorkingDirectory(projectPath);
            if (resolvedPath != null && !resolvedPath.isEmpty()) {
                LOG.info("Using working directory: " + resolvedPath);
                return resolvedPath;
            }
        } catch (Exception e) {
            LOG.warn("Failed to resolve working directory: " + e.getMessage());
        }

        return projectPath;
    }

    /**
     * Fetch slash commands using local registry (no SDK/API call needed).
     * Merges built-in commands with skill-derived commands per provider.
     *
     * @param userRequested true when the webview asked for a refresh (the user is waiting
     *                      for the list), which also bypasses the OMP failure backoff
     */
    public void fetchSlashCommandsOnStartup(boolean userRequested) {
        ClaudeSession currentSession = host.getSession();
        String cwd = currentSession != null ? currentSession.getCwd() : null;
        if (cwd == null) {
            cwd = host.getProject().getBasePath();
        }

        // Determine current provider
        String provider = "claude";
        if (currentSession != null && currentSession.getProvider() != null) {
            provider = currentSession.getProvider();
        }

        LOG.info("Fetching slash commands locally, provider=" + provider + ", cwd=" + cwd);

        String currentFilePath = getCurrentEditorFilePath();
        var commands = SlashCommandRegistry.getCommands(provider, cwd, currentFilePath);
        String commandsJson = SlashCommandRegistry.toJson(commands);

        host.setFetchedSlashCommandsCount(commands.size());
        host.setSlashCommandsFetched(true);
        LOG.info("Slash commands resolved locally: " + commands.size() + " commands");

        ApplicationManager.getApplication().invokeLater(() -> {
            try {
                host.callJavaScript("updateSlashCommands", JsUtils.escapeJs(commandsJson));
            } catch (Exception e) {
                LOG.warn("Failed to send slash commands to frontend: " + e.getMessage(), e);
            }
        });

        // Cached (or empty) list is queued above; the fetched catalog is queued after it.
        if (OmpSlashCommandService.isOmp(provider)) {
            final String ompCwd = cwd;
            OmpSlashCommandService.refreshAndPush(
                    ompCwd,
                    userRequested,
                    () -> !host.isDisposed() && isCurrentOmpSlashCwd(ompCwd),
                    fetchedJson -> ApplicationManager.getApplication().invokeLater(() -> {
                        try {
                            host.callJavaScript("updateSlashCommands", JsUtils.escapeJs(fetchedJson));
                        } catch (Exception e) {
                            LOG.warn("Failed to send omp slash commands to frontend: " + e.getMessage(), e);
                        }
                    }));
        }
    }

    private boolean isCurrentOmpSlashCwd(String cwd) {
        ClaudeSession session = host.getSession();
        if (session == null || !OmpSlashCommandService.isOmp(session.getProvider())) {
            return false;
        }
        String currentCwd = session.getCwd() != null ? session.getCwd() : host.getProject().getBasePath();
        return OmpSlashCommandService.cacheKey(cwd).equals(OmpSlashCommandService.cacheKey(currentCwd));
    }

    /**
     * Send current permission mode to the frontend.
     */
    public void sendCurrentPermissionMode() {
        try {
            ClaudeSession session = host.getSession();
            ApplicationManager.getApplication().invokeLater(() -> {
                if (host.isDisposed() || host.getBrowser() == null || host.getSession() != session) {
                    return;
                }
                String mode = session == null ? null : session.getPermissionMode();
                String provider = session == null ? HandlerContext.DEFAULT_PROVIDER : session.getProvider();
                host.callJavaScript("window.onModeReceived",
                        JsUtils.escapeJs(mode == null || mode.isBlank() ? "default" : mode), JsUtils.escapeJs(provider));
            });
        } catch (Exception e) {
            LOG.error("Failed to send current permission mode: " + e.getMessage(), e);
        }
    }

    /**
     * Send the tab's OMP approval mode to the frontend. A (re)loaded page starts at
     * "default", which hands the decision to OMP's own setting, so the choice made in
     * this tab has to be put back.
     */
    public void sendCurrentOmpApprovalMode() {
        try {
            ClaudeSession currentSession = host.getSession();
            String mode = currentSession != null ? currentSession.getState().getOmpApprovalMode() : "";
            String modeToSend = mode.isEmpty() ? "default" : mode;
            ApplicationManager.getApplication().invokeLater(() -> {
                if (!host.isDisposed() && host.getBrowser() != null) {
                    host.callJavaScript("window.onOmpApprovalModeReceived", JsUtils.escapeJs(modeToSend));
                }
            });
        } catch (Exception e) {
            LOG.error("Failed to send current OMP approval mode: " + e.getMessage(), e);
        }
    }

    /**
     * Send the "Runs on" picker state: saved SSH connections, the session's machine
     * and whether it can still change.
     */
    public void sendRemoteTargetState() {
        try {
            // Off the EDT: listing connections reads config.json and the password store.
            ApplicationManager.getApplication().executeOnPooledThread(() -> {
                try {
                    String json = new Gson().toJson(RemoteTargetState.build(host.getSession(), SshConnectionService.getInstance()));
                    ApplicationManager.getApplication().invokeLater(() -> {
                        if (!host.isDisposed() && host.getBrowser() != null) {
                            host.callJavaScript("window.updateRemoteTargets", JsUtils.escapeJs(json));
                        }
                    });
                } catch (Exception e) {
                    LOG.warn("Failed to send SSH connection state: " + e.getMessage(), e);
                }
            });
        } catch (Exception e) {
            // The picker asks again when it mounts, so a missed push only delays its label.
            LOG.warn("Failed to schedule SSH connection state: " + e.getMessage(), e);
        }
    }

    /** A new session in the tab starts on the machine the previous one used. */
    private static void keepRemoteTarget(ClaudeSession from, ClaudeSession to) {
        if (from != null) {
            to.getState().setRemoteTargetId(from.getState().getRemoteTargetId());
        }
    }

    /** A tab keeps its OMP approval mode when its session is replaced. */
    private static void keepOmpApprovalMode(ClaudeSession from, ClaudeSession to) {
        if (from != null) {
            to.getState().setOmpApprovalMode(from.getState().getOmpApprovalMode());
        }
    }

    /**
     * Clear transient context usage after creating a new session. The new provider has
     * not reported a trusted token count yet, so used/max values remain unknown.
     */
    private void resetTokenUsage() {
        new UsagePushService(host.getHandlerContext()).clearUsageDisplay();
    }

    private String getCurrentEditorFilePath() {
        return com.github.claudecodegui.util.EditorFileUtils.getCurrentEditorFilePath(this.host.getProject());
    }

    private ClaudeSession createDefaultSession() {
        return new ClaudeSession(
                host.getProject(),
                host.getClaudeSDKBridge(),
                host.getCodexSDKBridge(),
                host.getCliBridges(),
                host.getGrokSDKBridge(),
                host.getZcodeSDKBridge());
    }

    /**
     * Release process-backed provider state when the user leaves a logical session.
     * Persisted transcripts and session IDs remain available, so the next real
     * message can lazily recreate the selected provider and resume normally.
     */
    private CompletableFuture<Void> releasePersistentProviderResources(ClaudeSession oldSession, String reason) {
        if (oldSession == null) {
            return CompletableFuture.completedFuture(null);
        }

        String oldEpoch = oldSession.getRuntimeSessionEpoch();
        ClaudeSDKBridge claudeBridge = this.host.getClaudeSDKBridge();
        if (claudeBridge != null) {
            claudeBridge.resetPersistentRuntime(oldEpoch);
            claudeBridge.shutdownDaemon();
        }

        if (this.host.getGrokSDKBridge() != null) {
            this.host.getGrokSDKBridge().resetPersistentRuntime(oldEpoch);
            this.host.getGrokSDKBridge().shutdownDaemon();
        }

        if (this.host.getZcodeSDKBridge() != null) {
            this.host.getZcodeSDKBridge().resetPersistentRuntime(oldEpoch);
            this.host.getZcodeSDKBridge().shutdownDaemon();
        }

        Map<String, MarkerCliBridge> cliBridges = this.host.getCliBridges();
        if (cliBridges != null) {
            MarkerCliBridge geminiBridge = cliBridges.get("gemini");
            if (geminiBridge instanceof com.github.claudecodegui.provider.gemini.GeminiCliBridge persistentGemini) {
                persistentGemini.shutdownDaemon();
            }
        }

        CompletableFuture<Void> drained = CompletableFuture.completedFuture(null);
        if ("codex".equals(oldSession.getProvider())) {
            CodexSDKBridge codexBridge = this.host.getCodexSDKBridge();
            if (codexBridge != null) {
                // A restored session reuses the default channel; its next reader must wait for this writer's release.
                drained = codexBridge.releaseCodexThread(oldSession.getChannelId(), oldSession.getCwd(), oldSession.getSessionId())
                        .thenAccept(result -> {
                            if (result.has("error")) {
                                throw new IllegalStateException(result.get("error").getAsString());
                            }
                        });
            }
        }

        return drained.thenRun(() -> LOG.info("[Lifecycle] Released persistent provider resources for " + reason
                + ", old epoch=" + oldEpoch));
    }

    private void completeNewSessionBootstrap(ClaudeSession newSession, String workingDirectory, String successLogPrefix,
                                             Transition transition, long clearBarrierSeq, boolean publishGeminiTemplate) {
        host.clearPendingPermissionRequests();
        host.clearPermissionDecisionMemory();
        host.setSession(newSession);
        host.getHandlerContext().setSession(newSession);
        host.setupSessionCallbacks();

        newSession.setSessionInfo(null, workingDirectory);
        if (publishGeminiTemplate) {
            // The next Webview send includes its own sandbox flag, which overrides the session default.
            host.getHandlerContext().setCurrentProvider(newSession.getProvider());
            host.getHandlerContext().setCurrentModel(newSession.getModel());
            host.pushCurrentTabStateToFrontend();
        }
        acceptTransition(transition, clearBarrierSeq);
        host.getHandlerContext().finishSessionTransition(transition.generation());
        LOG.info(successLogPrefix + workingDirectory + ", epoch=" + newSession.getRuntimeSessionEpoch());
        fetchSlashCommandsOnStartup(false);

        ApplicationManager.getApplication().invokeLater(() -> {
            if (!isCurrentTransition(transition) || host.getSession() != newSession) { return; }
            // Unsaved sessions both have a null id, so publish the new binding explicitly.
            host.callJavaScript("notifySessionSupplierBindingChanged");
            sendRemoteTargetState();
            host.callJavaScript("onStreamEnd");
            host.callJavaScript("showLoading", "false");
            // Release the frontend session transition guard so updateMessages works again.
            // Must come BEFORE updateStatus to ensure the guard is lifted before any
            // subsequent message updates arrive.
            host.callJavaScript("historyLoadComplete", "", JsUtils.escapeJs(transition.token()));
            host.callJavaScript("updateStatus",
                    JsUtils.escapeJs(ClaudeCodeGuiBundle.message("toast.newSessionCreatedReady")));
            resetTokenUsage();
        });
    }
}
